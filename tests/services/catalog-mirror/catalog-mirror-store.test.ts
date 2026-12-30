/**
 * @fileoverview Tests for the mirror row mapping — the boundary a record crosses twice
 * on every mirror-served response. A field lost or reshaped here is a field the mirror
 * path returns differently from the live path, so the round trip is asserted against
 * real parsed records rather than hand-built ones.
 * @module tests/services/catalog-mirror/catalog-mirror-store.test
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type SyncState, sqliteMirrorStore } from '@cyanheads/mcp-ts-core/mirror';
import { describe, expect, it } from 'vitest';
import { CatalogMirrorService } from '@/services/catalog-mirror/catalog-mirror-service.js';
import {
  bookFromRow,
  CATALOG_FTS_COLUMNS,
  catalogStoreSpec,
  hasUninspectedBookDetails,
  hasUninspectedRdf,
  rowFromBook,
} from '@/services/catalog-mirror/catalog-mirror-store.js';
import { parseBookRdf } from '@/services/catalog-mirror/rdf-book-parser.js';
import type { Book } from '@/services/gutendex/types.js';

const RDF_DIR = new URL('../../fixtures/catalog-mirror/rdf/', import.meta.url);

function parse(id: number): Book {
  const book = parseBookRdf(readFileSync(new URL(`pg${id}.rdf`, RDF_DIR), 'utf8'), id);
  if (book === null) throw new Error(`Fixture pg${id}.rdf carries no ebook element.`);
  return book;
}

describe('catalogStoreSpec', () => {
  it('migrates v7 folded columns in place across batches while preserving NULL invariants and FTS', async () => {
    const dir = mkdtempSync(join(process.env.GUTENBERG_TEST_SCRATCH ?? tmpdir(), 'gutenberg-v8-'));
    const path = join(dir, 'v7.sqlite');
    const v7Spec = { ...catalogStoreSpec(path), version: 7, migrations: [] };
    const old = sqliteMirrorStore(v7Spec);
    const richBook: Book = {
      ...parse(84),
      title: 'Three hundred Aesop’s fables — Moby-Dick by H.G.Wells',
      authors: [
        {
          name: 'Huysmans, J.-K.',
          birth_year: 1848,
          death_year: 1907,
          aliases: ['J.R.R. O’Brien-Smith', 'H.G.Wells'],
          webpage: null,
        },
        {
          name: 'Chesterton, G.K.',
          birth_year: 1874,
          death_year: 1936,
          aliases: null,
          webpage: null,
        },
      ],
      subjects: ['Children’s stories -- England', 'Science-Fiction'],
      bookshelves: ['Category: Science-Fiction & “Fantasy”'],
      translators: [{ name: 'Scott Moncrieff, C.K.', birth_year: 1889, death_year: 1930 }],
      alternative_titles: ['“Alice’s” Adventures — 1950–1957'],
      contents: 'Part I — H.G.Wells’s  X-Ray\n\tStory',
      contributors: [
        { name: 'Wyeth, N.C.', birth_year: 1882, death_year: 1945, role: 'Illustrator' },
      ],
    };
    const expectedRich = rowFromBook(richBook);
    const uninspectedBook: Book = {
      ...parse(84),
      id: 502,
      title: 'Uninspected — Title’s',
      authors: [
        { name: 'Wells, H.G.', birth_year: 1866, death_year: 1946, aliases: null, webpage: null },
      ],
      subjects: ['England -- Fiction'],
      bookshelves: ['Science-Fiction'],
      translators: [],
      alternative_titles: null,
      contents: null,
      contributors: null,
    };
    const staleFold = {
      title_folded: 'stale',
      authors_folded: '["stale"]',
      subjects_folded: '["stale"]',
      bookshelves_folded: '["stale"]',
      translators_folded: '["stale"]',
      author_aliases_folded: '[["stale"]]',
      alternatives_folded: '["stale"]',
      contents_folded: 'stale',
      contributors_folded: '["stale"]',
    };
    await old.applyBatch(
      [
        ...Array.from({ length: 501 }, (_, i) => ({
          ...expectedRich,
          id: i + 1,
          ...staleFold,
          translators_folded: i === 500 ? null : '["stale"]',
        })),
        {
          ...rowFromBook(uninspectedBook),
          ...staleFold,
          translators_folded: null,
          author_aliases: null,
          author_aliases_folded: null,
          alternative_titles: null,
          alternatives_folded: null,
          contents: null,
          contents_folded: null,
          contributors: null,
          contributors_folded: null,
        },
      ],
      [],
    );
    await old.writeState({
      status: 'complete',
      completedAt: '2026-11-01T00:00:00.000Z',
      checkpoint: '2026-10-31T00:00:00.000Z',
      total: 502,
    });
    const beforeState = await old.readState();
    (await old.raw()).exec(
      "CREATE TRIGGER assert_v8_folded_fts BEFORE UPDATE OF title_folded ON books BEGIN SELECT CASE WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='books_au') THEN RAISE(ABORT, 'v8 rewrite must suspend FTS trigger') END; END;",
    );
    await old.close();

    const store = sqliteMirrorStore(catalogStoreSpec(path));
    try {
      const db = await store.raw();
      db.exec('DROP TRIGGER assert_v8_folded_fts');
      expect(db.prepare('SELECT version FROM schema_version').all()).toEqual([{ version: 10 }]);
      expect(await store.readState()).toEqual(beforeState);

      const first = db.prepare<Record<string, unknown>>('SELECT * FROM books WHERE id = 1').get();
      expect(first).toMatchObject({
        title_folded: expectedRich.title_folded,
        authors_folded: expectedRich.authors_folded,
        subjects_folded: expectedRich.subjects_folded,
        bookshelves_folded: expectedRich.bookshelves_folded,
        translators_folded: expectedRich.translators_folded,
        author_aliases_folded: expectedRich.author_aliases_folded,
        alternatives_folded: expectedRich.alternatives_folded,
        contents_folded: expectedRich.contents_folded,
        contributors_folded: expectedRich.contributors_folded,
      });

      const nullTranslator = db
        .prepare<Record<string, unknown>>('SELECT * FROM books WHERE id = 501')
        .get();
      expect(nullTranslator).toMatchObject({
        title_folded: expectedRich.title_folded,
        translators_folded: null,
        author_aliases_folded: expectedRich.author_aliases_folded,
        alternatives_folded: expectedRich.alternatives_folded,
        contents_folded: expectedRich.contents_folded,
        contributors_folded: expectedRich.contributors_folded,
      });

      const uninspected = db
        .prepare<Record<string, unknown>>('SELECT * FROM books WHERE id = 502')
        .get();
      const expectedUninspected = rowFromBook(uninspectedBook);
      expect(uninspected).toMatchObject({
        title_folded: expectedUninspected.title_folded,
        authors_folded: expectedUninspected.authors_folded,
        subjects_folded: expectedUninspected.subjects_folded,
        bookshelves_folded: expectedUninspected.bookshelves_folded,
        translators_folded: null,
        author_aliases: null,
        author_aliases_folded: null,
        alternative_titles: null,
        alternatives_folded: null,
        contents: null,
        contents_folded: null,
        contributors: null,
        contributors_folded: null,
      });

      expect((await store.integrityCheck()).ok).toBe(true);
      await store.applyBatch([{ ...expectedRich, id: 1, title: 'Freshly Updated' }], []);
      expect((await store.query({ match: 'Freshly', limit: 1, offset: 0 })).total).toBe(1);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls v8 folded writes and FTS trigger suspension back when a later batch fails', async () => {
    const dir = mkdtempSync(
      join(process.env.GUTENBERG_TEST_SCRATCH ?? tmpdir(), 'gutenberg-v8-rollback-'),
    );
    const path = join(dir, 'v7.sqlite');
    const v7Spec = { ...catalogStoreSpec(path), version: 7, migrations: [] };
    const old = sqliteMirrorStore(v7Spec);
    const base = { ...rowFromBook(parse(84)), title_folded: 'stale' };
    await old.applyBatch(
      Array.from({ length: 501 }, (_, i) => ({
        ...base,
        id: i + 1,
        contributors: i === 500 ? 'not-json' : (base.contributors ?? null),
      })),
      [],
    );
    await old.close();

    const failing = sqliteMirrorStore(catalogStoreSpec(path));
    await expect(failing.raw()).rejects.toThrow();
    await failing.close();

    const recovered = sqliteMirrorStore(v7Spec);
    try {
      const db = await recovered.raw();
      expect(db.prepare('SELECT version FROM schema_version').all()).toEqual([{ version: 7 }]);
      expect(db.prepare('SELECT DISTINCT title_folded FROM books').all()).toEqual([
        { title_folded: 'stale' },
      ]);
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='books_au'").all(),
      ).toHaveLength(1);
      await recovered.applyBatch([{ ...base, id: 1, title: 'Recovered V7' }], []);
      expect((await recovered.query({ match: 'Recovered', limit: 1, offset: 0 })).total).toBe(1);
    } finally {
      await recovered.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('upgrades an actual v5 row without a harvest and fills RDF metadata on a later write', async () => {
    const dir = mkdtempSync(join(process.env.GUTENBERG_TEST_SCRATCH ?? tmpdir(), 'gutenberg-v6-'));
    const path = join(dir, 'v5.sqlite');
    const spec = catalogStoreSpec(path);
    const book = parse(84);
    const row = rowFromBook(book);
    const oldRow = { ...row };
    for (const key of [
      'alternative_titles',
      'alternatives_folded',
      'author_aliases',
      'author_aliases_folded',
      'author_webpages',
      'contents',
      'contents_folded',
      'contributors',
      'contributors_folded',
      'edition',
      'editors_folded',
      'files',
      'lcc',
      'reading_ease',
      'release_date',
      'series',
      'source_imprint',
    ] as const) {
      delete oldRow[key];
    }
    const v5Columns = Object.fromEntries(
      Object.entries(spec.columns).filter(([key]) => Object.hasOwn(oldRow, key)),
    );
    const old = sqliteMirrorStore({ ...spec, columns: v5Columns, version: 5, migrations: [] });
    const store = sqliteMirrorStore(spec);
    try {
      await old.applyBatch([oldRow], []);
      await old.writeState({
        status: 'complete',
        completedAt: '2026-10-01T00:00:00.000Z',
        checkpoint: '2026-09-30T00:00:00.000Z',
        total: 1,
      });
      const before = await old.readState();
      await old.close();
      const db = await store.raw();
      expect(db.prepare('SELECT version FROM schema_version').all()).toEqual([{ version: 10 }]);
      expect(await store.readState()).toEqual(before);
      expect(
        db
          .prepare('EXPLAIN QUERY PLAN SELECT id FROM books WHERE author_aliases IS NULL LIMIT 1')
          .all(),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ detail: expect.stringContaining('books_uninspected_rdf') }),
        ]),
      );
      const { rows } = await store.query({ match: 'frankenstein', limit: 2, offset: 0 });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.authors).toBe(
        '[{"name":"Shelley, Mary Wollstonecraft","birth_year":1797,"death_year":1851}]',
      );
      expect(rows[0]).toMatchObject({
        author_aliases_folded: null,
        contributors_folded: null,
        contents_folded: null,
        alternatives_folded: null,
        files: null,
        lcc: null,
      });
      expect(bookFromRow(rows[0]!)).toMatchObject({
        authors: [{ ...book.authors[0], aliases: null, webpage: null }],
        alternative_titles: null,
        contributors: null,
        contents: null,
        files: null,
        lcc: null,
        reading_ease: null,
        release_date: null,
        source_imprint: null,
      });
      await store.applyBatch([row], []);
      const after = await store.query({ match: 'frankenstein', limit: 2, offset: 0 });
      expect(after.rows).toHaveLength(1);
      expect(bookFromRow(after.rows[0]!)).toEqual(book);
      expect(after.rows[0]?.author_aliases_folded).toBe(
        '[["shelley, mary wollstonecraft godwin","shelley, mary w."]]',
      );
      expect((await store.integrityCheck()).ok).toBe(true);
    } finally {
      await old.close();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates v4 titles and all folds in bounded batches, keeping null translators and FTS current', async () => {
    const dir = mkdtempSync(join(process.env.GUTENBERG_TEST_SCRATCH ?? tmpdir(), 'gutenberg-v5-'));
    const path = join(dir, 'v4.sqlite');
    const old = sqliteMirrorStore({ ...catalogStoreSpec(path), version: 4, migrations: [] });
    const base = rowFromBook({
      ...parse(84),
      title: 'Peter Pan : $b Édition',
      authors: [
        { name: 'Molière', birth_year: null, death_year: null, aliases: null, webpage: null },
      ],
      subjects: ['Œuvres'],
      bookshelves: ['Über'],
      translators: [{ name: 'Édouard', birth_year: null, death_year: null }],
    });
    await old.applyBatch(
      Array.from({ length: 1001 }, (_, i) => ({
        ...base,
        id: i + 1,
        title_folded: 'legacy',
        authors_folded: '["legacy"]',
        subjects_folded: '["legacy"]',
        bookshelves_folded: '["legacy"]',
        translators_folded: i === 1000 ? null : '["legacy"]',
      })),
      [],
    );
    await old.writeState({ status: 'error', cursor: 'stamp|1001', total: 1001 });
    const before = await old.readState();
    (await old.raw()).exec(
      "CREATE TRIGGER assert_title_fts BEFORE UPDATE OF title ON books BEGIN SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM sqlite_master WHERE name='books_au') THEN RAISE(ABORT, 'title requires FTS trigger') END; END; CREATE TRIGGER assert_folded_fts BEFORE UPDATE OF title_folded ON books BEGIN SELECT CASE WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='books_au') THEN RAISE(ABORT, 'folded rewrite must suspend FTS trigger') END; END;",
    );
    await old.close();
    const store = sqliteMirrorStore(catalogStoreSpec(path));
    try {
      const db = await store.raw();
      db.exec('DROP TRIGGER assert_title_fts; DROP TRIGGER assert_folded_fts');
      expect(
        db
          .prepare(
            'SELECT DISTINCT title,title_folded,authors_folded,subjects_folded,bookshelves_folded FROM books',
          )
          .all(),
      ).toEqual([
        {
          title: 'Peter Pan: Édition',
          title_folded: 'peter pan: edition',
          authors_folded: '["moliere"]',
          subjects_folded: '["oeuvres"]',
          bookshelves_folded: '["uber"]',
        },
      ]);
      expect(db.prepare('SELECT translators_folded FROM books WHERE id=1001').get()).toEqual({
        translators_folded: null,
      });
      expect(db.prepare('SELECT translators_folded FROM books WHERE id=1').get()).toEqual({
        translators_folded: '["edouard"]',
      });
      expect(await store.readState()).toEqual(before);
      expect((await store.query({ match: 'b', limit: 1, offset: 0 })).total).toBe(0);
      expect((await store.query({ match: 'Pan', limit: 1, offset: 0 })).total).toBe(1001);
      await store.applyBatch([{ ...base, id: 1, title: 'Updated title' }], []);
      expect((await store.query({ match: 'Updated', limit: 1, offset: 0 })).total).toBe(1);
      expect((await store.integrityCheck()).ok).toBe(true);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('rolls v5 title, FTS and trigger changes back when a later folded batch fails', async () => {
    const dir = mkdtempSync(
      join(process.env.GUTENBERG_TEST_SCRATCH ?? tmpdir(), 'gutenberg-v5-rollback-'),
    );
    const path = join(dir, 'v4.sqlite');
    const spec = { ...catalogStoreSpec(path), version: 4, migrations: [] };
    const old = sqliteMirrorStore(spec);
    const row = { ...rowFromBook(parse(84)), title: 'Title : $b subtitle' };
    await old.applyBatch(
      Array.from({ length: 501 }, (_, i) => ({
        ...row,
        id: i + 1,
        authors: i === 500 ? 'not-json' : row.authors,
      })),
      [],
    );
    await old.close();
    const failing = sqliteMirrorStore(catalogStoreSpec(path));
    await expect(failing.raw()).rejects.toMatchObject({
      code: -32010,
      data: { recovery: { hint: expect.any(String) } },
    });
    await failing.close();
    const recovered = sqliteMirrorStore(spec);
    try {
      const db = await recovered.raw();
      expect(db.prepare('SELECT DISTINCT title FROM books').all()).toEqual([
        { title: 'Title : $b subtitle' },
      ]);
      expect(db.prepare('SELECT version FROM schema_version').all()).toEqual([{ version: 4 }]);
      expect((await recovered.query({ match: 'b', limit: 1, offset: 0 })).total).toBe(501);
      await recovered.applyBatch([{ ...row, id: 1, title: 'Recovered title' }], []);
      expect((await recovered.query({ match: 'Recovered', limit: 1, offset: 0 })).total).toBe(1);
    } finally {
      await recovered.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('backfills Unicode search columns across multiple legacy batches without a harvest', async () => {
    const dir = mkdtempSync(
      join(process.env.GUTENBERG_TEST_SCRATCH ?? tmpdir(), 'gutenberg-discovery-migration-'),
    );
    const path = join(dir, 'legacy.sqlite');
    const spec = catalogStoreSpec(path);
    const folded = ['title_folded', 'authors_folded', 'subjects_folded', 'bookshelves_folded'];
    for (const column of folded) delete spec.columns[column];
    const old = sqliteMirrorStore({ ...spec, version: 2, migrations: [] });
    try {
      const row = {
        ...rowFromBook({
          ...parse(84),
          title: 'ÉLÉPHANT % _',
          authors: [
            { name: 'ÅNGSTRÖM', birth_year: null, death_year: 1900, aliases: null, webpage: null },
          ],
          subjects: ['ÉTUDES'],
          bookshelves: ['Über Bücher'],
        }),
      };
      for (const column of folded) delete row[column];
      await old.applyBatch(
        Array.from({ length: 1001 }, (_, i) => ({ ...row, id: i + 1 })),
        [],
      );
      await old.writeState({
        status: 'complete',
        completedAt: '2026-10-01T00:00:00.000Z',
        total: 1001,
      });
    } finally {
      await old.close();
    }
    const upgraded = sqliteMirrorStore(catalogStoreSpec(path));
    try {
      const db = await upgraded.raw();
      const rows = db
        .prepare<{
          id: number;
          title_folded: string;
          authors_folded: string;
          subjects_folded: string;
          bookshelves_folded: string;
        }>(
          'SELECT id,title_folded,authors_folded,subjects_folded,bookshelves_folded FROM books ORDER BY id',
        )
        .all();
      expect(rows).toHaveLength(1001);
      for (const row of rows)
        expect(row).toMatchObject({
          title_folded: 'elephant % _',
          authors_folded: '["angstrom"]',
          subjects_folded: '["etudes"]',
          bookshelves_folded: '["uber bucher"]',
        });
      expect((await upgraded.readState()).completedAt).toBe('2026-10-01T00:00:00.000Z');
      expect((await upgraded.integrityCheck()).ok).toBe(true);
      expect((await upgraded.query({ match: 'ÉLÉPHANT', limit: 1, offset: 0 })).total).toBe(1001);
      await upgraded.applyBatch(
        [
          rowFromBook({
            ...parse(84),
            id: 1001,
            title: 'Renamed Ωμέγα',
            authors: [
              {
                name: 'Newauthor',
                birth_year: null,
                death_year: null,
                aliases: null,
                webpage: null,
              },
            ],
          }),
        ],
        [],
      );
      expect((await upgraded.query({ match: 'ÉLÉPHANT', limit: 1, offset: 0 })).total).toBe(1000);
      expect((await upgraded.query({ match: 'Ωμέγα', limit: 1, offset: 0 })).total).toBe(1);
      expect((await upgraded.query({ match: 'Newauthor', limit: 1, offset: 0 })).total).toBe(1);
    } finally {
      await upgraded.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('schema v4 translator backfill', () => {
    /** One past the migration's 500-row batch, so the backfill takes a second read. */
    const TRANSLATED_ROWS = 501;
    const UNTRANSLATED_ROWS = 3;
    const TOTAL_ROWS = TRANSLATED_ROWS + UNTRANSLATED_ROWS;
    const scratch = (name: string) =>
      mkdtempSync(join(process.env.GUTENBERG_TEST_SCRATCH ?? tmpdir(), name));

    const record: Book = {
      ...parse(84),
      subjects: [],
      bookshelves: [],
      summaries: [],
      formats: {},
    };

    /** A stored row as schema v3 wrote it, with no folded translator column. */
    function v3Row(id: number, translators: Book['translators'], title = `Book ${id}`) {
      const row = rowFromBook({ ...record, id, title, translators });
      delete row.translators_folded;
      return row;
    }

    /** A store at schema v3: declared without the column, with no migration pending. */
    function v3Store(path: string) {
      const spec = catalogStoreSpec(path);
      delete spec.columns.translators_folded;
      return sqliteMirrorStore({ ...spec, version: 3, migrations: [] });
    }

    const columnNames = async (store: ReturnType<typeof sqliteMirrorStore>) =>
      (await store.raw())
        .prepare<{ name: string }>('PRAGMA table_info(books)')
        .all()
        .map((column) => column.name);

    const updateTrigger = async (store: ReturnType<typeof sqliteMirrorStore>) =>
      (await store.raw())
        .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='books_au'")
        .all();

    async function writeV3(path: string, state: SyncState) {
      const v3 = v3Store(path);
      try {
        expect(await columnNames(v3)).not.toContain('translators_folded');
        await v3.applyBatch(
          [
            ...Array.from({ length: TRANSLATED_ROWS }, (_, i) =>
              v3Row(i + 1, [
                { name: 'GRENIER, Édouard', birth_year: 1819, death_year: 1901 },
                { name: 'Maude, Louise', birth_year: 1855, death_year: 1939 },
              ]),
            ),
            ...Array.from({ length: UNTRANSLATED_ROWS }, (_, i) =>
              v3Row(TRANSLATED_ROWS + i + 1, []),
            ),
          ],
          [],
        );
        await v3.writeState(state);
        return await v3.readState();
      } finally {
        await v3.close();
      }
    }

    it.each([
      [
        'a complete mirror',
        {
          status: 'complete',
          completedAt: '2026-10-01T00:00:00.000Z',
          checkpoint: '2026-09-30T14:35:59.000Z',
          total: TOTAL_ROWS,
        },
        true,
      ],
      [
        'an interrupted harvest',
        { status: 'error', cursor: 'stamp|4000', checkpoint: 'earlier stamp', total: TOTAL_ROWS },
        false,
      ],
    ] as const)(
      'upgrades %s without a harvest, keeping its sync state and readiness',
      async (_name, state, ready) => {
        const dir = scratch('gutenberg-translator-backfill-');
        const path = join(dir, 'v3.sqlite');
        const before = await writeV3(path, state);
        const service = new CatalogMirrorService({
          gutendexBaseUrl: 'https://catalog.test/books/',
          gutenbergTextBaseUrl: 'https://mirror.test',
          mirrorPath: path,
        });
        try {
          expect(await service.ready()).toBe(ready);
          const { store } = service.mirror;
          const db = await service.mirror.raw();
          expect(
            db
              .prepare<{ rows: number; folded: number }>(
                'SELECT count(*) AS rows, count(translators_folded) AS folded FROM books',
              )
              .get(),
          ).toEqual({ rows: TOTAL_ROWS, folded: TRANSLATED_ROWS });
          expect(
            db
              .prepare<{ translators_folded: string }>(
                'SELECT DISTINCT translators_folded FROM books WHERE translators_folded IS NOT NULL',
              )
              .all(),
          ).toEqual([{ translators_folded: '["grenier, edouard","maude, louise"]' }]);
          expect(await store.readState()).toEqual(before);
          expect(db.prepare('SELECT version FROM schema_version').all()).toEqual([{ version: 10 }]);
          expect((await store.integrityCheck()).ok).toBe(true);

          for (const translator of ['ÉDOUARD', 'louise grenier']) {
            const found = await service.searchBooks({ translator });
            expect(found.total).toBe(TRANSLATED_ROWS);
            expect(found.books[0]?.translators).toHaveLength(2);
          }
          expect(
            (await service.searchBooks({ translator: 'maude', ids: [TOTAL_ROWS] })).total,
          ).toBe(0);

          /** The suspended FTS trigger is back: a later write reaches the index. */
          expect(await updateTrigger(store)).toHaveLength(1);
          expect((await store.query({ match: 'Book', limit: 1, offset: 0 })).total).toBe(
            TOTAL_ROWS,
          );
          await store.applyBatch(
            [
              rowFromBook({
                ...parse(84),
                id: 1,
                title: 'Renamed Ωμέγα',
                translators: [{ name: 'Nouveau', birth_year: null, death_year: null }],
              }),
            ],
            [],
          );
          expect((await store.query({ match: 'Ωμέγα', limit: 1, offset: 0 })).total).toBe(1);
          expect((await service.searchBooks({ translator: 'nouveau' })).total).toBe(1);
        } finally {
          await service.close();
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );

    it('rolls the column back and restores the FTS trigger when the backfill fails', async () => {
      const dir = scratch('gutenberg-translator-rollback-');
      const path = join(dir, 'v3.sqlite');
      const v3 = v3Store(path);
      await v3.applyBatch(
        [
          v3Row(1, [{ name: 'Good', birth_year: null, death_year: null }]),
          { ...v3Row(2, []), translators: 'not-json' },
        ],
        [],
      );
      await v3.close();
      const failing = sqliteMirrorStore(catalogStoreSpec(path));
      await expect(failing.raw()).rejects.toThrow();
      await failing.close();
      const recovered = v3Store(path);
      try {
        expect(await columnNames(recovered)).not.toContain('translators_folded');
        expect(await updateTrigger(recovered)).toHaveLength(1);
        expect(await recovered.count()).toBe(2);
        await recovered.applyBatch([v3Row(1, [], 'Renamed')], []);
        expect((await recovered.query({ match: 'renamed', limit: 1, offset: 0 })).total).toBe(1);
      } finally {
        await recovered.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('creates the column on a fresh database, which needs no backfill', async () => {
      const dir = scratch('gutenberg-translator-fresh-');
      const store = sqliteMirrorStore(catalogStoreSpec(join(dir, 'fresh.sqlite')));
      try {
        expect(await columnNames(store)).toContain('translators_folded');
        expect(await columnNames(store)).toContain('editors_folded');
        const db = await store.raw();
        expect(db.prepare('SELECT version FROM schema_version').all()).toEqual([{ version: 10 }]);
        expect(await updateTrigger(store)).toHaveLength(1);
        await store.applyBatch([rowFromBook(parse(1399))], []);
        const { rows } = await store.query({ limit: 1, offset: 0 });
        expect(rows[0]?.translators_folded).toBe('["garnett, constance"]');
      } finally {
        await store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
    it('migrates v8 to v9 across batches, backfilling editors_folded while leaving edition/series null without discovery partialCoverage (#97, #100)', async () => {
      const dir = scratch('gutenberg-v9-');
      const path = join(dir, 'v8.sqlite');
      const spec = catalogStoreSpec(path);
      const v8Columns = Object.fromEntries(
        Object.entries(spec.columns).filter(
          ([key]) =>
            key !== 'editors_folded' && key !== 'edition' && key !== 'series' && key !== 'files',
        ),
      );
      const old = sqliteMirrorStore({ ...spec, columns: v8Columns, version: 8, migrations: [] });
      const baseBook = parse(45304);
      const stripV9 = (book: Book) => {
        const row = { ...rowFromBook(book) };
        delete row.editors_folded;
        delete row.edition;
        delete row.series;
        delete row.files;
        return row;
      };
      const editedRow = stripV9({
        ...baseBook,
        editors: [{ name: 'Wharton, Édith', birth_year: 1862, death_year: 1937 }],
      });
      const plainRow = stripV9({ ...baseBook, editors: [] });
      await old.applyBatch(
        [
          ...Array.from({ length: 501 }, (_, i) => ({ ...editedRow, id: i + 1 })),
          { ...plainRow, id: 502 },
        ],
        [],
      );
      await old.writeState({
        status: 'complete',
        completedAt: '2026-11-15T00:00:00.000Z',
        checkpoint: '2026-11-15T00:00:00.000Z',
        total: 502,
      });
      const before = await old.readState();
      (await old.raw()).exec(
        "CREATE TRIGGER assert_v9_fts BEFORE UPDATE OF editors_folded ON books BEGIN SELECT CASE WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='books_au') THEN RAISE(ABORT, 'v9 backfill must suspend FTS trigger') END; END;",
      );
      await old.close();

      const service = new CatalogMirrorService({
        gutendexBaseUrl: 'https://catalog.test/books/',
        gutenbergTextBaseUrl: 'https://mirror.test',
        mirrorPath: path,
      });
      try {
        const db = await service.mirror.raw();
        db.exec('DROP TRIGGER assert_v9_fts');
        expect(db.prepare('SELECT version FROM schema_version').all()).toEqual([{ version: 10 }]);
        expect(await service.mirror.store.readState()).toEqual(before);
        expect(
          db.prepare('SELECT count(*) AS total, count(editors_folded) AS folded FROM books').get(),
        ).toEqual({ total: 502, folded: 501 });
        expect(hasUninspectedRdf(db)).toBe(false);
        expect(hasUninspectedBookDetails(db)).toBe(true);
        expect(
          db.prepare('EXPLAIN QUERY PLAN SELECT id FROM books WHERE series IS NULL LIMIT 1').all(),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              detail: expect.stringContaining('books_uninspected_series'),
            }),
          ]),
        );

        const found = await service.searchBooks({ editor: 'edith wharton' });
        expect(found.total).toBe(501);
        expect(found.partialCoverage).toBeUndefined();
        expect(found.books[0]?.edition).toBeNull();
        expect(found.books[0]?.series).toBeNull();

        const [unmodified] = await service.getBooks([502]);
        expect(unmodified?.editors).toEqual([]);
        expect(unmodified?.edition).toBeNull();
        expect(unmodified?.series).toBeNull();
        expect((await service.mirror.store.integrityCheck()).ok).toBe(true);

        await service.mirror.store.applyBatch(
          [rowFromBook(parse(1209)), rowFromBook(parse(22541))],
          [],
        );
        const [b1209, b22541] = await service.getBooks([1209, 22541]);
        expect(b1209).toMatchObject({
          edition: '(See also #1323, a slightly different version with footnotes)',
          series: [],
        });
        expect(b22541).toMatchObject({
          edition: null,
          series: ['The Stainless Steel Rat Produced from Astounding Science Fiction April 1960.'],
        });
      } finally {
        await service.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('migrates v9 to v10, leaving files null and indexing uninspected files without discovery partialCoverage (#103)', async () => {
      const dir = scratch('gutenberg-v10-');
      const path = join(dir, 'v9.sqlite');
      const spec = catalogStoreSpec(path);
      const v9Columns = Object.fromEntries(
        Object.entries(spec.columns).filter(([key]) => key !== 'files'),
      );
      const old = sqliteMirrorStore({ ...spec, columns: v9Columns, version: 9, migrations: [] });
      const baseBook = parse(84);
      const v9Row = { ...rowFromBook(baseBook) };
      delete v9Row.files;
      await old.applyBatch([v9Row], []);
      await old.writeState({
        status: 'complete',
        completedAt: '2026-12-01T00:00:00.000Z',
        checkpoint: '2026-12-01T00:00:00.000Z',
        total: 1,
      });
      const before = await old.readState();
      await old.close();

      const service = new CatalogMirrorService({
        gutendexBaseUrl: 'https://catalog.test/books/',
        gutenbergTextBaseUrl: 'https://mirror.test',
        mirrorPath: path,
      });
      try {
        const db = await service.mirror.raw();
        expect(db.prepare('SELECT version FROM schema_version').all()).toEqual([{ version: 10 }]);
        expect(await service.mirror.store.readState()).toEqual(before);
        expect(hasUninspectedRdf(db)).toBe(false);
        expect(hasUninspectedBookDetails(db)).toBe(true);
        expect(
          db.prepare('EXPLAIN QUERY PLAN SELECT id FROM books WHERE files IS NULL LIMIT 1').all(),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              detail: expect.stringContaining('books_uninspected_files'),
            }),
          ]),
        );

        const found = await service.searchBooks({ query: 'Frankenstein' });
        expect(found.total).toBe(1);
        expect(found.partialCoverage).toBeUndefined();
        expect(found.books[0]?.files).toBeNull();

        const [migrated] = await service.getBooks([84]);
        expect(migrated?.files).toBeNull();
        expect((await service.mirror.store.integrityCheck()).ok).toBe(true);

        /** Re-writing rows with inspected files (including []) clears hasUninspectedBookDetails. */
        const book19466 = parse(19466);
        const book69279 = parse(69279);
        await service.mirror.store.applyBatch(
          [rowFromBook(baseBook), rowFromBook(book19466), rowFromBook(book69279)],
          [],
        );
        expect(hasUninspectedBookDetails(db)).toBe(false);
        const [repaired84, stored19466, stored69279] = await service.getBooks([84, 19466, 69279]);
        expect(repaired84?.files).toEqual(baseBook.files);
        expect(stored19466?.files).toHaveLength(108);
        expect(stored69279?.files).toEqual([]);
      } finally {
        await service.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('rolls back derived columns and restores FTS triggers when a backfill fails', async () => {
    const dir = mkdtempSync(
      join(process.env.GUTENBERG_TEST_SCRATCH ?? tmpdir(), 'gutenberg-discovery-rollback-'),
    );
    const path = join(dir, 'legacy.sqlite');
    const spec = catalogStoreSpec(path);
    const folded = ['title_folded', 'authors_folded', 'subjects_folded', 'bookshelves_folded'];
    for (const column of folded) delete spec.columns[column];
    const row = { ...rowFromBook(parse(84)) };
    for (const column of folded) delete row[column];
    const old = sqliteMirrorStore({ ...spec, version: 2, migrations: [] });
    await old.applyBatch([{ ...row, authors: 'not-json' }], []);
    await old.close();
    const failing = sqliteMirrorStore(catalogStoreSpec(path));
    await expect(failing.raw()).rejects.toThrow();
    await failing.close();
    const recovered = sqliteMirrorStore({ ...spec, version: 2, migrations: [] });
    try {
      const db = await recovered.raw();
      expect(
        db
          .prepare<{ name: string }>('PRAGMA table_info(books)')
          .all()
          .map((column) => column.name),
      ).not.toContain('title_folded');
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='books_au'").all(),
      ).toHaveLength(1);
      await recovered.applyBatch([{ ...row, title: 'Recovered updated title' }], []);
      expect((await recovered.query({ match: 'Recovered', limit: 1, offset: 0 })).total).toBe(1);
    } finally {
      await recovered.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('migrates an existing database without a harvest and safely creates fresh databases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gutenberg-notes-migration-'));
    try {
      for (const legacy of [true, false]) {
        const path = join(dir, `${legacy ? 'legacy' : 'fresh'}.sqlite`);
        if (legacy) {
          const spec = catalogStoreSpec(path);
          delete spec.columns.source_notes;
          const old = sqliteMirrorStore({ ...spec, version: 1, migrations: [] });
          try {
            const row = rowFromBook(parse(84));
            delete row.source_notes;
            await old.applyBatch([row], []);
          } finally {
            await old.close();
          }
        }
        const store = sqliteMirrorStore(catalogStoreSpec(path));
        try {
          if (legacy) {
            const {
              rows: [row],
            } = await store.query({
              filters: [{ column: 'id', op: 'eq', value: 84 }],
              limit: 1,
              offset: 0,
            });
            expect(row).toBeDefined();
            expect(bookFromRow(row ?? {}).source_notes).toBeNull();
            expect(bookFromRow(row ?? {}).is_readable).toBe(true);
            expect(
              (await store.query({ match: 'Frankenstein', limit: 10, offset: 0 })).rows,
            ).toHaveLength(1);
          }
          const refreshed = { ...parse(84), source_notes: ['Édition #42324', '1818 #41445'] };
          await store.applyBatch([rowFromBook(refreshed)], []);
          expect((await store.query({ limit: 1, offset: 0 })).rows.map(bookFromRow)).toEqual([
            refreshed,
          ]);
          expect(await store.count()).toBe(1);
        } finally {
          await store.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('indexes only declared columns', () => {
    const spec = catalogStoreSpec(':memory:');
    const columns = Object.keys(spec.columns);
    for (const column of spec.fts ?? []) expect(columns).toContain(column);
    for (const index of spec.indexes ?? []) {
      for (const column of index.columns) expect(columns).toContain(column);
    }
    expect(columns).toContain(spec.primaryKey);
  });

  it('covers every field gutenberg_search_books matches on', () => {
    /** `query` hits title and author name; `topic` hits subject and bookshelf. */
    expect(CATALOG_FTS_COLUMNS).toEqual([
      'title',
      'authors_text',
      'subjects_text',
      'bookshelves_text',
      'languages_text',
    ]);
  });

  it('indexes download_count so popularity ordering does not scan', () => {
    expect(catalogStoreSpec(':memory:').indexes).toEqual([{ columns: ['download_count'] }]);
  });
});

describe('rowFromBook / bookFromRow', () => {
  it.each([
    ['StillImage', { 'text/plain; charset=utf-8': 'x' }, false],
    ['Text', { 'text/html': 'x', 'audio/mpeg': 'y' }, false],
    ['Text', { 'text/plain; charset=utf-8': 'x', 'audio/mpeg': 'y' }, true],
    ['Text', { 'text/html': 'x' }, true],
  ] as const)(
    'derives %s format eligibility on existing stored rows',
    (media_type, formats, expected) => {
      const row = { ...rowFromBook(parse(84)), media_type, formats: JSON.stringify(formats) };
      expect(bookFromRow(row).is_readable).toBe(expected);
    },
  );
  it('derives readability from legacy formats without requiring a harvest', () => {
    const legacy = {
      ...rowFromBook(parse(84)),
      formats: JSON.stringify({ 'text/html': 'https://example/book.html' }),
      has_plain_text: 0,
    };
    expect(bookFromRow(legacy)).toMatchObject({ is_readable: true, has_plain_text: false });
  });

  it('distinguishes unavailable legacy notes, inspected empty notes, and Unicode notes in order', () => {
    const book = parse(84);
    const legacy = { ...rowFromBook(book) };
    delete legacy.source_notes;
    expect(bookFromRow(legacy).source_notes).toBeNull();
    for (const source_notes of [null, [], ['Édition #42324', 'First #41445']]) {
      expect(bookFromRow(rowFromBook({ ...book, source_notes })).source_notes).toEqual(
        source_notes,
      );
    }
  });
  it('distinguishes unavailable legacy files, inspected empty files, valid lists, and corrupt JSON (#103)', () => {
    const book = parse(84);
    const legacy = { ...rowFromBook(book) };
    delete legacy.files;
    expect(bookFromRow(legacy).files).toBeNull();

    const sampleFiles = [
      {
        url: 'https://example.test/zero.bin',
        mime_type: 'application/octet-stream',
        size_bytes: 0,
      },
      { url: 'https://example.test/unknown.mp3', mime_type: 'audio/mpeg', size_bytes: null },
      { url: 'https://example.test/track.ogg', mime_type: 'audio/ogg', size_bytes: 12345 },
    ];
    for (const files of [null, [], sampleFiles]) {
      expect(bookFromRow(rowFromBook({ ...book, files })).files).toEqual(files);
    }

    for (const corrupt of [
      '{not-json',
      '{}',
      '123',
      '[{"url":123,"mime_type":"text/plain","size_bytes":1}]',
      '[{"url":"https://x.test/a","mime_type":"text/plain","size_bytes":-1}]',
      '[{"url":"https://x.test/a","mime_type":"text/plain","size_bytes":1.5}]',
      '[{"url":"https://x.test/a","mime_type":"text/plain","size_bytes":"10"}]',
    ]) {
      expect(bookFromRow({ ...rowFromBook(book), files: corrupt }).files).toBeNull();
    }
  });

  it.each([84, 1073, 1399, 10056, 10137, 45304])(
    'round-trips book %i without losing a field',
    (id) => {
      const book = parse(id);
      expect(bookFromRow(rowFromBook(book))).toEqual(book);
    },
  );

  it('flattens the searchable lists into plain text, values only', () => {
    const row = rowFromBook(parse(10056));
    expect(row.authors_text).toBe('Confucius\nFaxian\nMencius');
    expect(row.subjects_text.split('\n')).toEqual(parse(10056).subjects);
    expect(row.languages_text).toBe('en');
  });

  it('folds translator names for the filter, and stores an empty list for none', () => {
    expect(rowFromBook(parse(1399)).translators_folded).toBe('["garnett, constance"]');
    expect(rowFromBook(parse(84)).translators_folded).toBe('[]');
    const book = {
      ...parse(84),
      translators: [
        { name: 'Grenier, Édouard', birth_year: 1819, death_year: 1901 },
        { name: 'ΟΣΑΣ', birth_year: null, death_year: null },
      ],
    };
    expect(rowFromBook(book).translators_folded).toBe('["grenier, edouard","οσασ"]');
    expect(bookFromRow(rowFromBook(book))).toEqual(book);
  });

  it('reduces author lifespans to the range the year filters compare against', () => {
    /** Confucius (-551/-479), Faxian (unknown), Mencius (-385/-289). */
    const row = rowFromBook(parse(10056));
    expect(row.author_birth_min).toBe(-551);
    expect(row.author_birth_max).toBe(-385);
    expect(row.author_death_min).toBe(-479);
    expect(row.author_death_max).toBe(-289);
  });

  it('leaves the lifespan range null when no author has a known year', () => {
    const row = rowFromBook(parse(1073));
    expect(row.author_birth_min).toBeNull();
    expect(row.author_birth_max).toBeNull();
    expect(row.author_death_min).toBeNull();
    expect(row.author_death_max).toBeNull();
  });

  it('stores copyright as a tri-state, keeping unknown distinct from false', () => {
    const book = parse(84);
    expect(rowFromBook({ ...book, copyright: false }).copyright).toBe(0);
    expect(rowFromBook({ ...book, copyright: true }).copyright).toBe(1);
    expect(rowFromBook({ ...book, copyright: null }).copyright).toBeNull();
    expect(bookFromRow(rowFromBook({ ...book, copyright: null })).copyright).toBeNull();
    expect(bookFromRow(rowFromBook({ ...book, copyright: true })).copyright).toBe(true);
  });

  it('stores has_plain_text as a filterable flag matching the record', () => {
    expect(rowFromBook(parse(84)).has_plain_text).toBe(1);
    expect(rowFromBook(parse(10137)).has_plain_text).toBe(0);
  });

  it('only ever writes SQLite-storable values', () => {
    for (const value of Object.values(rowFromBook(parse(84)))) {
      expect(['string', 'number', 'object']).toContain(typeof value);
      if (typeof value === 'object') expect(value).toBeNull();
    }
  });
});
