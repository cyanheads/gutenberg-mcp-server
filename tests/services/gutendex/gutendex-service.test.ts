/**
 * @fileoverview Tests for GutendexService — the has_plain_text computed flag that
 * gates gutenberg_get_text readability, the catalog retry ladder, the failure
 * classification shared by the live search and the per-book RDF lookup, and the
 * per-book record cache, all driven against a stubbed HTTP boundary so the real
 * withRetry/fetchWithTimeout path runs.
 * @module tests/services/gutendex/gutendex-service.test
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockHarness,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gutenbergBrowsePopular } from '@/mcp-server/tools/definitions/gutenberg-browse-popular.tool.js';
import { gutenbergGetBook } from '@/mcp-server/tools/definitions/gutenberg-get-book.tool.js';
import { gutenbergSearchBooks } from '@/mcp-server/tools/definitions/gutenberg-search-books.tool.js';
import { GutenbergTextService } from '@/services/gutenberg-text/gutenberg-text-service.js';
import { GutendexService, initGutendexService } from '@/services/gutendex/gutendex-service.js';
import type { RawBook } from '@/services/gutendex/types.js';
import { hasPlainText } from '@/services/gutendex/types.js';
import { stallingResponder } from '../../helpers/stalling-responder.js';

/** Build a minimal RawBook, overriding only the fields a case cares about. */
function makeRawBook(overrides: Partial<RawBook>): RawBook {
  return {
    id: 1,
    title: 'Test Book',
    authors: [],
    translators: [],
    subjects: [],
    bookshelves: [],
    languages: ['en'],
    copyright: false,
    media_type: 'Text',
    download_count: 0,
    formats: {},
    ...overrides,
  };
}

describe('hasPlainText', () => {
  it('is true for a Text book with a UTF-8 plain-text format', () => {
    const book = makeRawBook({
      formats: { 'text/plain; charset=utf-8': 'https://example/pg1.txt' },
    });
    expect(hasPlainText(book)).toBe(true);
  });

  it('is false for a Text book whose only plain-text format is us-ascii', () => {
    // Regression (#7): us-ascii-only entries are no longer served by
    // gutenberg_get_text (no sanctioned-mirror path), so the flag must not
    // advertise them as readable.
    const book = makeRawBook({
      formats: { 'text/plain; charset=us-ascii': 'https://example/1.txt' },
    });
    expect(hasPlainText(book)).toBe(false);
  });

  it('is true when both us-ascii and UTF-8 are present (UTF-8 is served)', () => {
    const book = makeRawBook({
      formats: {
        'text/plain; charset=us-ascii': 'https://example/1.txt',
        'text/plain; charset=utf-8': 'https://example/pg1.txt',
      },
    });
    expect(hasPlainText(book)).toBe(true);
  });

  it('is false for an HTML-only book (the flag tracks plain text, not HTML-fallback readability)', () => {
    const book = makeRawBook({ formats: { 'text/html': 'https://example/pg1.html' } });
    expect(hasPlainText(book)).toBe(false);
  });

  it('is false when media_type is not "Text" even with a UTF-8 text/plain format', () => {
    // Audio books can carry text/plain readme entries — the media_type guard
    // keeps them from being flagged as readable literary text.
    const book = makeRawBook({
      media_type: 'Sound',
      formats: { 'text/plain; charset=utf-8': 'https://example/readme.txt' },
    });
    expect(hasPlainText(book)).toBe(false);
  });
});

// ── Catalog ladder against a stubbed HTTP boundary (#12) ─────────────────────
//
// These drive the real withRetry + fetchWithTimeout path. A mock that returns a
// non-2xx Response would be green on dead code — the real helper throws — so the
// upstream is stubbed at fetch and the service is the genuine article.

/** Host the stubbed catalog answers on. No real request ever leaves the suite. */
const CATALOG_HOST = 'https://catalog.test';
const CATALOG_BASE = `${CATALOG_HOST}/books/`;
/** Matches every catalog URL, whatever query the search builder produced. */
const ANY_CATALOG_URL = /^https:\/\/catalog\.test\/books\//;
/** Content mirror that serves the text and each book's own RDF record. */
const MIRROR_HOST = 'https://mirror.test';
/** Where a lookup the local mirror cannot answer reads the book's catalog record. */
const rdfUrl = (id: number) => `${MIRROR_HOST}/cache/epub/${id}/pg${id}.rdf`;
const RDF_DIR = new URL('../../fixtures/catalog-mirror/rdf/', import.meta.url);

/** An unedited per-book RDF document from the upstream archive. */
function readRdf(id: number): string {
  return readFileSync(new URL(`pg${id}.rdf`, RDF_DIR), 'utf8');
}

/** The title `pg84.rdf` normalizes to. */
const FRANKENSTEIN = 'Frankenstein; or, the modern prometheus';

function makeService(): GutendexService {
  return new GutendexService({} as AppConfig, createInMemoryStorage(), {
    gutendexBaseUrl: CATALOG_BASE,
    gutenbergTextBaseUrl: MIRROR_HOST,
    mirrorPath: ':memory:',
  });
}

const rawBook: RawBook = {
  id: 1342,
  title: 'Pride and Prejudice',
  authors: [{ name: 'Austen, Jane', birth_year: 1775, death_year: 1817 }],
  translators: [],
  subjects: [],
  bookshelves: [],
  languages: ['en'],
  copyright: false,
  media_type: 'Text',
  download_count: 75000,
  formats: { 'text/plain; charset=utf-8': 'https://www.gutenberg.org/ebooks/1342.txt.utf-8' },
};

describe('GutendexService — catalog ladder', () => {
  let http: FetchMockHarness;

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it.each([
    ['Text', { 'text/html': 'https://example/book.html' }, true, false],
    ['Text', { 'text/plain; charset=utf-8': 'https://example/book.txt' }, true, true],
    ['Sound', { 'text/html': 'https://example/readme.html' }, false, false],
    ['Image', { 'text/html': 'https://example/book.html' }, false, false],
    [
      'Text',
      { 'text/html': 'https://example/book.html', 'audio/mpeg': 'https://example/audio.mp3' },
      false,
      false,
    ],
    [
      'Text',
      {
        'text/plain; charset=utf-8': 'https://example/book.txt',
        'audio/mpeg': 'https://example/audio.mp3',
      },
      true,
      true,
    ],
    ['Text', { 'text/plain; charset=us-ascii': 'https://example/book.txt' }, false, false],
  ])(
    'normalizes %s readability with formats %j on live and cached search pages',
    async (media_type, formats, readable, plain) => {
      http.route({
        match: ANY_CATALOG_URL,
        respond: () =>
          Response.json({
            count: 1,
            next: null,
            previous: null,
            results: [{ ...rawBook, media_type, formats }],
          }),
      });
      const service = makeService();
      const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });
      for (let i = 0; i < 2; i++) {
        const { books } = await service.searchBooks({ ids: [1342] }, ctx);
        expect(books[0]).toMatchObject({
          is_readable: readable,
          has_plain_text: plain,
          source_notes: null,
        });
      }
      expect(http.calls).toHaveLength(1);
    },
  );

  it('returns a parsed page on the first attempt', async () => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count: 1, next: null, previous: null, results: [rawBook] }),
    });
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const result = await makeService().searchBooks({ query: 'austen' }, ctx);

    expect(result.totalCount).toBe(1);
    expect(result.books[0]?.id).toBe(1342);
    expect(result.books[0]?.has_plain_text).toBe(true);
    expect(result.source).toBe('live');
    expect(http.calls).toHaveLength(1);
  });

  it('normalizes live and cached search titles while preserving literal dollars and summary order', async () => {
    let title = 'Peter Pan : $b [Peter and Wendy]';
    http.route({
      match: ANY_CATALOG_URL,
      respond: () =>
        Response.json({
          count: 1,
          next: null,
          previous: null,
          results: [{ ...rawBook, title, summaries: ['Z first', 'A second'] }],
        }),
    });
    const service = makeService();
    const ctx = createMockContext();
    for (let index = 0; index < 2; index++) {
      expect((await service.searchBooks({ ids: [1342] }, ctx)).books[0]).toMatchObject({
        title: 'Peter Pan: [Peter and Wendy]',
        summary: 'Z first',
        summaries: ['Z first', 'A second'],
      });
    }
    expect(http.calls).toHaveLength(1);
    title = 'The $30,000 Bequest, and Other Stories';
    expect((await service.searchBooks({ ids: [1343] }, ctx)).books[0]?.title).toBe(
      'The $30,000 Bequest, and Other Stories',
    );
  });

  it('characterizes literal punctuation and four search words on the live URL', async () => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count: 1, next: null, previous: null, results: [rawBook] }),
    });
    await makeService().searchBooks(
      { query: 'austen pride % _', ids: [1342], sort: 'ascending' },
      createMockContext(),
    );
    const url = new URL(http.calls[0]!.request.url);
    expect(url.searchParams.get('search')).toBe('austen pride % _');
    expect(url.searchParams.get('ids')).toBe('1342');
    expect(url.searchParams.get('sort')).toBe('ascending');
  });

  it('returns an explicit empty selection without catalog I/O', async () => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count: 1, next: null, previous: null, results: [rawBook] }),
    });
    const result = await makeService().searchBooks(
      { ids: [], query: 'one two three four five', page: 99 },
      createMockContext(),
    );
    expect(result).toEqual({ books: [], totalCount: 0, hasMore: false, page: 99, source: 'none' });
    expect(http.calls).toHaveLength(0);
  });

  it('rejects more than four live query words before catalog I/O', async () => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count: 1, next: null, previous: null, results: [rawBook] }),
    });
    await expect(
      makeService().searchBooks({ query: 'dickens a tale of two' }, createMockContext()),
    ).rejects.toMatchObject({ data: { reason: 'query_requires_mirror' } });
    expect(http.calls).toHaveLength(0);
  });

  it('rejects a translator filter before catalog I/O and ahead of the long-query check', async () => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count: 1, next: null, previous: null, results: [rawBook] }),
    });
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });
    for (const params of [
      { translator: 'maude' },
      { translator: 'maude', query: 'dickens a tale of two' },
    ]) {
      await expect(makeService().searchBooks(params, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'translator_requires_mirror',
          recovery: { hint: expect.stringContaining('gutenberg_get_book') },
        },
      });
    }
    expect(http.calls).toHaveLength(0);
  });

  it('treats a blank translator as unset on the live path', async () => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count: 1, next: null, previous: null, results: [rawBook] }),
    });
    await makeService().searchBooks({ translator: '   ' }, createMockContext());
    expect(http.calls).toHaveLength(1);
    expect(new URL(http.calls[0]!.request.url).searchParams.has('translator')).toBe(false);
  });

  it('answers an empty selection ahead of a translator filter', async () => {
    const result = await makeService().searchBooks(
      { ids: [], translator: 'maude' },
      createMockContext(),
    );
    expect(result).toMatchObject({ books: [], totalCount: 0, source: 'none' });
    expect(http.calls).toHaveLength(0);
  });

  it.each(['page', 'book'])(
    'allows a six-second %s response to finish in one attempt',
    async (kind) => {
      vi.useFakeTimers();
      http.route({
        match: kind === 'book' ? rdfUrl(84) : ANY_CATALOG_URL,
        respond: (request) =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(
              () =>
                resolve(
                  kind === 'book'
                    ? new Response(readRdf(84))
                    : Response.json({ count: 1, next: null, previous: null, results: [rawBook] }),
                ),
              6000,
            );
            request.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(request.signal.reason);
              },
              { once: true },
            );
          }),
      });
      const service = makeService();
      const pending = (
        kind === 'book'
          ? service.getBook(84, createMockContext())
          : service.searchBooks({}, createMockContext())
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(16000);
      expect(await pending).toMatchObject(
        kind === 'book' ? { id: 84, title: FRANKENSTEIN } : { totalCount: 1 },
      );
      expect(http.calls).toHaveLength(1);
    },
  );

  it('keeps a page-beyond-range 404 as page_out_of_range and does not retry it', async () => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: (request) => {
        const url = new URL(request.url);
        if (url.searchParams.get('search') === 'warm') {
          return Response.json({
            count: 64,
            next: `${CATALOG_BASE}?search=warm&page=2`,
            previous: null,
            results: rowsFrom(1, 32),
          });
        }
        return Response.json({ detail: 'Invalid page.' }, { status: 404 });
      },
    });
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    // Confirmed native page size: non-transient, one request, no page-1 probe or retries.
    const confirmed = makeService();
    await confirmed.searchBooks({ query: 'warm' }, ctx);
    const afterWarm = http.calls.length;
    const err = (await confirmed
      .searchBooks({ query: 'austen', page: 99 }, ctx)
      .catch((e: unknown) => e)) as McpError;

    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toMatchObject({ reason: 'page_out_of_range' });
    expect(http.calls.slice(afterWarm)).toHaveLength(1);

    // Unconfirmed cold service: probes page 1 once (2 requests total), still no retries.
    const beforeCold = http.calls.length;
    const coldErr = (await makeService()
      .searchBooks({ query: 'austen', page: 99 }, ctx)
      .catch((e: unknown) => e)) as McpError;

    expect(coldErr.code).toBe(JsonRpcErrorCode.NotFound);
    expect(coldErr.data).toMatchObject({ reason: 'page_out_of_range' });
    expect(
      http.calls
        .slice(beforeCold)
        .map(({ request }) => new URL(request.url).searchParams.get('page')),
    ).toEqual(['62', null]);
  });

  it('answers a missing book as not_found from its RDF 404, with no retry and no Gutendex request', async () => {
    http.route({
      match: rdfUrl(99999999),
      respond: () =>
        new Response('<html><head><title>404 Not Found</title></head></html>', { status: 404 }),
    });
    const ctx = createMockContext({ errors: gutenbergGetBook.errors });

    const err = (await makeService()
      .getBook(99999999, ctx)
      .catch((e: unknown) => e)) as McpError;

    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toMatchObject({ reason: 'not_found' });
    expect(err.message).toBe('No book found with Gutenberg ID 99999999.');
    expect(http.calls.map((call) => call.request.url)).toEqual([rdfUrl(99999999)]);
  });

  it('classifies a non-page search 404 as catalog_rejected, not an exhausted page or outage', async () => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ detail: 'Not found.' }, { status: 404 }),
    });
    const error = await makeService()
      .searchBooks({ page: 99 }, createMockContext({ errors: gutenbergSearchBooks.errors }))
      .catch((error: unknown) => error);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Forbidden,
      data: { reason: 'catalog_rejected' },
    });
    expect(http.calls).toHaveLength(1);
  });

  it.each([false, true])(
    'keeps standalone network allowance after a cache wait (shared deadline: %s)',
    async (shared) => {
      vi.useFakeTimers();
      const ctx = createMockContext({ errors: gutenbergGetBook.errors });
      vi.spyOn(ctx.state, 'get').mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        return null;
      });
      http.route({
        match: rdfUrl(84),
        respond: (request) =>
          new Response(
            new ReadableStream({
              start(controller) {
                const timer = setTimeout(() => {
                  controller.enqueue(new TextEncoder().encode(readRdf(84)));
                  controller.close();
                }, 14000);
                request.signal.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    controller.error(request.signal.reason);
                  },
                  { once: true },
                );
              },
            }),
          ),
      });
      const deadlineAtMs = Date.now() + 15000;
      const pending = (
        shared ? makeService().getBook(84, ctx, deadlineAtMs) : makeService().getBook(84, ctx)
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(17000);
      expect(await pending).toMatchObject(
        shared ? { data: { reason: 'catalog_unavailable' } } : { id: 84, title: FRANKENSTEIN },
      );
      expect(http.calls).toHaveLength(1);
    },
  );

  it('lets a retry consume the remaining budget after a fast transient failure', async () => {
    vi.useFakeTimers();
    let attempt = 0;
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => {
        attempt += 1;
        return attempt === 1
          ? new Response('busy', { status: 503 })
          : new Promise((resolve) =>
              setTimeout(
                () =>
                  resolve(
                    Response.json({ count: 1, next: null, previous: null, results: [rawBook] }),
                  ),
                6000,
              ),
            );
      },
    });
    const pending = makeService().searchBooks({}, createMockContext());
    await vi.advanceTimersByTimeAsync(10000);
    expect(await pending).toMatchObject({ totalCount: 1 });
    expect(http.calls).toHaveLength(2);
  });

  it('reports an exhausted ladder as catalog_unavailable with recovery, leaking no URL', async () => {
    vi.useFakeTimers();
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => new Response('upstream busy', { status: 503 }),
    });
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const pending = makeService()
      .searchBooks({ query: 'austen' }, ctx)
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(12_000);
    const err = (await pending) as McpError;

    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({
      reason: 'catalog_unavailable',
      recovery: { hint: expect.any(String) },
    });
    expect(err.message).not.toContain(CATALOG_HOST);
    expect(err.message).not.toContain('austen');
    // The upstream's own error payload and status stay server-side on `cause`.
    expect(err.data).not.toHaveProperty('body');
    expect(err.data).not.toHaveProperty('status');
    expect(err.cause).toBeInstanceOf(McpError);
    // A fast-failing upstream still spends every attempt inside the budget.
    expect(http.calls).toHaveLength(4);
  });

  it.each(['search', 'book'] as const)(
    'aborts a stalled %s ladder at the budget rather than running attempts out',
    async (kind) => {
      vi.useFakeTimers();
      http.route({ match: () => true, respond: stallingResponder });
      const ctx = createMockContext({
        errors: kind === 'book' ? gutenbergGetBook.errors : gutenbergSearchBooks.errors,
      });

      const pending = (
        kind === 'book'
          ? makeService().getBook(84, ctx)
          : makeService().searchBooks({ query: 'austen' }, ctx)
      ).catch((e: unknown) => e);

      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(14_900);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(200);
      const err = (await pending) as McpError;

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data).toMatchObject({
        reason: 'catalog_unavailable',
        recovery: { hint: expect.any(String) },
      });
      // The budget fired mid-attempt, so the ladder never reached its own
      // exhaustion enrichment — neither marker is present.
      expect(err.data).not.toHaveProperty('retryAttempts');
      expect(err.message).not.toContain('failed after');
      // A still-running attempt consumes the budget rather than being restarted.
      expect(http.calls).toHaveLength(1);
    },
  );

  it.each(['search', 'book'] as const)(
    'propagates a caller cancel landing mid-fetch on the %s lookup instead of reporting an outage',
    async (kind) => {
      const controller = new AbortController();
      http.route({
        match: () => true,
        respond: (request) => {
          controller.abort('client gave up');
          return stallingResponder(request);
        },
      });
      const ctx = createMockContext({
        errors: kind === 'book' ? gutenbergGetBook.errors : gutenbergSearchBooks.errors,
        signal: controller.signal,
      });

      const err = (await (kind === 'book'
        ? makeService().getBook(84, ctx)
        : makeService().searchBooks({ query: 'austen' }, ctx)
      ).catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(err.data).toMatchObject({ errorSource: 'FetchAborted' });
      expect(err.data).not.toHaveProperty('reason');
      expect(http.calls).toHaveLength(1);
    },
  );

  it('settles a slow catalog hop plus stalled text hop below the client timeout', async () => {
    vi.useFakeTimers();
    http.route({
      match: rdfUrl(84),
      respond: () =>
        new Promise((resolve) => setTimeout(() => resolve(new Response(readRdf(84))), 14000)),
    });
    http.route({ match: `${MIRROR_HOST}/cache/epub/84/pg84.txt`, respond: stallingResponder });
    const ctx = createMockContext();
    const text = new GutenbergTextService(
      { storage: { providerType: 'in-memory' } } as AppConfig,
      createInMemoryStorage(),
      {
        gutendexBaseUrl: CATALOG_BASE,
        gutenbergTextBaseUrl: MIRROR_HOST,
        mirrorPath: ':memory:',
      },
    );
    const deadlineAtMs = Date.now() + 50_000;
    const pending = makeService()
      .getBook(84, ctx, deadlineAtMs)
      .then((book) => text.fetchAndCacheText(book, 84, ctx, deadlineAtMs))
      .catch((error: unknown) => error);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(49900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({ data: { reason: 'text_fetch_failed' } });
    expect(settled).toBe(true);
    expect(http.calls.filter((call) => call.request.url === rdfUrl(84))).toHaveLength(1);
  });

  it.each(['search', 'book'] as const)(
    'propagates a caller cancel landing mid-backoff on the %s lookup, reason string and all',
    async (kind) => {
      // A notifications/cancelled carries the client's reason as a bare string, and
      // withRetry's sleep rejects with that value verbatim — not an Error.
      const controller = new AbortController();
      let attempts = 0;
      http.route({
        match: () => true,
        respond: () => {
          attempts += 1;
          if (attempts === 1) setTimeout(() => controller.abort('client gave up'), 10);
          return new Response('upstream busy', { status: 503 });
        },
      });
      const ctx = createMockContext({
        errors: kind === 'book' ? gutenbergGetBook.errors : gutenbergSearchBooks.errors,
        signal: controller.signal,
      });

      const err = await (kind === 'book'
        ? makeService().getBook(84, ctx)
        : makeService().searchBooks({ query: 'austen' }, ctx)
      ).catch((e: unknown) => e);

      expect(err).toBe('client gave up');
      expect(http.calls).toHaveLength(1);
    },
  );
});

// ── Catalog failure classification (#58, #59) ────────────────────────────────
//
// One table for the classifier both catalog fetches share: the live search page
// and the per-book RDF a lookup reads when the local mirror cannot answer.

const BOT_PAGE =
  '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>';
/** Upstream text no failure may carry to a client: an origin, a body, or parser output. */
const UPSTREAM_TEXT = [
  'mirror.test',
  'catalog.test',
  '://',
  'secret upstream body',
  'Just a moment',
  'not json',
  'JSON',
  'Unexpected',
  'readTagExp',
  'dcterms',
];

const LOOKUPS = {
  book: {
    run: (service: GutendexService, ctx: Context) => service.getBook(84, ctx),
    errors: gutenbergGetBook.errors,
    match: rdfUrl(84),
    rejected: 'The Project Gutenberg catalog rejected the lookup for book 84.',
    unavailable: 'The Project Gutenberg catalog did not respond for book 84.',
  },
  search: {
    run: (service: GutendexService, ctx: Context) =>
      service.searchBooks({ query: 'frankenstein' }, ctx),
    errors: gutenbergSearchBooks.errors,
    match: ANY_CATALOG_URL,
    rejected: 'The Project Gutenberg catalog rejected the search request.',
    unavailable: 'The Project Gutenberg catalog did not respond.',
  },
} as const;
type Lookup = keyof typeof LOOKUPS;

/** The recovery a tool declares for a reason — what the service must put on the throw. */
function declaredRecovery(lookup: Lookup, reason: string): string | undefined {
  return (LOOKUPS[lookup].errors as readonly { reason: string; recovery: string }[]).find(
    (entry) => entry.reason === reason,
  )?.recovery;
}

/** Every error on the `cause` chain, outermost first. */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let node = error; node instanceof Error; node = node.cause) chain.push(node);
  return chain;
}

/** The string-keyed message and data a client envelope is built from. */
function wireText(error: McpError): string {
  return JSON.stringify({
    message: error.message,
    data: Object.fromEntries(Object.entries(error.data ?? {})),
  });
}

/** Settle a lookup, letting fake time run out every backoff and the whole budget. */
async function settle(lookup: Lookup): Promise<McpError> {
  const pending = LOOKUPS[lookup]
    .run(makeService(), createMockContext({ errors: LOOKUPS[lookup].errors }))
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(16_000);
  return (await pending) as McpError;
}

describe('GutendexService — catalog failure classification', () => {
  let http: FetchMockHarness;

  beforeEach(() => {
    http = createFetchMock();
    http.install();
    vi.useFakeTimers();
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it.each([
    ...[400, 401, 403, 405, 410, 451, 501].flatMap((status) =>
      (['book', 'search'] as const).map((lookup) => [lookup, status] as const),
    ),
    ['search', 404] as const,
  ])('classifies a %s HTTP %i as catalog_rejected after one request', async (lookup, status) => {
    http.route({
      match: LOOKUPS[lookup].match,
      respond: () => new Response('secret upstream body', { status }),
    });

    const err = await settle(lookup);

    expect(err).toBeInstanceOf(McpError);
    expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(err.message).toBe(LOOKUPS[lookup].rejected);
    expect(Object.fromEntries(Object.entries(err.data ?? {}))).toEqual({
      reason: 'catalog_rejected',
      recovery: { hint: declaredRecovery(lookup, 'catalog_rejected') },
    });
    for (const leak of UPSTREAM_TEXT) expect(wireText(err)).not.toContain(leak);
    // The upstream answer stays on `cause` for the server log.
    expect((err.cause as McpError).data).toMatchObject({ status, body: 'secret upstream body' });
    expect(http.calls).toHaveLength(1);
  });

  it.each([
    ...[408, 429, 500, 502, 503, 504].flatMap((status) =>
      (['book', 'search'] as const).map((lookup) => [lookup, status] as const),
    ),
  ])(
    'retries a %s HTTP %i inside the budget, then reports catalog_unavailable',
    async (lookup, status) => {
      http.route({
        match: LOOKUPS[lookup].match,
        respond: () => new Response('secret upstream body', { status }),
      });

      const err = await settle(lookup);

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.message).toBe(LOOKUPS[lookup].unavailable);
      expect(Object.fromEntries(Object.entries(err.data ?? {}))).toEqual({
        reason: 'catalog_unavailable',
        recovery: { hint: declaredRecovery(lookup, 'catalog_unavailable') },
      });
      for (const leak of UPSTREAM_TEXT) expect(wireText(err)).not.toContain(leak);
      expect(http.calls).toHaveLength(4);
    },
  );

  it.each(['book', 'search'] as const)(
    'fails a %s 429 whose Retry-After outlasts the cap fast, as catalog_unavailable',
    async (lookup) => {
      http.route({
        match: LOOKUPS[lookup].match,
        respond: () =>
          new Response('slow down', { status: 429, headers: { 'retry-after': '120' } }),
      });

      const err = await settle(lookup);

      expect(err.data).toMatchObject({ reason: 'catalog_unavailable' });
      expect(http.calls).toHaveLength(1);
    },
  );

  it.each(['book', 'search'] as const)(
    'retries a %s network failure, then reports catalog_unavailable',
    async (lookup) => {
      http.route({
        match: LOOKUPS[lookup].match,
        respond: () => Promise.reject(new TypeError('fetch failed')),
      });

      const err = await settle(lookup);

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.message).toBe(LOOKUPS[lookup].unavailable);
      expect(err.data).toMatchObject({ reason: 'catalog_unavailable' });
      expect(http.calls).toHaveLength(4);
    },
  );

  it.each([
    ['book', 'an HTML page', BOT_PAGE],
    ['search', 'an HTML page', BOT_PAGE],
    ['book', 'plain text', 'not json at all'],
    ['search', 'plain text', 'not json at all'],
    ['book', 'an empty body', ''],
    ['search', 'an empty body', ''],
    ['book', 'a truncated record', readRdf(84).slice(0, 2971)],
    // The parser raises nothing here and returns a record holding only the first format.
    [
      'book',
      'a record cut short between tags',
      readRdf(84).replace(/(?<=<\/dcterms:hasFormat>)[\s\S]*/, ''),
    ],
    [
      'book',
      'a record with no ebook',
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"></rdf:RDF>',
    ],
    ['search', 'JSON that is not a page', '{"detail":"dcterms"}'],
    ['search', 'a JSON null', 'null'],
    ['search', 'a negative count', '{"count":-1,"results":[]}'],
    ['search', 'a fractional count', '{"count":1.5,"results":[]}'],
    [
      'search',
      'a row missing most of its fields',
      '{"count":1,"results":[{"id":84,"title":"Frankenstein"}]}',
    ],
  ] as const)(
    'reports a %s 200 carrying %s as catalog_unavailable, with no upstream text',
    async (lookup, _shape, body) => {
      http.route({ match: LOOKUPS[lookup].match, respond: () => new Response(body) });

      const err = await settle(lookup);

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.message).toBe(LOOKUPS[lookup].unavailable);
      expect(Object.fromEntries(Object.entries(err.data ?? {}))).toEqual({
        reason: 'catalog_unavailable',
        recovery: { hint: declaredRecovery(lookup, 'catalog_unavailable') },
      });
      for (const leak of UPSTREAM_TEXT) expect(wireText(err)).not.toContain(leak);
      // An unreadable document is retried like an outage, as the HTML page always was.
      expect(http.calls).toHaveLength(4);
    },
  );

  it.each([
    ['search', 'not json at all', (node: unknown) => node instanceof SyntaxError],
    [
      'book',
      readRdf(84).slice(0, 2971),
      (node: unknown) => node instanceof Error && node.message.includes('readTagExp'),
    ],
  ] as const)(
    'keeps the %s parser failure on the cause chain for the server log',
    async (lookup, body, isParserError) => {
      http.route({ match: LOOKUPS[lookup].match, respond: () => new Response(body) });

      const err = await settle(lookup);

      expect(err.data).toMatchObject({ reason: 'catalog_unavailable' });
      expect(causeChain(err).some(isParserError)).toBe(true);
    },
  );
});

// ── Live page validation and what reaches the page cache (#77) ───────────────

/** A row holding every field Gutendex publishes. */
const completeRow = {
  ...rawBook,
  summaries: ['A comedy of manners.'],
  editors: [{ name: 'Chapman, R. W.', birth_year: 1881, death_year: 1960 }],
  translators: [{ name: 'Leconte, Valentine', birth_year: null, death_year: null }],
  subjects: ['England -- Fiction'],
  bookshelves: ['Best Books Ever Listings'],
};

/** `total` complete rows with consecutive IDs from `first`. */
const rowsFrom = (first: number, total: number) =>
  Array.from({ length: total }, (_, index) => ({ ...completeRow, id: first + index }));

/** The complete row without one field, as a body that dropped it would carry. */
function rowWithout(field: keyof typeof completeRow) {
  return Object.fromEntries(Object.entries(completeRow).filter(([key]) => key !== field));
}

describe('GutendexService — live page validation', () => {
  let http: FetchMockHarness;

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it.each<[string, unknown]>([
    ...(
      [
        'id',
        'title',
        'authors',
        'translators',
        'subjects',
        'bookshelves',
        'languages',
        'copyright',
        'media_type',
        'formats',
        'download_count',
      ] as const
    ).map((field): [string, unknown] => [`no ${field}`, rowWithout(field)]),
    ['a null download_count', { ...completeRow, download_count: null }],
    ['a null media_type', { ...completeRow, media_type: null }],
    ['an author with no name', { ...completeRow, authors: [{ birth_year: 1, death_year: 2 }] }],
    ['a translator that is not a person', { ...completeRow, translators: ['Leconte'] }],
    ['an editor with a text year', { ...completeRow, editors: [{ name: 'X', birth_year: 'c.' }] }],
    ['a subject that is not text', { ...completeRow, subjects: [null] }],
    ['a format with no URL', { ...completeRow, formats: { 'text/html': null } }],
    ['a null row', null],
  ])('fails the whole page for one row with %s, past the rows a call needs', async (_why, bad) => {
    vi.useFakeTimers();
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count: 2, results: [completeRow, bad] }),
    });
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const pending = makeService()
      .searchBooks({ query: 'broken', limit: 1 }, ctx)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(16_000);

    expect(await pending).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'catalog_unavailable',
        recovery: { hint: declaredRecovery('search', 'catalog_unavailable') },
      },
    });
    expect(http.calls).toHaveLength(4);
  });

  it.each([
    ['a null copyright', { copyright: null }, { copyright: null }],
    [
      'null years',
      { authors: [{ name: 'Anonymous', birth_year: null, death_year: null }] },
      { authors: [expect.objectContaining({ birth_year: null, death_year: null })] },
    ],
    ['no editors', { editors: undefined }, { editors: null }],
    ['empty editors', { editors: [] }, { editors: [] }],
    ['null editors', { editors: null }, { editors: null }],
    ['no summaries', { summaries: undefined }, { summaries: [], summary: null }],
    ['empty summaries', { summaries: [] }, { summaries: [], summary: null }],
    ['null summaries', { summaries: null }, { summaries: [], summary: null }],
    ['a null title', { title: null }, { title: '' }],
    ['an unknown field', { reading_level: 7 }, { id: 1342 }],
  ])('answers a row with %s, live and cached', async (_why, override, expected) => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () =>
        Response.json({ count: 1, generated: 'now', results: [{ ...completeRow, ...override }] }),
    });
    const service = makeService();
    const ctx = createMockContext();
    for (let call = 0; call < 2; call++) {
      expect((await service.searchBooks({ ids: [1342] }, ctx)).books).toEqual([
        expect.objectContaining(expected),
      ]);
    }
    expect(http.calls).toHaveLength(1);
  });

  it('asks again after an unreadable page instead of replaying it', async () => {
    vi.useFakeTimers();
    let results: unknown[] = [{ id: 84, title: 'Frankenstein' }];
    http.route({ match: ANY_CATALOG_URL, respond: () => Response.json({ count: 1, results }) });
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });
    for (const requests of [4, 8]) {
      const pending = service
        .searchBooks({ query: 'broken' }, ctx)
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(await pending).toMatchObject({ data: { reason: 'catalog_unavailable' } });
      expect(http.calls).toHaveLength(requests);
    }

    results = [completeRow];
    expect((await service.searchBooks({ query: 'broken' }, ctx)).books[0]?.id).toBe(1342);
    expect(http.calls).toHaveLength(9);
  });

  it('never caches a page shorter than its count, and answers the rows it does hold', async () => {
    let held = 10;
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count: 40, results: rowsFrom(1, held) }),
    });
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    await expect(service.searchBooks({ query: 'short' }, ctx)).rejects.toMatchObject({
      message: 'The Project Gutenberg catalog returned an incomplete page.',
      data: { reason: 'catalog_unavailable' },
    });
    expect(http.calls).toHaveLength(1);
    await expect(service.searchBooks({ query: 'short', limit: 10 }, ctx)).resolves.toMatchObject({
      totalCount: 40,
      hasMore: true,
    });
    await expect(service.searchBooks({ query: 'short', limit: 11 }, ctx)).rejects.toMatchObject({
      data: { reason: 'catalog_unavailable' },
    });
    expect(http.calls).toHaveLength(3);

    held = 32;
    for (let call = 0; call < 2; call++) {
      expect((await service.searchBooks({ query: 'short' }, ctx)).books).toHaveLength(20);
    }
    expect(http.calls).toHaveLength(4);
  });

  it.each([
    ['an empty result set', 1, 0, 0],
    ['a full page', 1, 33, 32],
    ['a genuine last page', 2, 40, 8],
    ['a page larger than the native size', 1, 40, 40],
  ])('caches %s', async (_shape, page, count, held) => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count, results: rowsFrom(1, held) }),
    });
    const service = makeService();
    const ctx = createMockContext();
    for (let call = 0; call < 2; call++) {
      const result = await service.searchBooks({ page, limit: 32 }, ctx);
      expect(result).toMatchObject({ totalCount: count });
      expect(result.books).toHaveLength(Math.min(held, 32));
    }
    expect(http.calls).toHaveLength(1);
  });

  it.each([
    ['a first page one row short', 1, 40, 31],
    ['a last page one row short', 2, 40, 7],
  ])('does not cache %s', async (_shape, page, count, held) => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count, results: rowsFrom(1, held) }),
    });
    const service = makeService();
    const ctx = createMockContext();
    const native = { page: (page - 1) * 32 + 1, limit: 1 };
    for (let call = 0; call < 2; call++) {
      expect((await service.searchBooks(native, ctx)).books).toHaveLength(1);
    }
    expect(http.calls).toHaveLength(2);
  });

  it('ignores pages cached before every page was validated', async () => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count: 1, results: [completeRow] }),
    });
    const ctx = createMockContext();
    const url = createHash('sha256').update(`${CATALOG_BASE}?ids=1342`).digest('hex');
    await ctx.state.set(`gutendex/page/${url}`, {
      count: 1,
      results: [{ ...completeRow, title: 'Unvalidated page' }],
    });
    expect((await makeService().searchBooks({ ids: [1342] }, ctx)).books[0]?.title).toBe(
      'Pride and Prejudice',
    );
    expect(http.calls).toHaveLength(1);
  });
});

// ── A caller page spanning two native pages that disagree (#73) ──────────────

describe('GutendexService — native page pairs', () => {
  let http: FetchMockHarness;
  /** Book IDs the catalog holds now, in result order; a test edits it between requests. */
  let catalog: number[];
  /** Answers a native page itself, or null for the catalog's own answer. */
  let onRequest: (page: number, request: Request) => Response | Promise<Response> | null;

  const ids = (first: number, total: number) =>
    Array.from({ length: total }, (_, index) => first + index);
  const pageOf32 = (page: number) => catalog.slice((page - 1) * 32, page * 32);
  const answer = (page: number, held = pageOf32(page)) =>
    page > 1 && held.length === 0
      ? Response.json({ detail: 'Invalid page.' }, { status: 404 })
      : Response.json({
          count: catalog.length,
          results: held.map((id) => ({ ...completeRow, id })),
        });
  /** The native pages requested so far, in order. */
  const requested = () =>
    http.calls.map(({ request }) => Number(new URL(request.url).searchParams.get('page') ?? 1));
  /** A service and context that already hold native page 1 of the current catalog. */
  async function withFirstPageCached() {
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });
    await service.searchBooks({}, ctx);
    expect(requested()).toEqual([1]);
    return { service, ctx };
  }

  beforeEach(() => {
    catalog = ids(1, 64);
    onRequest = () => null;
    http = createFetchMock();
    http.install();
    http.route({
      match: ANY_CATALOG_URL,
      respond: async (request) => {
        const page = Number(new URL(request.url).searchParams.get('page') ?? 1);
        return (await onRequest(page, request)) ?? answer(page);
      },
    });
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it('answers from a fresh pair when the cached first page predates a catalog update', async () => {
    const { service, ctx } = await withFirstPageCached();
    catalog = [900, ...ids(1, 64)];

    const result = await service.searchBooks({ page: 2 }, ctx);

    expect(result.books.map(({ id }) => id)).toEqual(ids(20, 20));
    expect(result).toMatchObject({ totalCount: 65, hasMore: true, page: 2, source: 'live' });
    expect(requested()).toEqual([1, 2, 1, 2]);

    const repeat = await service.searchBooks({ page: 2 }, ctx);
    expect(repeat).toEqual(result);
    expect((await service.searchBooks({}, ctx)).books[0]?.id).toBe(900);
    expect(http.calls).toHaveLength(4);
  });

  it('makes no extra request for a pair that agrees, cached or not', async () => {
    const { service, ctx } = await withFirstPageCached();
    for (let call = 0; call < 2; call++) {
      const result = await service.searchBooks({ page: 2 }, ctx);
      expect(result.books.map(({ id }) => id)).toEqual(ids(21, 20));
    }
    expect(requested()).toEqual([1, 2]);
  });

  it('answers the shorter window when the second page is gone after the catalog shrank', async () => {
    const { service, ctx } = await withFirstPageCached();
    catalog = ids(1, 30);

    const result = await service.searchBooks({ page: 2 }, ctx);

    expect(result.books.map(({ id }) => id)).toEqual(ids(21, 10));
    expect(result).toMatchObject({ totalCount: 30, hasMore: false });
    expect(requested()).toEqual([1, 2, 1, 2]);
  });

  it('reports page_out_of_range when the fresh catalog ends where the window starts', async () => {
    const { service, ctx } = await withFirstPageCached();
    catalog = ids(1, 20);

    await expect(service.searchBooks({ page: 2 }, ctx)).rejects.toMatchObject({
      data: { reason: 'page_out_of_range' },
    });
    expect(requested()).toEqual([1, 2, 1, 2]);
  });

  it('refetches both when the second page is too short for the window at the same count', async () => {
    const { service, ctx } = await withFirstPageCached();
    let short = true;
    onRequest = (page) => {
      if (page !== 2 || !short) return null;
      short = false;
      return answer(2, pageOf32(2).slice(0, 7));
    };

    const result = await service.searchBooks({ page: 2 }, ctx);

    expect(result.books.map(({ id }) => id)).toEqual(ids(21, 20));
    expect(requested()).toEqual([1, 2, 1, 2]);
  });

  it('keeps a second page that is short only past the window', async () => {
    const { service, ctx } = await withFirstPageCached();
    onRequest = (page) => (page === 2 ? answer(2, pageOf32(2).slice(0, 8)) : null);

    const result = await service.searchBooks({ page: 2 }, ctx);

    expect(result.books.map(({ id }) => id)).toEqual(ids(21, 20));
    expect(requested()).toEqual([1, 2]);
  });

  it('holds the fresh first page to the same completeness check', async () => {
    const { service, ctx } = await withFirstPageCached();
    catalog = ids(1, 65);
    onRequest = (page) => (page === 1 ? answer(1, pageOf32(1).slice(0, 25)) : null);

    await expect(service.searchBooks({ page: 2 }, ctx)).rejects.toMatchObject({
      message: 'The Project Gutenberg catalog returned an incomplete page.',
      data: { reason: 'catalog_unavailable' },
    });
    expect(requested()).toEqual([1, 2, 1, 2]);
  });

  it('fails after one refetch that still disagrees, and recovers on the next call', async () => {
    const { service, ctx } = await withFirstPageCached();
    let moving = true;
    onRequest = (page) => {
      if (!moving) return null;
      catalog = ids(1, 64 + page);
      return answer(page);
    };

    await expect(service.searchBooks({ page: 2 }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'The Project Gutenberg catalog changed between pages.',
      data: {
        reason: 'catalog_unavailable',
        recovery: { hint: declaredRecovery('search', 'catalog_unavailable') },
      },
    });
    expect(requested()).toEqual([1, 2, 1, 2]);

    moving = false;
    const result = await service.searchBooks({ page: 2 }, ctx);
    expect(result.books.map(({ id }) => id)).toEqual(ids(21, 20));
    expect(requested()).toEqual([1, 2, 1, 2, 1, 2]);
  });

  it('reports a refusal of the refetch as the refusal', async () => {
    const { service, ctx } = await withFirstPageCached();
    catalog = ids(1, 65);
    onRequest = () => (http.calls.length > 2 ? new Response('refused', { status: 403 }) : null);

    await expect(service.searchBooks({ page: 2 }, ctx)).rejects.toMatchObject({
      data: { reason: 'catalog_rejected' },
    });
    expect(requested()).toEqual([1, 2, 1, 2]);
  });

  it('passes a cancellation during the refetch through as cancellation', async () => {
    const controller = new AbortController();
    const service = makeService();
    const ctx = createMockContext({
      errors: gutenbergSearchBooks.errors,
      signal: controller.signal,
    });
    await service.searchBooks({}, ctx);
    catalog = ids(1, 65);
    onRequest = (_page, request) => {
      if (http.calls.length < 3) return null;
      if (http.calls.length === 4) controller.abort('client gave up');
      return stallingResponder(request);
    };

    const error = (await service
      .searchBooks({ page: 2 }, ctx)
      .catch((reason: unknown) => reason)) as McpError;

    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error.data).not.toHaveProperty('reason');
    expect(requested()).toEqual([1, 2, 1, 2]);
  });

  it('refetches both pages together inside the one catalog allowance', async () => {
    vi.useFakeTimers();
    const { service, ctx } = await withFirstPageCached();
    catalog = ids(1, 65);
    onRequest = (page) => new Promise((resolve) => setTimeout(() => resolve(answer(page)), 7_000));

    const pending = service.searchBooks({ page: 2 }, ctx).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(14_500);

    expect(await pending).toMatchObject({ totalCount: 65, page: 2 });
    expect(requested()).toEqual([1, 2, 1, 2]);
  });

  it('settles a stalled refetch at the deadline the first attempt started', async () => {
    vi.useFakeTimers();
    const { service, ctx } = await withFirstPageCached();
    catalog = ids(1, 65);
    onRequest = (page, request) =>
      http.calls.length > 2
        ? stallingResponder(request)
        : new Promise((resolve) => setTimeout(() => resolve(answer(page)), 10_000));

    let settled = false;
    const pending = service
      .searchBooks({ page: 2 }, ctx)
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(14_900);
    expect(settled).toBe(false);
    expect(requested()).toEqual([1, 2, 1, 2]);
    await vi.advanceTimersByTimeAsync(200);

    expect(await pending).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'catalog_unavailable' },
    });
  });
});

// ── Per-book RDF lookup and its cache (#59) ──────────────────────────────────

describe('GutendexService — per-book RDF lookup', () => {
  let http: FetchMockHarness;

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it('reads a book the mirror cannot answer from its own RDF record, with no Gutendex request', async () => {
    http.route({
      match: rdfUrl(79964),
      respond: () =>
        new Response(readRdf(79964), { headers: { 'content-type': 'application/octet-stream' } }),
    });

    const book = await makeService().getBook(
      79964,
      createMockContext({ errors: gutenbergGetBook.errors }),
    );

    expect(book).toMatchObject({
      id: 79964,
      title: 'Mothers still',
      authors: [{ name: 'Hull, Helen R. (Helen Rose)', birth_year: 1888, death_year: 1971 }],
      languages: ['en'],
      copyright: false,
      media_type: 'Text',
      has_plain_text: true,
      is_readable: true,
      source_notes: [],
      formats: {
        'text/plain; charset=utf-8': 'https://www.gutenberg.org/files/79964/79964-0.txt',
        'text/html': 'https://www.gutenberg.org/files/79964/79964-h/79964-h.htm',
      },
    });
    expect(http.calls.map((call) => call.request.url)).toEqual([rdfUrl(79964)]);
  });

  it('keeps direct bibliographic notes from the record, which the live catalog never carried', async () => {
    http.route({ match: rdfUrl(84), respond: () => new Response(readRdf(84)) });

    const book = await makeService().getBook(84, createMockContext());

    expect(book.source_notes).toEqual(
      expect.arrayContaining([expect.stringContaining('#41445 (1818 ed.) and #42324 (1831 ed.)')]),
    );
  });

  it('caches the parsed record for an hour, so a repeat makes no request', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-11T00:00:00Z') });
    http.route({ match: rdfUrl(84), respond: () => new Response(readRdf(84)) });
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergGetBook.errors });

    const first = await service.getBook(84, ctx);
    expect(first.title).toBe(FRANKENSTEIN);
    vi.setSystemTime(new Date('2026-11-11T00:59:00Z'));
    expect(await service.getBook(84, ctx)).toEqual(first);
    expect(http.calls).toHaveLength(1);
    // The entry is the parsed record, not the RDF document it came from.
    expect(await ctx.state.get('gutenberg/book/v4/84')).toEqual(first);
    expect(first.files).toHaveLength(14);

    vi.setSystemTime(new Date('2026-11-11T01:00:01Z'));
    await service.getBook(84, ctx);
    expect(http.calls).toHaveLength(2);
  });

  it('ignores catalog records cached under retired keys', async () => {
    http.route({ match: rdfUrl(84), respond: () => new Response(readRdf(84)) });
    const ctx = createMockContext();
    await ctx.state.set('gutendex/book/84', { ...rawBook, id: 84, title: 'Stale Gutendex shape' });
    await ctx.state.set('gutenberg/book/v1/84', { id: 84, title: 'Stale RDF shape' });
    await ctx.state.set('gutenberg/book/v2/84', { id: 84, title: 'Stale v2 RDF shape' });
    await ctx.state.set('gutenberg/book/v3/84', { id: 84, title: 'Stale v3 RDF shape' });

    const book = await makeService().getBook(84, ctx);

    expect(book.title).toBe(FRANKENSTEIN);
    expect(book).toMatchObject({
      id: 84,
      edition: null,
      series: [],
      files: expect.any(Array),
      lcc: expect.any(Array),
      release_date: expect.any(String),
    });
    expect(book.files).toHaveLength(14);
    expect(http.calls).toHaveLength(1);
  });
});

// ── Catalog host disclosure through ctx.log (#14) ────────────────────────────

describe('GutendexService — log payload disclosure', () => {
  let http: FetchMockHarness;

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('emits no log payload carrying the configured catalog host on a cache hit', async () => {
    // ctx.log is dual-sink, so a URL in the payload is a URL a client that raised
    // its log level reads. Assert the host is absent rather than that the search
    // arguments are present — only the former catches a re-added url field.
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count: 1, next: null, previous: null, results: [rawBook] }),
    });
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });
    const service = makeService();

    await service.searchBooks({ query: 'austen', languages: ['en'] }, ctx);
    await service.searchBooks({ query: 'austen', languages: ['en'] }, ctx);

    expect(http.calls).toHaveLength(1);
    const payloads = JSON.stringify((ctx.log as MockContextLogger).calls);
    expect(payloads).not.toContain(CATALOG_HOST);
    expect(payloads).not.toContain('/books/');
  });

  it('keeps the search arguments in the cache-hit log so it stays diagnosable', async () => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json({ count: 33, next: null, previous: null, results: [rawBook] }),
    });
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });
    const service = makeService();

    await service.searchBooks({ query: 'austen', languages: ['en'], page: 2, limit: 32 }, ctx);
    await service.searchBooks({ query: 'austen', languages: ['en'], page: 2, limit: 32 }, ctx);

    const hit = (ctx.log as MockContextLogger).calls.find(
      (call) => call.msg === 'Catalog cache hit',
    );
    expect(hit?.data).toMatchObject({ query: 'austen', languages: ['en'], page: 2 });
  });

  it('emits no catalog or content-mirror host on a single-book cache hit', async () => {
    http.route({ match: rdfUrl(84), respond: () => new Response(readRdf(84)) });
    const ctx = createMockContext({ errors: gutenbergGetBook.errors });
    const service = makeService();

    await service.getBook(84, ctx);
    await service.getBook(84, ctx);

    expect(http.calls).toHaveLength(1);
    const payloads = JSON.stringify((ctx.log as MockContextLogger).calls);
    expect(payloads).not.toContain(CATALOG_HOST);
    expect(payloads).not.toContain(MIRROR_HOST);
  });
});

// ── Upstream editors and summaries preserved through normalization (#11) ─────
//
// Only the live search normalizes Gutendex records; a single-book lookup the local
// mirror cannot answer reads the book's RDF instead.

/** One live search page holding `book`, as Gutendex answers an `ids` query. */
function pageOf(book: RawBook) {
  return { count: 1, next: null, previous: null, results: [book] };
}

describe('GutendexService — normalizeBook fidelity', () => {
  let http: FetchMockHarness;

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  /** Shaped after the live Gutendex record for 45304, which carries one editor. */
  const editedRawBook: RawBook = makeRawBook({
    id: 45304,
    title: 'The City of God, Volume I',
    authors: [{ name: 'Augustine, of Hippo, Saint', birth_year: 354, death_year: 430 }],
    editors: [{ name: 'Dods, Marcus', birth_year: 1834, death_year: 1909 }],
    summaries: ['A work of Christian philosophy.'],
  });

  /** Shaped after the live Gutendex record for 76639, which carries two summaries. */
  const twoSummaryRawBook: RawBook = makeRawBook({
    id: 76639,
    title: 'Eloisa : $b or, A series of original letters',
    translators: [{ name: 'Kenrick, W. (William)', birth_year: null, death_year: 1779 }],
    summaries: [
      'The first English translation of Julie, ou La Nouvelle Heloise.',
      'A shorter blurb.',
    ],
  });

  it('populates editors from the upstream array instead of hardcoding empty', async () => {
    http.route({ match: ANY_CATALOG_URL, respond: () => Response.json(pageOf(editedRawBook)) });
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const result = await makeService().searchBooks({ ids: [45304] }, ctx);

    expect(result.books[0]?.editors).toEqual([
      { name: 'Dods, Marcus', birth_year: 1834, death_year: 1909 },
    ]);
    expect(result.books[0]?.summaries).toEqual(['A work of Christian philosophy.']);
  });

  it('preserves every upstream summary in upstream order and keeps summary as the first', async () => {
    http.route({
      match: ANY_CATALOG_URL,
      respond: () => Response.json(pageOf(twoSummaryRawBook)),
    });
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const [book] = (await makeService().searchBooks({ ids: [76639] }, ctx)).books;

    expect(book?.summaries).toEqual([
      'The first English translation of Julie, ou La Nouvelle Heloise.',
      'A shorter blurb.',
    ]);
    expect(book?.summary).toBe('The first English translation of Julie, ou La Nouvelle Heloise.');
  });

  it('preserves null editors and empty summaries when upstream omits both', async () => {
    // Older self-hosted Gutendex instances omit editors (added Oct 2025) and summaries;
    // editors stays null so callers never confuse an older server with zero editors.
    http.route({ match: ANY_CATALOG_URL, respond: () => Response.json(pageOf(rawBook)) });
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const [book] = (await makeService().searchBooks({ ids: [1342] }, ctx)).books;

    expect(book?.editors).toBeNull();
    expect(book?.files).toBeNull();
    expect(book?.summaries).toEqual([]);
    expect(book?.summary).toBeNull();
  });
});

// ── Adaptive native page size for self-hosted Gutendex (#84) ─────────────────

describe('GutendexService — adaptive native page size', () => {
  let http: FetchMockHarness;

  const ids = (first: number, total: number) =>
    Array.from({ length: total }, (_, index) => first + index);
  const requested = () =>
    http.calls.map(({ request }) => Number(new URL(request.url).searchParams.get('page') ?? 1));

  function routeCatalog(
    pageSize: number,
    getCatalog: () => number[],
    options?: {
      omitNext?: boolean;
      override?: (page: number, request: Request) => Response | Promise<Response> | null;
    },
  ) {
    http.route({
      match: ANY_CATALOG_URL,
      respond: async (request) => {
        const page = Number(new URL(request.url).searchParams.get('page') ?? 1);
        const custom = await options?.override?.(page, request);
        if (custom) return custom;
        const catalog = getCatalog();
        const slice = catalog.slice((page - 1) * pageSize, page * pageSize);
        if (page > 1 && slice.length === 0) {
          return Response.json({ detail: 'Invalid page.' }, { status: 404 });
        }
        const hasNext = page * pageSize < catalog.length;
        const nextUrl = hasNext ? `${CATALOG_BASE}?page=${page + 1}` : null;
        return Response.json({
          count: catalog.length,
          ...(options?.omitNext ? {} : { next: nextUrl }),
          results: slice.map((id) => ({ ...completeRow, id })),
        });
      },
    });
  }

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it('characterizes public 32-row paging with zero extra requests on cold and warm calls', async () => {
    const catalog = ids(1, 200);
    routeCatalog(32, () => catalog);

    const cold = makeService();
    const coldCtx = createMockContext({ errors: gutenbergSearchBooks.errors });
    const page5 = await cold.searchBooks({ page: 5, limit: 32 }, coldCtx);
    expect(page5.books.map(({ id }) => id)).toEqual(ids(129, 32));
    expect(requested()).toEqual([5]);

    http.reset();
    routeCatalog(32, () => catalog);
    const warm = makeService();
    const warmCtx = createMockContext({ errors: gutenbergSearchBooks.errors });
    const p1 = await warm.searchBooks({ page: 1, limit: 20 }, warmCtx);
    const p2 = await warm.searchBooks({ page: 2, limit: 20 }, warmCtx);
    const p3 = await warm.searchBooks({ page: 3, limit: 20 }, warmCtx);
    expect(p1.books.map(({ id }) => id)).toEqual(ids(1, 20));
    expect(p2.books.map(({ id }) => id)).toEqual(ids(21, 20));
    expect(p3.books.map(({ id }) => id)).toEqual(ids(41, 20));
    expect(requested()).toEqual([1, 2]);
  });

  it('characterizes 32-row paging when upstream fixtures omit the next field', async () => {
    const catalog = ids(1, 70);
    routeCatalog(32, () => catalog, { omitNext: true });
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const page2 = await service.searchBooks({ page: 2, limit: 20 }, ctx);
    expect(page2.books.map(({ id }) => id)).toEqual(ids(21, 20));
    expect(requested()).toEqual([1, 2]);
  });

  it('characterizes empty result set on page 1 and out-of-range on page 2', async () => {
    routeCatalog(100, () => []);
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const page1 = await service.searchBooks({ query: 'nothing' }, ctx);
    expect(page1).toMatchObject({ books: [], totalCount: 0, hasMore: false, page: 1 });
    await expect(service.searchBooks({ query: 'nothing', page: 2 }, ctx)).rejects.toMatchObject({
      data: { reason: 'page_out_of_range' },
    });
    expect(requested()).toEqual([1]);
  });

  it('returns IDs 21-40 in one request on a 100-row catalog (#84 repro)', async () => {
    routeCatalog(100, () => ids(1, 250));
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const result = await service.searchBooks({ sort: 'ascending', limit: 20, page: 2 }, ctx);

    expect(result.books.map(({ id }) => id)).toEqual(ids(21, 20));
    expect(result).toMatchObject({ totalCount: 250, hasMore: true, page: 2, source: 'live' });
    expect(requested()).toEqual([1]);
  });

  it('reuses cached page 1 across caller pages 1-5 on a 100-row catalog', async () => {
    routeCatalog(100, () => ids(1, 250));
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    for (let page = 1; page <= 5; page++) {
      const result = await service.searchBooks({ sort: 'ascending', limit: 20, page }, ctx);
      expect(result.books.map(({ id }) => id)).toEqual(ids((page - 1) * 20 + 1, 20));
      expect(result.hasMore).toBe(true);
    }
    expect(requested()).toEqual([1]);
  });

  it('spans native pages 1 and 2 at offset 96 (limit 32, page 4) on a 100-row catalog', async () => {
    routeCatalog(100, () => ids(1, 250));
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    await service.searchBooks({ limit: 32, page: 1 }, ctx);
    const page4 = await service.searchBooks({ limit: 32, page: 4 }, ctx);

    expect(page4.books.map(({ id }) => id)).toEqual(ids(97, 32));
    expect(page4).toMatchObject({ totalCount: 250, hasMore: true, page: 4 });
    expect(requested()).toEqual([1, 2]);
  });

  it('raises the page-size bound without locking when page 1 holds all rows', async () => {
    let catalog = ids(1, 50);
    routeCatalog(100, () => catalog);
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const first = await service.searchBooks({ query: 'small', limit: 20, page: 1 }, ctx);
    const second = await service.searchBooks({ query: 'small', limit: 20, page: 2 }, ctx);
    expect(first.books.map(({ id }) => id)).toEqual(ids(1, 20));
    expect(second.books.map(({ id }) => id)).toEqual(ids(21, 20));
    expect(requested()).toEqual([1]);

    // The server's true PAGE_SIZE is 100, larger than the 50-row single-page query above;
    // a cold page > 1 on a larger query must still detect the mismatch and learn 100.
    catalog = ids(1, 250);
    const bigger = await service.searchBooks({ query: 'large', limit: 20, page: 4 }, ctx);
    expect(bigger.books.map(({ id }) => id)).toEqual(ids(61, 20));
    expect(requested()).toEqual([1, 2, 1]);
  });

  it('recovers a cold oversized page > 1 via one page-1 fetch without caching the oversized page', async () => {
    let truncatePage2 = true;
    const catalog = ids(1, 250);
    routeCatalog(100, () => catalog, {
      override: (page) => {
        if (page !== 2 || !truncatePage2) return null;
        return Response.json({
          count: catalog.length,
          next: `${CATALOG_BASE}?page=3`,
          results: catalog.slice(100, 150).map((id) => ({ ...completeRow, id })),
        });
      },
    });
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const page3 = await service.searchBooks({ limit: 20, page: 3 }, ctx);
    expect(page3.books.map(({ id }) => id)).toEqual(ids(41, 20));
    expect(requested()).toEqual([2, 1]);

    // Truncated 50-of-100 page 2 was not cached while unconfirmed; once recovered, page 6 gets all rows.
    truncatePage2 = false;
    const page6 = await service.searchBooks({ limit: 20, page: 6 }, ctx);
    expect(page6.books.map(({ id }) => id)).toEqual(ids(101, 20));
    const page10 = await service.searchBooks({ limit: 20, page: 10 }, ctx);
    expect(page10.books.map(({ id }) => id)).toEqual(ids(181, 20));
    expect(requested()).toEqual([2, 1, 2]);
  });

  it('recovers a cold page > 1 whose next: null contradicts the assumed page size', async () => {
    routeCatalog(100, () => ids(1, 132));
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const page2 = await service.searchBooks({ limit: 32, page: 2 }, ctx);

    expect(page2.books.map(({ id }) => id)).toEqual(ids(33, 32));
    expect(page2).toMatchObject({ totalCount: 132, hasMore: true, page: 2 });
    expect(requested()).toEqual([2, 1]);
  });

  it('recovers an unconfirmed 404 Invalid page when all rows sit on page 1', async () => {
    routeCatalog(100, () => ids(1, 100));
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const page2 = await service.searchBooks({ limit: 32, page: 2 }, ctx);

    expect(page2.books.map(({ id }) => id)).toEqual(ids(33, 32));
    expect(page2).toMatchObject({ totalCount: 100, hasMore: true, page: 2 });
    expect(requested()).toEqual([2, 1]);
  });

  it('recovers an unconfirmed 404 when the corrected offset spans later native pages', async () => {
    routeCatalog(100, () => ids(1, 250));
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const page7 = await service.searchBooks({ limit: 32, page: 7 }, ctx);

    expect(page7.books.map(({ id }) => id)).toEqual(ids(193, 32));
    expect(page7).toMatchObject({ totalCount: 250, hasMore: true, page: 7 });
    expect(requested()).toEqual([7, 1, 2, 3]);
  });

  it('reuses the already-fetched native page when cold recovery resolves to the same page number', async () => {
    routeCatalog(40, () => ids(1, 100));
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    // offset = 40 -> initial floor(40/32)+1 = 2, corrected floor(40/40)+1 = 2.
    const page3 = await service.searchBooks({ limit: 20, page: 3 }, ctx);

    expect(page3.books.map(({ id }) => id)).toEqual(ids(41, 20));
    expect(requested()).toEqual([2, 1]);
  });

  it('distinguishes unconfirmed vs confirmed truly out-of-range pages', async () => {
    routeCatalog(100, () => ids(1, 100));
    const unconfirmed = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    await expect(unconfirmed.searchBooks({ page: 99, limit: 20 }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'page_out_of_range' },
    });
    expect(requested()).toEqual([62, 1]);

    // Confirmed 100-row service skips the page-1 probe on a truly out-of-range 404.
    http.reset();
    routeCatalog(100, () => ids(1, 250));
    const confirmed = makeService();
    const ctx2 = createMockContext({ errors: gutenbergSearchBooks.errors });
    await confirmed.searchBooks({ page: 1, limit: 20 }, ctx2);
    await expect(confirmed.searchBooks({ page: 99, limit: 20 }, ctx2)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'page_out_of_range' },
    });
    expect(requested()).toEqual([1, 20]);
  });

  it('keeps cold page-1 recovery inside the single 15-second catalog budget', async () => {
    vi.useFakeTimers();
    routeCatalog(100, () => ids(1, 100), {
      override: (page, request) => {
        if (page === 2) {
          return new Promise((resolve) =>
            setTimeout(
              () => resolve(Response.json({ detail: 'Invalid page.' }, { status: 404 })),
              10_000,
            ),
          );
        }
        return stallingResponder(request);
      },
    });
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    let settled = false;
    const pending = makeService()
      .searchBooks({ limit: 32, page: 2 }, ctx)
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(14_900);
    expect(settled).toBe(false);
    expect(requested()).toEqual([2, 1]);
    await vi.advanceTimersByTimeAsync(200);

    expect(await pending).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'catalog_unavailable' },
    });
  });

  it('does not cache a truncated 50-of-100 page 2 on a confirmed 100-row catalog', async () => {
    const catalog = ids(1, 250);
    let held = 50;
    routeCatalog(100, () => catalog, {
      override: (page) =>
        page === 2
          ? Response.json({
              count: catalog.length,
              next: `${CATALOG_BASE}?page=3`,
              results: catalog.slice(100, 100 + held).map((id) => ({ ...completeRow, id })),
            })
          : null,
    });
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    await service.searchBooks({ limit: 20, page: 1 }, ctx);
    const partial = await service.searchBooks({ limit: 20, page: 6 }, ctx);
    expect(partial.books.map(({ id }) => id)).toEqual(ids(101, 20));
    await expect(service.searchBooks({ limit: 20, page: 8 }, ctx)).rejects.toMatchObject({
      data: { reason: 'catalog_unavailable' },
    });
    expect(requested()).toEqual([1, 2, 2]);

    held = 100;
    const recovered = await service.searchBooks({ limit: 20, page: 8 }, ctx);
    const cached = await service.searchBooks({ limit: 20, page: 9 }, ctx);
    expect(recovered.books.map(({ id }) => id)).toEqual(ids(141, 20));
    expect(cached.books.map(({ id }) => id)).toEqual(ids(161, 20));
    expect(requested()).toEqual([1, 2, 2, 2]);
  });

  it('does not downgrade confirmed nativePageSize on a later truncated page 1', async () => {
    const catalog = ids(1, 250);
    let truncateOther = true;
    routeCatalog(100, () => catalog, {
      override: (_page, request) => {
        if (!truncateOther || new URL(request.url).searchParams.get('search') !== 'short') {
          return null;
        }
        return Response.json({
          count: catalog.length,
          next: `${CATALOG_BASE}?search=short&page=2`,
          results: catalog.slice(0, 50).map((id) => ({ ...completeRow, id })),
        });
      },
    });
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    await service.searchBooks({ query: 'warm', limit: 20, page: 1 }, ctx);
    await expect(
      service.searchBooks({ query: 'short', limit: 20, page: 3 }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'catalog_unavailable' } });
    // Truncated 50-of-100 page 1 was not cached, and nativePageSize remained 100.
    truncateOther = false;
    const recovered = await service.searchBooks({ query: 'short', limit: 20, page: 3 }, ctx);
    expect(recovered.books.map(({ id }) => id)).toEqual(ids(41, 20));
    expect(http.calls).toHaveLength(3);
  });

  it('neither locks nativePageSize nor caches a page 1 whose next: null contradicts its count', async () => {
    const catalog = ids(1, 250);
    let broken = true;
    routeCatalog(100, () => catalog, {
      override: (page) =>
        broken && page === 1
          ? Response.json({
              count: catalog.length,
              next: null,
              results: catalog.slice(0, 50).map((id) => ({ ...completeRow, id })),
            })
          : null,
    });
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    const first = await service.searchBooks({ limit: 20, page: 1 }, ctx);
    expect(first.books.map(({ id }) => id)).toEqual(ids(1, 20));
    expect(requested()).toEqual([1]);

    // The contradictory page 1 was not cached and did not lock nativePageSize to 50.
    broken = false;
    const page4 = await service.searchBooks({ limit: 20, page: 4 }, ctx);
    expect(page4.books.map(({ id }) => id)).toEqual(ids(61, 20));
    expect(requested()).toEqual([1, 2, 1]);
  });

  it('refetches both native pages past cache when a 100-row boundary pair disagrees (#73)', async () => {
    let catalog = ids(1, 200);
    routeCatalog(100, () => catalog);
    const service = makeService();
    const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });

    await service.searchBooks({ limit: 20, page: 1 }, ctx);
    catalog = [900, ...ids(1, 200)];

    const page4 = await service.searchBooks({ limit: 32, page: 4 }, ctx);
    expect(page4.books.map(({ id }) => id)).toEqual(ids(96, 32));
    expect(page4).toMatchObject({ totalCount: 201, hasMore: true, page: 4 });
    expect(requested()).toEqual([1, 2, 1, 2]);
  });

  it('warms nativePageSize and page-1 cache from gutenberg_browse_popular for search continuation', async () => {
    routeCatalog(100, () => ids(1, 250));
    initGutendexService({} as AppConfig, createInMemoryStorage(), {
      gutendexBaseUrl: CATALOG_BASE,
      gutenbergTextBaseUrl: MIRROR_HOST,
      mirrorPath: ':memory:',
    });
    const ctx = createMockContext({ errors: gutenbergBrowsePopular.errors });

    const browseOutput = await gutenbergBrowsePopular.handler(
      gutenbergBrowsePopular.input.parse({ limit: 20 }),
      ctx,
    );
    expect(browseOutput.books.map(({ id }) => id)).toEqual(ids(1, 20));
    const browseFormatted = gutenbergBrowsePopular.format!(browseOutput)
      .map((block) => ('text' in block ? block.text : ''))
      .join('\n');
    expect(browseFormatted).toContain('**[1]**');
    expect(browseFormatted).toContain('**[20]**');
    const continuation = getEnrichment(ctx).continuation as {
      tool: string;
      arguments: Record<string, unknown>;
    };
    expect(continuation).toEqual({
      tool: 'gutenberg_search_books',
      arguments: { sort: 'popular', page: 2, limit: 20 },
    });

    // Continuation reuses both the warmed nativePageSize (100) and cached page 1: 0 extra HTTP calls.
    const searchOutput = await gutenbergSearchBooks.handler(
      gutenbergSearchBooks.input.parse(continuation.arguments),
      ctx as unknown as Parameters<typeof gutenbergSearchBooks.handler>[1],
    );
    expect(searchOutput.books.map(({ id }) => id)).toEqual(ids(21, 20));
    const searchFormatted = gutenbergSearchBooks.format!(searchOutput)
      .map((block) => ('text' in block ? block.text : ''))
      .join('\n');
    expect(searchFormatted).toContain('**[21]**');
    expect(searchFormatted).toContain('**[40]**');
    expect(requested()).toEqual([1]);
  });

  it('exposes 100-row paging, cap, empty result, out-of-range recovery, and invalid input on both tool surfaces', async () => {
    let catalog = ids(1, 250);
    routeCatalog(100, () => catalog);
    initGutendexService({} as AppConfig, createInMemoryStorage(), {
      gutendexBaseUrl: CATALOG_BASE,
      gutenbergTextBaseUrl: MIRROR_HOST,
      mirrorPath: ':memory:',
    });
    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      result.content.map((block) => ('text' in block ? block.text : '')).join('\n');

    const browse = await runToolContract(gutenbergBrowsePopular, { limit: 20 });
    expect(browse.isError).toBeFalsy();
    const browseData = browse.structuredContent as {
      books: { id: number }[];
      continuation: { tool: string; arguments: Record<string, unknown> };
    };
    expect(browseData.books.map(({ id }) => id)).toEqual(ids(1, 20));
    expect(textOf(browse)).toContain('Continue with gutenberg_search_books');

    const continued = await runToolContract(
      gutenbergSearchBooks,
      browseData.continuation.arguments,
    );
    expect(continued.isError).toBeFalsy();
    expect(
      (continued.structuredContent as { books: { id: number }[] }).books.map(({ id }) => id),
    ).toEqual(ids(21, 20));
    expect(textOf(continued)).toContain('**[21]**');
    expect(textOf(continued)).toContain('**[40]**');

    const capped = await runToolContract(gutenbergSearchBooks, { limit: 100, page: 2 });
    expect(capped.structuredContent).toMatchObject({
      requestedLimit: 100,
      appliedLimit: 32,
      page: 2,
    });
    expect(
      (capped.structuredContent as { books: { id: number }[] }).books.map(({ id }) => id),
    ).toEqual(ids(33, 32));
    expect(textOf(capped)).toContain('Requested limit: 100 | Applied limit: 32');

    const beyond = await runToolContract(gutenbergSearchBooks, { page: 99, limit: 20 });
    expect(beyond.isError).toBe(true);
    expect(beyond.structuredContent).toMatchObject({
      error: { data: { reason: 'page_out_of_range' } },
    });
    expect(textOf(beyond)).toContain('Page 99 is beyond');
    expect(textOf(beyond)).toContain('page_out_of_range');

    const invalid = await runToolContract(gutenbergSearchBooks, { limit: 0 });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({ error: { code: -32602 } });

    catalog = [];
    const empty = await runToolContract(gutenbergSearchBooks, { query: 'nothing' });
    expect(empty.isError).toBeFalsy();
    expect(empty.structuredContent).toMatchObject({ books: [], totalCount: 0, hasMore: false });
    expect(textOf(empty)).toContain('**0 books found**');
  });
});
