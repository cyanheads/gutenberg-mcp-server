/**
 * @fileoverview Local mirror of the Project Gutenberg catalog — an embedded SQLite +
 * FTS5 index of every book record, harvested from the bulk per-book RDF archive.
 *
 * Gutendex is a single live upstream on the catalog read path, and it has been down
 * for extended stretches. This service owns the mirror instance, the RDF ingester, and
 * the hydrated read helpers the tool layer serves from; the live Gutendex client stays
 * in place as the fallback for search and browse on a cold mirror, and a book lookup the
 * mirror cannot answer reads the book's own RDF record from the content mirror instead.
 *
 * A full harvest costs a ~121 MB download and ~79,000 XML parses, so it runs
 * out-of-band via `gutenberg-mcp-server mirror init` / `mirror refresh` (see `mirror-cli.ts`)
 * rather than at startup.
 * @module services/catalog-mirror/catalog-mirror-service
 */

import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { conflict, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  defineMirror,
  type Mirror,
  type MirrorRunOptions,
  type MirrorStatus,
  type QueryOptions,
  type SqlValue,
  type SyncContext,
  type SyncLease,
  type SyncPage,
  sqliteMirrorStore,
} from '@cyanheads/mcp-ts-core/mirror';
import { schedulerService } from '@cyanheads/mcp-ts-core/utils';
import type { ServerConfig } from '@/config/server-config.js';
import {
  type Book,
  discoveryWindow,
  foldCatalogPhrase,
  foldCatalogTerms,
  foldCatalogText,
  normalizeSearchParams,
  type SearchParams,
  stripSentencePunctuationFromWords,
} from '@/services/gutendex/types.js';
import {
  bookFromRow,
  CATALOG_TABLE,
  type CatalogBookRow,
  catalogStoreSpec,
  hasUninspectedBookDetails,
  hasUninspectedRdf,
  rowFromBook,
} from './catalog-mirror-store.js';
import {
  type CheckArchiveLease,
  discardCatalogArchive,
  prepareCatalogArchive,
  readArchiveMetadata,
} from './rdf-archive-download.js';
import { catalogArchiveUrl, streamCatalogArchive } from './rdf-archive-stream.js';
import { parseBookRdf } from './rdf-book-parser.js';

/** Stable mirror name used in framework logs and telemetry. */
const MIRROR_NAME = 'gutenberg-catalog';

/**
 * Default records per persisted page. Each page is one transaction and one state write,
 * so the size trades resume granularity against write amplification: at this size a full
 * harvest of ~79,000 books costs under a hundred state writes, and an interrupted run
 * re-parses at most a page.
 */
const PAGE_SIZE = 1_000;

/** Cron job id for the optional in-process refresh. */
const REFRESH_JOB_ID = 'gutenberg-catalog-mirror-refresh';

/** Result of a hydrated mirror query. */
export interface CatalogQueryResult {
  books: Book[];
  /** Present when an empty mirror search retried with leading/trailing `?`, `!`, and `'` removed. */
  effectiveParams?: SearchParams;
  /** True when results came from retrying without leading/trailing `?`, `!`, and `'`. */
  ignoredSentencePunctuation?: true;
  /** Some rows have not been checked for metadata required by the active filters. */
  partialCoverage?: true;
  /** Total matches before `limit` / `offset`. */
  total: number;
}

/** Health report for the mirror database, as `mirror verify` prints it. */
export interface CatalogMirrorReport {
  /**
   * Resume position of an interrupted run. Read from the persisted sync state rather
   * than {@link MirrorStatus}, which does not carry the volatile cursor.
   */
  cursor: string | undefined;
  /** SQLite and FTS integrity outcome. */
  integrity: { ok: boolean; results: string[] };
  /** Rows currently stored. */
  rows: number;
  status: MirrorStatus;
}

/**
 * Entries to skip when resuming, from a persisted `<representation>|<position>` cursor.
 * A cursor recorded against a different archive rebuild is discarded: positions do not
 * survive a repack, and re-reading from the top is cheaper than a silent gap.
 */
function resumePosition(cursor: string | undefined, identity: string | undefined): number {
  if (cursor === undefined || identity === undefined) return 0;
  const separator = cursor.lastIndexOf('|');
  if (separator === -1 || cursor.slice(0, separator) !== identity) return 0;
  const position = Number(cursor.slice(separator + 1));
  return Number.isSafeInteger(position) && position > 0 ? position : 0;
}

/** Encode distinct literal search terms for SQLite's json_each. */
function foldedTerms(
  text: string,
  trimSentencePunctuation = false,
): { json: string; hasPhrase: boolean } {
  const terms = foldCatalogTerms(
    text,
    trimSentencePunctuation ? { trimSentencePunctuation: true } : undefined,
  );
  return { json: JSON.stringify(terms), hasPhrase: terms.some((term) => term.includes(' ')) };
}

/**
 * Pure-SQLite predicate matching a single character that separates words in folded
 * catalog text (ASCII non-alphanumeric plus common Latin-1/general/CJK punctuation).
 */
function sqlBoundaryChar(charExpr: string): string {
  return `((unicode(${charExpr}) < 128 AND NOT (${charExpr} GLOB '[a-z0-9]')) OR unicode(${charExpr}) IN (160, 161, 171, 183, 187, 191) OR (unicode(${charExpr}) BETWEEN 8192 AND 8303) OR (unicode(${charExpr}) BETWEEN 12288 AND 12351))`;
}

/**
 * Pure-SQLite match for a term against a folded text column. Single-word terms use
 * plain `instr` substring matching; phrase terms (containing a space) starting with a
 * word character must start at a word boundary, checking every occurrence in the string.
 */
function sqlTermMatch(col: string, termExpr: string, mayHavePhrase: boolean): string {
  if (!mayHavePhrase) return `instr(${col}, ${termExpr}) > 0`;
  const termStartsBoundary = sqlBoundaryChar(`substr(${termExpr}, 1, 1)`);
  const basePrevBoundary = sqlBoundaryChar(`substr(${col}, instr(${col}, ${termExpr}) - 1, 1)`);
  const nextPos = `instr(substr(rest, pos + 1), ${termExpr})`;
  const stepPrevBoundary = sqlBoundaryChar(`substr(substr(rest, pos), ${nextPos}, 1)`);
  return `(instr(${col}, ${termExpr}) > 0 AND (instr(${termExpr}, ' ') = 0 OR ${termStartsBoundary} OR EXISTS (
    WITH RECURSIVE hit(pos, rest, ok) AS (
      SELECT instr(${col}, ${termExpr}), ${col},
        CASE WHEN instr(${col}, ${termExpr}) = 1 OR ${basePrevBoundary} THEN 1 ELSE 0 END
      UNION ALL
      SELECT ${nextPos} + 1, substr(rest, pos),
        CASE WHEN ${stepPrevBoundary} THEN 1 ELSE 0 END
      FROM hit
      WHERE ok = 0 AND ${nextPos} > 0
    )
    SELECT 1 FROM hit WHERE ok = 1
  )))`;
}

const RETRY_WORD_FILTERS = ['query', 'author', 'contributor', 'translator', 'editor'] as const;
type RetryWordFilter = (typeof RETRY_WORD_FILTERS)[number];

/** Build retry criteria and identify which word filters qualified for sentence-punctuation retry. */
function buildSentencePunctuationRetry(
  params: SearchParams,
): { effectiveParams: SearchParams; retryFields: ReadonlySet<RetryWordFilter> } | undefined {
  const retryFields = new Set<RetryWordFilter>();
  const effectiveParams: SearchParams = { ...params };
  for (const field of RETRY_WORD_FILTERS) {
    const value = params[field];
    if (!value) continue;
    const stripped = stripSentencePunctuationFromWords(value);
    if (stripped !== undefined && stripped !== value) {
      effectiveParams[field] = stripped;
      retryFields.add(field);
    }
  }
  return retryFields.size > 0 ? { effectiveParams, retryFields } : undefined;
}

/** Assemble the parameterized WHERE clause and bind values for one mirror query. */
function buildMirrorWhere(
  params: SearchParams,
  retryFields?: ReadonlySet<RetryWordFilter>,
): { where: string; values: SqlValue[] } {
  const predicates: string[] = [];
  const values: SqlValue[] = [];
  const mirrorWordTerms = (field: RetryWordFilter, fallback: string) =>
    foldedTerms(params.rawWordFilters?.[field] ?? fallback, retryFields?.has(field) ?? false);
  if (params.query) {
    const { json, hasPhrase } = mirrorWordTerms('query', params.query);
    predicates.push(`NOT EXISTS (
      SELECT 1 FROM json_each(?) AS term
      WHERE NOT ${sqlTermMatch('title_folded', 'term.value', hasPhrase)}
        AND NOT EXISTS (
          SELECT 1 FROM json_each(authors_folded) AS author
          WHERE ${sqlTermMatch('author.value', 'term.value', hasPhrase)}
        )
        AND NOT EXISTS (
          SELECT 1 FROM json_each(alternatives_folded) AS title
          WHERE ${sqlTermMatch('title.value', 'term.value', hasPhrase)}
        )
    )`);
    values.push(json);
  }
  if (params.author) {
    const { json, hasPhrase } = mirrorWordTerms('author', params.author);
    predicates.push(`EXISTS (
      SELECT 1 FROM json_each(authors_folded) AS author
      WHERE NOT EXISTS (
        SELECT 1 FROM json_each(?) AS term
        WHERE NOT ${sqlTermMatch('author.value', 'term.value', hasPhrase)}
          AND NOT EXISTS (
            SELECT 1 FROM json_each(author_aliases_folded, '$[' || author.key || ']') AS alias
            WHERE ${sqlTermMatch('alias.value', 'term.value', hasPhrase)}
          )
      )
    )`);
    values.push(json);
  }
  if (params.contributor) {
    const { json, hasPhrase } = mirrorWordTerms('contributor', params.contributor);
    predicates.push(`NOT EXISTS (
      SELECT 1 FROM json_each(?) AS term
      WHERE NOT EXISTS (
        SELECT 1 FROM json_each(contributors_folded) AS contributor
        WHERE ${sqlTermMatch('contributor.value', 'term.value', hasPhrase)}
      )
    )`);
    values.push(json);
  }
  if (params.contents) {
    const phrase = foldCatalogPhrase(params.contents);
    if (phrase.includes(' ')) {
      predicates.push(
        `EXISTS (SELECT 1 FROM (SELECT ? AS value) AS term WHERE ${sqlTermMatch('contents_folded', 'term.value', true)})`,
      );
    } else {
      predicates.push('instr(contents_folded, ?) > 0');
    }
    values.push(phrase);
  }
  if (params.translator) {
    const { json, hasPhrase } = mirrorWordTerms('translator', params.translator);
    predicates.push(
      `NOT EXISTS (SELECT 1 FROM json_each(?) AS term WHERE NOT EXISTS (SELECT 1 FROM json_each(translators_folded) AS translator WHERE ${sqlTermMatch('translator.value', 'term.value', hasPhrase)}))`,
    );
    values.push(json);
  }
  if (params.editor) {
    const { json, hasPhrase } = mirrorWordTerms('editor', params.editor);
    predicates.push(
      `NOT EXISTS (SELECT 1 FROM json_each(?) AS term WHERE NOT EXISTS (SELECT 1 FROM json_each(editors_folded) AS editor WHERE ${sqlTermMatch('editor.value', 'term.value', hasPhrase)}))`,
    );
    values.push(json);
  }
  if (params.topic) {
    /** A lone accent or dash beside a word folds to spaces, which no heading starts or ends with. */
    const topic = foldCatalogText(params.topic).trim();
    if (topic.includes(' ')) {
      predicates.push(
        `(EXISTS (SELECT 1 FROM json_each(subjects_folded) AS s, (SELECT ? AS value) AS term WHERE ${sqlTermMatch('s.value', 'term.value', true)}) OR EXISTS (SELECT 1 FROM json_each(bookshelves_folded) AS b, (SELECT ? AS value) AS term WHERE ${sqlTermMatch('b.value', 'term.value', true)}))`,
      );
    } else {
      predicates.push(
        '(EXISTS (SELECT 1 FROM json_each(subjects_folded) WHERE instr(value, ?) > 0) OR EXISTS (SELECT 1 FROM json_each(bookshelves_folded) WHERE instr(value, ?) > 0))',
      );
    }
    values.push(topic, topic);
  }
  if (params.languages?.length) {
    predicates.push(
      'EXISTS (SELECT 1 FROM json_each(languages) WHERE value IN (SELECT value FROM json_each(?)))',
    );
    values.push(JSON.stringify(params.languages));
  }
  if (params.media_type?.length) {
    predicates.push(
      'EXISTS (SELECT 1 FROM json_each(?) AS type WHERE media_type = type.value COLLATE NOCASE)',
    );
    values.push(JSON.stringify(params.media_type));
  }
  if (params.lcc?.length) {
    predicates.push(
      'EXISTS (SELECT 1 FROM json_each(lcc) AS code CROSS JOIN json_each(?) AS prefix WHERE instr(lower(code.value), lower(prefix.value)) = 1)',
    );
    values.push(JSON.stringify(params.lcc));
  }
  if (params.ids) {
    predicates.push('id IN (SELECT value FROM json_each(?))');
    values.push(JSON.stringify(params.ids));
  }
  if (params.author_year_start !== undefined) {
    predicates.push('(author_birth_max >= ? OR author_death_max >= ?)');
    values.push(params.author_year_start, params.author_year_start);
  }
  if (params.author_year_end !== undefined) {
    predicates.push('(author_birth_min <= ? OR author_death_min <= ?)');
    values.push(params.author_year_end, params.author_year_end);
  }
  if (params.author_year_start !== undefined && params.author_year_end !== undefined) {
    /** The stored extremes span a book's authors, so two authors can satisfy them together. */
    predicates.push(
      "EXISTS (SELECT 1 FROM json_each(authors) AS author WHERE (author.value ->> 'birth_year' >= ? OR author.value ->> 'death_year' >= ?) AND (author.value ->> 'birth_year' <= ? OR author.value ->> 'death_year' <= ?))",
    );
    values.push(
      params.author_year_start,
      params.author_year_start,
      params.author_year_end,
      params.author_year_end,
    );
  }
  if (params.mime_type) {
    predicates.push(
      'EXISTS (SELECT 1 FROM json_each(formats) WHERE substr(key, 1, length(?)) = ?)',
    );
    values.push(params.mime_type, params.mime_type);
  }
  if (params.copyright?.length) {
    predicates.push(
      'EXISTS (SELECT 1 FROM json_each(?) AS status WHERE copyright IS status.value)',
    );
    values.push(
      JSON.stringify(
        params.copyright.map((status) => (status === 'null' ? null : Number(status === 'true'))),
      ),
    );
  }
  return {
    where: predicates.length ? ` WHERE ${predicates.join(' AND ')}` : '',
    values,
  };
}

export class CatalogMirrorService {
  readonly mirror: Mirror;
  private readonly archiveUrl: string;
  private readonly archivePath: string;
  private readonly pageSize: number;

  constructor(serverConfig: ServerConfig, options: { pageSize?: number } = {}) {
    this.archiveUrl = catalogArchiveUrl(serverConfig.gutenbergTextBaseUrl);
    this.archivePath = `${resolve(serverConfig.mirrorPath)}.rdf-files.tar.bz2.part`;
    this.pageSize = options.pageSize ?? PAGE_SIZE;
    const store = sqliteMirrorStore(catalogStoreSpec(serverConfig.mirrorPath));
    const leases = store.syncLease;
    if (!leases) throw new Error('The catalog mirror spool requires a SQLite sync lease.');
    let lease: SyncLease | undefined;
    let checkAtMs = 0;
    // Observe the runner's lease rather than claiming a separate lock for the spool.
    store.syncLease = {
      ...leases,
      async claim(owner, ttlMs) {
        const startedAtMs = Date.now();
        lease = await leases.claim(owner, ttlMs);
        checkAtMs = startedAtMs + ttlMs / 3;
        return lease;
      },
      async release(current) {
        lease = undefined;
        await leases.release(current);
      },
    };
    const checkLease = async () => {
      const now = Date.now();
      if (lease && now < checkAtMs) return;
      if (!lease || !(await leases.renew(lease))) {
        throw conflict('Catalog archive download lost the mirror sync lease.', {
          reason: 'sync_lease_lost',
        });
      }
      // A local proof expires well before another process can take over the renewed lease.
      checkAtMs = now + lease.ttlMs / 3;
    };
    this.mirror = defineMirror({
      name: MIRROR_NAME,
      store,
      sync: (ctx) => this.harvest(ctx, checkLease),
    });
  }

  /**
   * Whether the mirror has ever completed a full sync. Keys off the durable completion
   * marker, not live status, so a mirror mid-refresh — or one whose last refresh failed
   * — keeps serving the dataset it already has.
   */
  ready(): Promise<boolean> {
    return this.mirror.ready();
  }

  /** Sync state for `mirror verify` and operational reporting. */
  status(): Promise<MirrorStatus> {
    return this.mirror.status();
  }

  /** Run a full (`init`) or incremental (`refresh`) harvest. */
  runSync(options: MirrorRunOptions): ReturnType<Mirror['runSync']> {
    return this.mirror.runSync(options);
  }

  /** Release the SQLite handle. */
  close(): Promise<void> {
    return this.mirror.close();
  }

  /** Row count, sync state, and SQLite integrity — the mirror's operational health. */
  async verify(): Promise<CatalogMirrorReport> {
    const [rows, status, state, integrity] = await Promise.all([
      this.mirror.store.count(),
      this.mirror.status(),
      this.mirror.store.readState(),
      this.mirror.store.integrityCheck(),
    ]);
    return { rows, status, cursor: state.cursor, integrity };
  }

  /** Resume position persisted by an interrupted run, if any. */
  async cursor(): Promise<string | undefined> {
    return (await this.mirror.store.readState()).cursor;
  }

  /**
   * Fetch books by Gutenberg ID, preserving the requested order (a repeated ID at each
   * position) and skipping IDs the mirror does not hold — the caller decides whether a
   * miss falls through to the book's RDF record. The store compares each string ID with the
   * `INTEGER` key as `id = ?` does, and an empty list reads nothing.
   */
  async getBooks(ids: number[]): Promise<Book[]> {
    const rows = await this.mirror.getByIds(ids.map(String));
    return rows.map(bookFromRow);
  }

  /**
   * Run a mirror query and hydrate the rows into normalized books. The caller owns the
   * FTS expression and filters; this only crosses the row/record boundary.
   */
  async queryBooks(options: QueryOptions): Promise<CatalogQueryResult> {
    const { rows, total } = await this.mirror.query(options);
    return { books: rows.map(bookFromRow), total };
  }

  /** Whether any stored edition has one of these exact language codes, ignoring discovery filters. */
  async hasLanguages(codes: string[]): Promise<boolean> {
    const db = await this.mirror.raw();
    return (
      db
        .prepare<{ present: number }>(
          'SELECT EXISTS (SELECT 1 FROM books, json_each(languages) WHERE value IN (SELECT value FROM json_each(?))) AS present',
        )
        .get(JSON.stringify(codes))?.present === 1
    );
  }

  /** Identical predicates drive observed totals and the selected page. */
  async searchBooks(input: SearchParams): Promise<CatalogQueryResult> {
    const params = normalizeSearchParams(input);
    if (params.ids?.length === 0) return { books: [], total: 0 };
    const order =
      params.sort === 'ascending'
        ? 'id ASC'
        : params.sort === 'descending'
          ? 'id DESC'
          : 'download_count DESC, id ASC';
    const db = await this.mirror.raw();
    const { appliedLimit, offset } = discoveryWindow(params);
    const run = (candidate: SearchParams, retryFields?: ReadonlySet<RetryWordFilter>) => {
      const { where, values } = buildMirrorWhere(candidate, retryFields);
      const { total } = db
        .prepare<{ total: number }>(`SELECT COUNT(*) AS total FROM books${where}`)
        .get(...values) as { total: number };
      const rows =
        total === 0
          ? []
          : db
              .prepare<CatalogBookRow>(
                `SELECT * FROM books${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
              )
              .all(...values, appliedLimit, Math.min(offset, Number.MAX_SAFE_INTEGER));
      return { total, rows };
    };
    return db.transaction(() => {
      const first = run(params);
      let effectiveParams = params;
      let chosen = first;
      let ignoredSentencePunctuation = false;
      if (first.total === 0) {
        const retry = buildSentencePunctuationRetry(params);
        if (retry) {
          const retried = run(params, retry.retryFields);
          if (retried.total > 0) {
            chosen = retried;
            effectiveParams = retry.effectiveParams;
            ignoredSentencePunctuation = true;
          }
        }
      }
      const usesRdf =
        effectiveParams.query ||
        effectiveParams.author ||
        effectiveParams.contributor ||
        effectiveParams.contents ||
        effectiveParams.lcc;
      return {
        books: chosen.rows.map(bookFromRow),
        total: chosen.total,
        ...(ignoredSentencePunctuation && {
          effectiveParams,
          ignoredSentencePunctuation: true as const,
        }),
        ...(usesRdf && hasUninspectedRdf(db) && { partialCoverage: true as const }),
      };
    });
  }

  /**
   * The ingester: stream the bulk RDF archive, parse each per-book document, and yield
   * pages of rows.
   *
   * `cursor` is `<representation identity>|<entries consumed>`. Archive order is stable for a
   * given rebuild but is not sorted, so position is the only usable resume key — and it
   * is only valid against the rebuild it was recorded from, which is why the identity
   * travels with it. Resuming against a newer archive discards the position and re-reads
   * from the top rather than skipping entries whose contents have shifted.
   *
   * `checkpoint` is the archive's own `Last-Modified`. Project Gutenberg rebuilds the
   * archive daily; a refresh against an unchanged archive costs one HEAD unless rows
   * still need their RDF fields or a repair is in progress. It advances only on the final page, so an interrupted run
   * never leaves the mirror claiming to hold an archive it did not finish reading.
   */
  private async *harvest(
    { mode, cursor, checkpoint, signal }: SyncContext,
    checkLease: CheckArchiveLease,
  ): AsyncGenerator<SyncPage> {
    const head = await readArchiveMetadata(this.archiveUrl, signal);
    if (
      mode === 'refresh' &&
      checkpoint !== undefined &&
      head.stamp !== undefined &&
      (head.stamp < checkpoint ||
        (head.stamp === checkpoint &&
          cursor === undefined &&
          !hasUninspectedBookDetails(await this.mirror.raw())))
    ) {
      return;
    }
    const archive = await prepareCatalogArchive(
      this.archiveUrl,
      this.archivePath,
      head,
      signal,
      checkLease,
    );
    if (
      mode === 'refresh' &&
      checkpoint !== undefined &&
      archive.stamp !== undefined &&
      archive.stamp < checkpoint
    ) {
      await checkLease();
      discardCatalogArchive(archive.path, signal);
      return;
    }
    const skip = resumePosition(cursor, archive.identity);

    /**
     * Tombstones need the complete set of IDs this archive carries, which a resumed run
     * does not have — its earlier entries were consumed by the interrupted run. Only a
     * pass that starts at the top of the archive can tell a deleted book from a skipped
     * one, so a resumed run yields no tombstones and the next full pass reaps them.
     */
    const seen = skip === 0 ? new Set<number>() : null;
    let records: CatalogBookRow[] = [];

    try {
      for await (const entry of streamCatalogArchive(
        createReadStream(archive.path),
        signal,
        skip,
      )) {
        const book = parseBookRdf(entry.xml, entry.id);
        if (book !== null) {
          seen?.add(entry.id);
          records.push(rowFromBook(book));
        }
        if (records.length >= this.pageSize) {
          yield {
            records,
            cursor:
              archive.identity === undefined ? undefined : `${archive.identity}|${entry.index + 1}`,
          };
          records = [];
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      // A corrupt spool cannot be repaired by another attempt against the same file.
      await checkLease();
      discardCatalogArchive(archive.path, signal);
      throw error;
    }

    yield {
      records,
      tombstones: seen === null ? [] : await this.staleIds(seen),
      cursor: undefined,
      ...(archive.stamp !== undefined && { checkpoint: archive.stamp }),
    };
    await checkLease();
    discardCatalogArchive(archive.path, signal);
  }

  /** IDs the mirror still holds that the archive no longer carries — books withdrawn upstream. */
  private async staleIds(seen: ReadonlySet<number>): Promise<string[]> {
    const handle = await this.mirror.raw();
    const stored = handle.prepare<{ id: number }>(`SELECT id FROM ${CATALOG_TABLE}`).all();
    return stored.filter((row) => !seen.has(row.id)).map((row) => String(row.id));
  }
}

// --- Init/accessor pattern ---

let _service: CatalogMirrorService | undefined;

export function initCatalogMirrorService(
  serverConfig: ServerConfig,
  options?: { pageSize?: number },
): CatalogMirrorService {
  _service = new CatalogMirrorService(serverConfig, options);
  return _service;
}

export function getCatalogMirrorService(): CatalogMirrorService {
  if (!_service) {
    throw new Error(
      'CatalogMirrorService not initialized — call initCatalogMirrorService() in setup()',
    );
  }
  return _service;
}

/**
 * The registered refresh cron's shutdown controller and its in-flight run, so
 * teardown knows what to unwind. The scheduler never overlaps ticks of one job.
 */
let _refresh: { controller: AbortController; run: Promise<unknown> | undefined } | undefined;

/**
 * Register and start the in-process refresh cron, when one is configured.
 *
 * Off unless `GUTENBERG_MIRROR_REFRESH_CRON` is set, because a refresh is a full
 * re-harvest — the archive publishes no incremental delta — and that is a poor
 * neighbour for a process that is also serving requests. Deployments with a host
 * scheduler should run `gutenberg-mcp-server mirror refresh` out-of-band instead.
 *
 * A tick that finds another process syncing the same store (`sync_locked`, e.g. a
 * `mirror refresh` run) skips; the scheduler logs anything else it rethrows.
 */
export async function startCatalogMirrorRefresh(serverConfig: ServerConfig): Promise<void> {
  const schedule = serverConfig.mirrorRefreshCron;
  if (schedule === undefined) return;
  const service = getCatalogMirrorService();
  const refresh: NonNullable<typeof _refresh> = {
    controller: new AbortController(),
    run: undefined,
  };
  const { signal } = refresh.controller;
  await schedulerService.schedule(
    REFRESH_JOB_ID,
    schedule,
    async () => {
      refresh.run = service.runSync({ mode: 'refresh', signal }).catch((err: unknown) => {
        if (signal.aborted) return; // stopped for shutdown; the runner logged it at info
        if (!(err instanceof McpError) || err.data?.reason !== 'sync_locked') throw err;
      });
      try {
        await refresh.run;
      } finally {
        refresh.run = undefined;
      }
    },
    'Re-harvest the Project Gutenberg catalog mirror from the bulk RDF archive.',
  );
  schedulerService.start(REFRESH_JOB_ID);
  _refresh = refresh;
}

/**
 * Stop and unregister the refresh cron, when one was registered, and wait for an
 * in-flight refresh to stop.
 *
 * The framework clears every scheduled job during shutdown, but only after the
 * `teardown` hook has run — and teardown is where the mirror's SQLite handle is
 * released. Removing the job keeps a new tick from re-opening the database on a
 * process that is on its way out; aborting and awaiting the running one lets it
 * record its resumable state before the handle closes, instead of re-opening it.
 */
export async function stopCatalogMirrorRefresh(): Promise<void> {
  if (_refresh === undefined) return;
  const { controller, run } = _refresh;
  _refresh = undefined;
  schedulerService.remove(REFRESH_JOB_ID);
  controller.abort();
  await run;
}
