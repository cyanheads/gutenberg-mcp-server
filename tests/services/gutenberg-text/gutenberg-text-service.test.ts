/**
 * @fileoverview Tests for GutenbergTextService's mirror ladder — the shared budget,
 * the sanitized text_fetch_failed contract it raises, and the boundaries of that
 * translation (caller cancels and cache errors are not upstream outages).
 * @module tests/services/gutenberg-text/gutenberg-text-service.test
 */

import { gzipSync } from 'node:zlib';
import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { databaseError, JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockHarness,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gutenbergGetText } from '@/mcp-server/tools/definitions/gutenberg-get-text.tool.js';
import {
  GutenbergTextService,
  initGutenbergTextService,
} from '@/services/gutenberg-text/gutenberg-text-service.js';
import type { CachedText } from '@/services/gutenberg-text/types.js';
import { GutendexService, initGutendexService } from '@/services/gutendex/gutendex-service.js';
import type { Book } from '@/services/gutendex/types.js';
import { stallingResponder } from '../../helpers/stalling-responder.js';

/** Host the stubbed mirror answers on. No real request ever leaves the suite. */
const MIRROR_HOST = 'https://mirror.test';
const BOOK_ID = 1342;
/** The one app setting the text service reads. */
const appConfig = { storage: { providerType: 'in-memory' } } as AppConfig;
/** The cache path resolveTextUrl derives from the id — what must not reach the client. */
const RESOLVED_URL = `${MIRROR_HOST}/cache/epub/${BOOK_ID}/pg${BOOK_ID}.txt`;

function makeService(): GutenbergTextService {
  return new GutenbergTextService(appConfig, createInMemoryStorage(), {
    gutendexBaseUrl: 'https://catalog.test/books/',
    gutenbergTextBaseUrl: MIRROR_HOST,
    mirrorPath: ':memory:',
  });
}

/** A plain-text cache entry holding `text`, as the passage and chunk tests read it. */
const cachedOf = (text: string): CachedText => ({
  text,
  sourceFormat: 'text/plain; charset=utf-8',
  title: 'T',
  textUpdated: null,
});

const book: Book = {
  id: BOOK_ID,
  title: 'Pride and Prejudice',
  authors: [
    { name: 'Austen, Jane', birth_year: 1775, death_year: 1817, aliases: null, webpage: null },
  ],
  translators: [],
  editors: [],
  subjects: [],
  bookshelves: [],
  languages: ['en'],
  copyright: false,
  media_type: 'Text',
  download_count: 75000,
  summary: null,
  summaries: [],
  files: null,
  formats: { 'text/plain; charset=utf-8': 'https://www.gutenberg.org/ebooks/1342.txt.utf-8' },
  has_plain_text: true,
  is_readable: true,
  source_notes: null,
  alternative_titles: null,
  contents: null,
  contributors: null,
  edition: null,
  lcc: null,
  reading_ease: null,
  release_date: null,
  series: null,
  source_imprint: null,
};

const MIRROR_FILE = [
  'Title: Pride and Prejudice',
  '',
  '*** START OF THE PROJECT GUTENBERG EBOOK PRIDE AND PREJUDICE ***',
  'It is a truth universally acknowledged.',
  '*** END OF THE PROJECT GUTENBERG EBOOK PRIDE AND PREJUDICE ***',
  'License boilerplate.',
].join('\n');

/** The HTML cache path resolveTextUrl derives for a book with no plain-text format. */
const RESOLVED_HTML_URL = `${MIRROR_HOST}/cache/epub/${BOOK_ID}/pg${BOOK_ID}-images.html`;

/** Same book, but only the mirror's generated HTML is on offer — the htmlToText path. */
const htmlOnlyBook: Book = {
  ...book,
  formats: { 'text/html': 'https://www.gutenberg.org/ebooks/1342.html.images' },
  has_plain_text: false,
};

/** Where a lookup the local catalog mirror cannot answer reads the book's own record. */
const RESOLVED_RDF_URL = `${MIRROR_HOST}/cache/epub/${BOOK_ID}/pg${BOOK_ID}.rdf`;

/** A minimal per-book RDF record carrying `record`'s title, media type, and formats. */
function bookRdf(record: Book): string {
  const files = Object.entries(record.formats)
    .map(
      ([mimeType, url]) =>
        `<dcterms:hasFormat><pgterms:file rdf:about="${url}"><dcterms:format><rdf:Description><rdf:value>${mimeType}</rdf:value></rdf:Description></dcterms:format></pgterms:file></dcterms:hasFormat>`,
    )
    .join('');
  return `<?xml version="1.0" encoding="utf-8"?><rdf:RDF xmlns:dcterms="http://purl.org/dc/terms/" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:pgterms="http://www.gutenberg.org/2009/pgterms/"><pgterms:ebook rdf:about="ebooks/${record.id}"><dcterms:title>${record.title}</dcterms:title><dcterms:type><rdf:Description><rdf:value>${record.media_type}</rdf:value></rdf:Description></dcterms:type>${files}</pgterms:ebook></rdf:RDF>`;
}

/** Serve `html` as the HTML-only book's mirror file and return what the real pipeline stores. */
async function fetchHtmlEntry(http: FetchMockHarness, html: string): Promise<CachedText> {
  http.route({ match: RESOLVED_HTML_URL, respond: () => new Response(html) });
  const ctx = createMockContext({ errors: gutenbergGetText.errors });
  return makeService().fetchAndCacheText(htmlOnlyBook, BOOK_ID, ctx);
}

/**
 * An HTML book whose prose carries both plain character references and references
 * that are themselves escaped — `&amp;lt;` is the four characters `&lt;`, not `<`.
 */
const MIRROR_HTML_FILE = [
  '<html><body>',
  '<p>*** START OF THE PROJECT GUTENBERG EBOOK PRIDE AND PREJUDICE ***</p>',
  '<p>Tom &amp; Jerry wrote &amp;lt;b&amp;gt; on the slate.</p>',
  '<p>Markup: &lt;em&gt;, quote: &quot;yes&quot;, apostrophe: &apos;tis, numeric: &#65;.</p>',
  '<p>Unknown:&nbsp;entity.</p>',
  '<p>Prototype:&constructor;entity.</p>',
  '<p>*** END OF THE PROJECT GUTENBERG EBOOK PRIDE AND PREJUDICE ***</p>',
  '</body></html>',
].join('\n');

describe('GutenbergTextService — mirror ladder', () => {
  let http: FetchMockHarness;

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it.each(['text', 'book', 'page'] as const)(
    'preserves a cancelled cache-write rejection on %s',
    async (lane) => {
      http.route({ match: RESOLVED_URL, respond: () => new Response(MIRROR_FILE) });
      http.route({ match: RESOLVED_RDF_URL, respond: () => new Response(bookRdf(book)) });
      http.route({
        match: /^https:\/\/catalog.test\//,
        respond: () =>
          Response.json(
            lane === 'page' ? { count: 1, next: null, previous: null, results: [book] } : book,
          ),
      });
      const controller = new AbortController();
      const ctx = createMockContext({ signal: controller.signal });
      const rejection = new Error('write rejected');
      vi.spyOn(ctx.state, 'set').mockImplementation(async () => {
        controller.abort('client cancelled');
        throw rejection;
      });
      const catalog = new GutendexService({} as AppConfig, createInMemoryStorage(), {
        gutendexBaseUrl: 'https://catalog.test/books/',
        gutenbergTextBaseUrl: MIRROR_HOST,
        mirrorPath: ':memory:',
      });
      const pending =
        lane === 'text'
          ? makeService().fetchAndCacheText(book, BOOK_ID, ctx)
          : lane === 'book'
            ? catalog.getBook(BOOK_ID, ctx)
            : catalog.searchBooks({}, ctx);
      await expect(pending).rejects.toBe(rejection);
      expect(http.calls).toHaveLength(1);
    },
  );

  it('fetches, strips, and caches a book on the first attempt', async () => {
    http.route({ match: RESOLVED_URL, respond: () => new Response(MIRROR_FILE) });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });

    const entry = await makeService().fetchAndCacheText(book, BOOK_ID, ctx);

    expect(entry.text).toBe('It is a truth universally acknowledged.');
    expect(entry.sourceFormat).toBe('text/plain; charset=utf-8');
    expect(entry.title).toBe('Pride and Prejudice');
    expect(http.calls).toHaveLength(1);
  });

  it.each(['text', 'book', 'page'] as const)(
    'returns fetched data when real provider capacity rejects the %s cache write',
    async (lane) => {
      http.route({ match: RESOLVED_URL, respond: () => new Response(MIRROR_FILE) });
      http.route({ match: RESOLVED_RDF_URL, respond: () => new Response(bookRdf(book)) });
      http.route({
        match: /^https:\/\/catalog.test\//,
        respond: () =>
          Response.json(
            lane === 'page' ? { count: 1, next: null, previous: null, results: [book] } : book,
          ),
      });
      const ctx = createMockContext();
      const storage = createInMemoryStorage({ maxEntries: 1 });
      const request = {
        requestId: 'capacity',
        timestamp: new Date().toISOString(),
        operation: 'capacity',
        tenantId: ctx.tenantId,
      };
      await storage.set('occupied', 'live entry', request, { ttl: 86400 });
      const keys: string[] = [];
      vi.spyOn(ctx.state, 'set').mockImplementation(async (key, value, options) => {
        keys.push(key);
        await storage.set(key, value, request, options);
      });
      const warning = vi.spyOn(ctx.log, 'warning');
      const catalog = new GutendexService({} as AppConfig, storage, {
        gutendexBaseUrl: 'https://catalog.test/books/',
        gutenbergTextBaseUrl: MIRROR_HOST,
        mirrorPath: ':memory:',
      });
      const call = () =>
        lane === 'text'
          ? makeService().fetchAndCacheText(book, BOOK_ID, ctx)
          : lane === 'book'
            ? catalog.getBook(BOOK_ID, ctx)
            : catalog.searchBooks({}, ctx);
      for (let i = 0; i < 2; i++) {
        const result = await call();
        expect(result).toMatchObject(
          lane === 'text'
            ? { text: 'It is a truth universally acknowledged.' }
            : lane === 'book'
              ? { id: BOOK_ID }
              : { books: [{ id: BOOK_ID }], totalCount: 1 },
        );
        expect(await storage.get(keys[i] as string, request)).toBeNull();
      }
      expect(http.calls).toHaveLength(2);
      expect(warning.mock.calls).toEqual(
        keys.map((cacheKey) => ['Cache write failed', { cacheKey }]),
      );
      expect(await storage.get('occupied', request)).toBe('live entry');
    },
  );

  it.each([
    [0, 33000, false],
    [14000, 33000, false],
    [14000, 37000, true],
  ])(
    'shares the allowance after %i ms catalog and a %i ms text body',
    async (catalogMs, textMs, fails) => {
      vi.useFakeTimers();
      const config = {
        gutendexBaseUrl: 'https://catalog.test/books/',
        gutenbergTextBaseUrl: MIRROR_HOST,
        mirrorPath: ':memory:',
      };
      const storage = createInMemoryStorage();
      initGutendexService({} as AppConfig, storage, config);
      initGutenbergTextService(appConfig, storage, config);
      const body = (request: Request, value: string, delayMs: number) =>
        new Response(
          new ReadableStream({
            start(controller) {
              const timer = setTimeout(() => {
                controller.enqueue(new TextEncoder().encode(value));
                controller.close();
              }, delayMs);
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
        );
      http.route({
        match: RESOLVED_RDF_URL,
        respond: (request) => body(request, bookRdf(book), catalogMs),
      });
      http.route({ match: RESOLVED_URL, respond: (request) => body(request, MIRROR_FILE, textMs) });
      const pending = runToolContract(gutenbergGetText, { id: BOOK_ID, limit: 100 });
      await vi.advanceTimersByTimeAsync(50001);
      const result = await pending;
      expect(result.isError ?? false).toBe(fails);
      if (fails) {
        expect(result.structuredContent).toMatchObject({
          error: {
            message: `The Gutenberg text download for book ${BOOK_ID} did not finish in time.`,
            data: { reason: 'text_fetch_failed', recovery: { hint: expect.any(String) } },
          },
        });
        expect(JSON.stringify(result.content)).toContain('did not finish in time');
        expect(JSON.stringify(result.content)).toContain('Recovery:');
      } else {
        expect(result.structuredContent).toMatchObject({
          text: 'It is a truth universally acknowledged.',
          title: book.title,
        });
        expect(JSON.stringify(result.content)).toContain('It is a truth universally acknowledged.');
      }
      expect(http.calls.filter((call) => call.request.url === RESOLVED_URL)).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain('mirror.test');
    },
  );

  it('allows a retry to finish a slow body within the remaining allowance', async () => {
    vi.useFakeTimers();
    let requests = 0;
    http.route({
      match: RESOLVED_URL,
      respond: (request) => {
        requests++;
        if (requests === 1) return new Response('busy', { status: 503 });
        return new Response(
          new ReadableStream({
            start(controller) {
              const timer = setTimeout(() => {
                controller.enqueue(new TextEncoder().encode(MIRROR_FILE));
                controller.close();
              }, 33000);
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
        );
      },
    });
    const pending = makeService().fetchAndCacheText(book, BOOK_ID, createMockContext());
    await vi.advanceTimersByTimeAsync(50000);
    expect(await pending).toMatchObject({ text: 'It is a truth universally acknowledged.' });
    expect(requests).toBe(2);
  });

  it('preserves a caller cancellation during text retry backoff without another request', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    http.route({ match: RESOLVED_URL, respond: () => new Response('busy', { status: 503 }) });
    const pending = makeService()
      .fetchAndCacheText(book, BOOK_ID, createMockContext({ signal: controller.signal }))
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(http.calls).toHaveLength(1);
    controller.abort('client cancelled in backoff');
    expect(await pending).toBe('client cancelled in backoff');
    await vi.advanceTimersByTimeAsync(50000);
    expect(http.calls).toHaveLength(1);
  });

  it('does not start text I/O when storage consumed the remaining upstream allowance', async () => {
    vi.useFakeTimers();
    const ctx = createMockContext();
    vi.spyOn(ctx.state, 'get').mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 50001);
      return null;
    });
    await expect(makeService().fetchAndCacheText(book, BOOK_ID, ctx)).rejects.toMatchObject({
      message: `The Gutenberg text download for book ${BOOK_ID} did not finish in time.`,
      data: { reason: 'text_fetch_failed' },
    });
    expect(http.calls).toHaveLength(0);
  });

  it.each(['stall', 'fast', 'cancel'] as const)(
    'carries %s failures through the real tool without exposing its upstream',
    async (failure) => {
      vi.useFakeTimers();
      const config = {
        gutendexBaseUrl: 'https://catalog.test/books/',
        gutenbergTextBaseUrl: MIRROR_HOST,
        mirrorPath: ':memory:',
      };
      const storage = createInMemoryStorage();
      initGutendexService({} as AppConfig, storage, config);
      initGutenbergTextService(appConfig, storage, config);
      http.route({ match: RESOLVED_RDF_URL, respond: () => new Response(bookRdf(book)) });
      http.route({
        match: RESOLVED_URL,
        respond:
          failure === 'stall'
            ? stallingResponder
            : () => new Response('private failure document', { status: 503 }),
      });
      const controller = new AbortController();
      const pending = runToolContract(
        gutenbergGetText,
        { id: BOOK_ID },
        { context: { signal: controller.signal } },
      );
      await vi.advanceTimersByTimeAsync(100);
      if (failure === 'cancel') controller.abort('client cancelled the read');
      await vi.advanceTimersByTimeAsync(50000);
      const result = await pending;
      expect(result.isError).toBe(true);
      if (failure === 'cancel') {
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.RequestCancelled },
        });
        expect(JSON.stringify(result.content)).toMatch(/cancel/i);
      } else {
        const message =
          failure === 'stall'
            ? `The Gutenberg text download for book ${BOOK_ID} did not finish in time.`
            : `Failed to fetch text for book ${BOOK_ID}: the Gutenberg mirror remained temporarily unavailable.`;
        expect(result.structuredContent).toMatchObject({
          error: {
            message,
            data: { reason: 'text_fetch_failed', recovery: { hint: expect.any(String) } },
          },
        });
        expect(JSON.stringify(result.content)).toContain(message);
        expect(JSON.stringify(result.content)).toContain('Recovery:');
      }
      expect(http.calls.filter((call) => call.request.url === RESOLVED_URL)).toHaveLength(
        failure === 'fast' ? 4 : 1,
      );
      expect(JSON.stringify(result)).not.toMatch(
        /mirror.test|private failure document|cache\/epub/,
      );
    },
  );

  it.each([
    [404, 'text_file_not_found', JsonRpcErrorCode.NotFound],
    [403, 'text_fetch_rejected', JsonRpcErrorCode.Forbidden],
    [400, 'text_fetch_rejected', JsonRpcErrorCode.Forbidden],
    [501, 'text_fetch_rejected', JsonRpcErrorCode.Forbidden],
  ])('sanitizes permanent HTTP %i without retrying or caching', async (status, reason, code) => {
    http.route({
      match: RESOLVED_URL,
      respond: () => new Response('private upstream body', { status }),
    });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const set = vi.spyOn(ctx.state, 'set');
    const error = (await makeService()
      .fetchAndCacheText(book, BOOK_ID, ctx)
      .catch((e: unknown) => e)) as McpError;
    expect(error.code).toBe(code);
    expect(error.data).toMatchObject({ reason, recovery: { hint: expect.any(String) } });
    expect(JSON.stringify({ message: error.message, data: error.data })).not.toMatch(
      /mirror.test|private upstream body|cache\/epub/,
    );
    expect(error.cause).toBeInstanceOf(McpError);
    expect(http.calls).toHaveLength(1);
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    [
      'text/plain; charset=utf-8',
      'text/html',
      '<html><body>Service unavailable; retry later.</body></html>',
    ],
    [
      'text/plain; charset=utf-8',
      'text/plain',
      '<!doctype html><html><body><h1>404 Not Found</h1></body></html>',
    ],
    ['text/html', 'text/html', '<html><body>Service unavailable; retry later.</body></html>'],
    [
      'text/html',
      'text/html',
      '<html><head><title>404 Not Found</title></head><body><h1>404 Not Found</h1><hr><center>nginx</center></body></html>',
    ],
    ['text/plain; charset=utf-8', 'application/json', '{"error":"private"}'],
    ['text/plain; charset=utf-8', 'text/plain', ''],
  ])('rejects invalid %s responses (%s) without caching', async (format, contentType, body) => {
    const html = format === 'text/html';
    http.route({
      match: html ? RESOLVED_HTML_URL : RESOLVED_URL,
      respond: () => new Response(body, { headers: { 'content-type': contentType } }),
    });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const set = vi.spyOn(ctx.state, 'set');
    await expect(
      makeService().fetchAndCacheText(html ? htmlOnlyBook : book, BOOK_ID, ctx),
    ).rejects.toMatchObject({
      data: { reason: 'invalid_text_response', recovery: { hint: expect.any(String) } },
    });
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    'The service unavailable error haunted him. Retry later, she said.\nA new chapter began.',
    '<html><body><h1>Service unavailable</h1><p>This was the name of a poem about errors.</p></body></html>',
  ])('accepts markerless literature mentioning errors', async (body) => {
    const html = body.startsWith('<html>');
    http.route({
      match: html ? RESOLVED_HTML_URL : RESOLVED_URL,
      respond: () =>
        new Response(body, { headers: { 'content-type': html ? 'text/html' : 'text/plain' } }),
    });
    const entry = await makeService().fetchAndCacheText(
      html ? htmlOnlyBook : book,
      BOOK_ID,
      createMockContext({ errors: gutenbergGetText.errors }),
    );
    expect(entry.text).toContain(html ? 'name of a poem' : 'A new chapter');
  });

  it.each([
    ['text/plain; charset=utf-8', 'application/octet-stream'],
    ['text/plain; charset=utf-8', 'text/html'],
    ['text/plain; charset=utf-8', 'application/json'],
    ['text/html', 'application/octet-stream'],
    ['text/html', 'application/json'],
    ['text/html', undefined],
    ['text/plain; charset=utf-8', undefined],
  ])('preserves legitimate %s despite a %s response header', async (format, contentType) => {
    const html = format === 'text/html';
    const body = html ? '<p>Caf&eacute; and markerless prose.</p>' : 'Café and markerless prose.';
    http.route({
      match: html ? RESOLVED_HTML_URL : RESOLVED_URL,
      respond: () => {
        const response = new Response(body);
        if (contentType) response.headers.set('content-type', contentType);
        else response.headers.delete('content-type');
        return response;
      },
    });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const service = makeService();
    for (let i = 0; i < 2; i++) {
      expect(
        (await service.fetchAndCacheText(html ? htmlOnlyBook : book, BOOK_ID, ctx)).text.trim(),
      ).toBe('Café and markerless prose.');
    }
    expect(http.calls).toHaveLength(1);
  });

  it('does not trust processed cache entries from the old extraction/validation version', async () => {
    http.route({ match: RESOLVED_URL, respond: () => new Response(MIRROR_FILE) });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    await ctx.state.set(`gutenberg/text/${BOOK_ID}`, {
      text: 'old invalid document',
      sourceFormat: 'text/plain; charset=utf-8',
      title: book.title,
    });
    expect((await makeService().fetchAndCacheText(book, BOOK_ID, ctx)).text).toBe(
      'It is a truth universally acknowledged.',
    );
    expect(http.calls).toHaveLength(1);
  });

  it('does not serve an entry cached under the previous text key', async () => {
    http.route({ match: RESOLVED_URL, respond: () => new Response(MIRROR_FILE) });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    await ctx.state.set(`gutenberg/text/v5/${BOOK_ID}`, {
      text: 'text from the previous processing version',
      sourceFormat: 'text/plain; charset=utf-8',
      title: book.title,
    });
    expect((await makeService().fetchAndCacheText(book, BOOK_ID, ctx)).text).toBe(
      'It is a truth universally acknowledged.',
    );
    expect(http.calls).toHaveLength(1);
  });

  it('propagates a cache-read failure unchanged without fetching', async () => {
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const failure = databaseError('Cache read rejected');
    vi.spyOn(ctx.state, 'get').mockRejectedValue(failure);
    await expect(makeService().fetchAndCacheText(book, BOOK_ID, ctx)).rejects.toBe(failure);
    expect(http.calls).toHaveLength(0);
  });

  it.each([
    [404, 'text/plain', 'private upstream body', 'text_file_not_found'],
    [403, 'text/plain', 'private upstream body', 'text_fetch_rejected'],
    [200, 'text/html', '<html><body>private upstream body</body></html>', 'invalid_text_response'],
  ])(
    'carries HTTP %i failures through both real tool surfaces',
    async (status, contentType, body, reason) => {
      const config = {
        gutendexBaseUrl: 'https://catalog.test/books/',
        gutenbergTextBaseUrl: MIRROR_HOST,
        mirrorPath: ':memory:',
      };
      const storage = createInMemoryStorage();
      initGutendexService({} as AppConfig, storage, config);
      initGutenbergTextService(appConfig, storage, config);
      http.route({ match: RESOLVED_RDF_URL, respond: () => new Response(bookRdf(book)) });
      http.route({
        match: RESOLVED_URL,
        respond: () => new Response(body, { status, headers: { 'content-type': contentType } }),
      });
      const result = await runToolContract(gutenbergGetText, { id: BOOK_ID });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason, recovery: { hint: expect.any(String) } } },
      });
      const wire = JSON.stringify(result);
      expect(wire).toContain('Recovery:');
      expect(wire).not.toMatch(/mirror.test|private upstream body|cache\/epub/);
    },
  );

  it('reports an exhausted ladder as text_fetch_failed with recovery, naming the book not the mirror', async () => {
    vi.useFakeTimers();
    http.route({ match: RESOLVED_URL, respond: () => new Response('busy', { status: 503 }) });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });

    const pending = makeService()
      .fetchAndCacheText(book, BOOK_ID, ctx)
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(20_000);
    const err = (await pending) as McpError;

    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({
      reason: 'text_fetch_failed',
      recovery: { hint: expect.any(String) },
    });
    expect(err.message).toContain(String(BOOK_ID));
    expect(err.message).not.toContain(MIRROR_HOST);
    expect(err.message).not.toContain(RESOLVED_URL);
    expect(err.message).not.toContain('cache/epub');
    expect(err.message).toContain('remained temporarily unavailable');
    expect(err.message).not.toContain('in time');
    // The original — URL and all — stays reachable server-side for logs only.
    expect(err.cause).toBeInstanceOf(McpError);
    expect((err.cause as McpError).message).toContain('mirror.test');
    expect(http.calls).toHaveLength(4);
  });

  it('aborts a stalled mirror at the budget', async () => {
    vi.useFakeTimers();
    http.route({ match: RESOLVED_URL, respond: stallingResponder });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });

    const pending = makeService()
      .fetchAndCacheText(book, BOOK_ID, ctx)
      .catch((e: unknown) => e);

    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(49_900);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(200);
    const err = (await pending) as McpError;

    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({
      reason: 'text_fetch_failed',
      recovery: { hint: expect.any(String) },
    });
    expect(err.data).not.toHaveProperty('retryAttempts');
    expect(err.message).not.toContain('failed after');
  });

  it('propagates a caller cancel rather than reporting the mirror as failed', async () => {
    const controller = new AbortController();
    http.route({
      match: RESOLVED_URL,
      respond: (request) => {
        controller.abort('client gave up');
        return stallingResponder(request);
      },
    });
    const ctx = createMockContext({
      errors: gutenbergGetText.errors,
      signal: controller.signal,
    });

    const err = (await makeService()
      .fetchAndCacheText(book, BOOK_ID, ctx)
      .catch((e: unknown) => e)) as McpError;

    expect(err.data).toMatchObject({ errorSource: 'FetchAborted' });
    expect(err.data).not.toHaveProperty('reason');
    expect(err.code).not.toBe(JsonRpcErrorCode.ServiceUnavailable);
  });

  it('returns fetched text after a cache-write failure without disclosing its cause', async () => {
    http.route({ match: RESOLVED_URL, respond: () => new Response(MIRROR_FILE) });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const storageFailure = databaseError('https://private-cache.test/?token=secret');
    vi.spyOn(ctx.state, 'set').mockRejectedValue(storageFailure);

    const warning = vi.spyOn(ctx.log, 'warning');
    const entry = await makeService().fetchAndCacheText(book, BOOK_ID, ctx);
    expect(entry.text).toBe('It is a truth universally acknowledged.');
    expect(warning.mock.calls).toEqual([
      ['Cache write failed', { cacheKey: `gutenberg/text/v7/${BOOK_ID}` }],
    ]);
  });
});

// ── Parallel byte ranges for the largest plain-text files (#61) ──────────────

const MIB = 1024 * 1024;
const ETAG = '"6accf659-1b9d6be"';
const TOO_LARGE_RECOVERY =
  "This book's text file is too large for this server to download within one call; repeating the call will not help. Search gutenberg_search_books for another edition of the work.";
/**
 * A stand-in connection delivers one chunk per tick. Each fake-timer firing costs a real
 * macrotask, which a loaded machine stretches, so a long tick keeps a capped read to a
 * few dozen firings.
 */
const TICK_MS = 2_000;

/**
 * A plain-text edition of exactly `size` bytes: markers around ASCII prose, with a
 * four-byte character straddling each boundary a four-way split cuts.
 */
function largeEdition(size: number): Uint8Array {
  const encoder = new TextEncoder();
  const head = encoder.encode('*** START OF THE PROJECT GUTENBERG EBOOK LARGE ***\n');
  const tail = encoder.encode('\n*** END OF THE PROJECT GUTENBERG EBOOK LARGE ***\n');
  const line = encoder.encode('It is a truth universally acknowledged.\n');
  const bytes = new Uint8Array(size);
  const proseEnd = size - tail.length;
  for (let at = head.length; at < proseEnd; at += line.length) {
    bytes.set(line.subarray(0, proseEnd - at), at);
  }
  bytes.set(head, 0);
  bytes.set(tail, proseEnd);
  const span = Math.ceil(size / 4);
  for (let index = 1; index < 4; index++) bytes.set(encoder.encode('😀'), index * span - 2);
  return bytes;
}

/** A body that delivers `bytes`, `bytesPerTick` per tick when capped, and errors on abort. */
function mirrorBody(
  request: Request,
  bytes: Uint8Array,
  bytesPerTick: number | undefined,
  onCancel: () => void,
): ReadableStream<Uint8Array> {
  let offset = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      request.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          if (done) return;
          done = true;
          controller.error(request.signal.reason);
        },
        { once: true },
      );
    },
    pull(controller) {
      const deliver = () => {
        const chunk = bytes.subarray(offset, bytesPerTick ? offset + bytesPerTick : bytes.length);
        offset += chunk.length;
        controller.enqueue(chunk);
        if (offset >= bytes.length) {
          done = true;
          controller.close();
        }
      };
      if (!bytesPerTick) {
        deliver();
        return;
      }
      return new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          deliver();
          resolve();
        }, TICK_MS);
      });
    },
    cancel() {
      clearTimeout(timer);
      done = true;
      onCancel();
    },
  });
}

interface StandInMirror {
  /** Whole-file bodies the reader cancelled. */
  cancelled: number;
  /** Every request the mirror received, in arrival order, signals live. */
  requests: Request[];
}

/**
 * A stand-in for gutenberg.pglaf.org serving `bytes` at book `id`'s plain-text cache
 * path: `Accept-Ranges`, a strong ETag, `Range` honored only under a matching `If-Range`.
 * `bytesPerTick` caps every connection's throughput, as the real mirror does.
 * `headers` overrides the whole-file response's headers (null removes one), and
 * `answerRange` replaces the answer to a range request.
 */
function standInMirror(
  http: FetchMockHarness,
  bytes: Uint8Array,
  {
    id = BOOK_ID,
    bytesPerTick,
    headers = {},
    answerRange,
  }: {
    id?: number;
    bytesPerTick?: number;
    headers?: Record<string, string | null>;
    answerRange?: (
      request: Request,
      start: number,
      end: number,
    ) => Response | Promise<Response> | undefined;
  } = {},
): StandInMirror {
  const mirror: StandInMirror = { cancelled: 0, requests: [] };
  const wholeHeaders = new Headers({
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(bytes.length),
    'accept-ranges': 'bytes',
    etag: ETAG,
  });
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) wholeHeaders.delete(name);
    else wholeHeaders.set(name, value);
  }
  http.route({
    match: `${MIRROR_HOST}/cache/epub/${id}/pg${id}.txt`,
    respond: (request) => {
      mirror.requests.push(request);
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '');
      if (!range || request.headers.get('if-range') !== ETAG) {
        const wireBytes =
          wholeHeaders.get('content-encoding') === 'gzip' &&
          request.headers.get('accept-encoding')?.includes('gzip')
            ? new Uint8Array(gzipSync(bytes))
            : bytes;
        return new Response(
          mirrorBody(request, wireBytes, bytesPerTick, () => {
            mirror.cancelled += 1;
          }),
          { headers: wholeHeaders },
        );
      }
      const start = Number(range[1]);
      const end = Number(range[2]);
      const answer = answerRange?.(request, start, end);
      if (answer) return answer;
      return new Response(
        mirrorBody(request, bytes.subarray(start, end + 1), bytesPerTick, () => {}),
        {
          status: 206,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'content-length': String(end - start + 1),
            'content-range': `bytes ${start}-${end}/${bytes.length}`,
            etag: ETAG,
          },
        },
      );
    },
  });
  return mirror;
}

/** The four `Range` values a read of `size` bytes asks for. */
function rangesOf(size: number): string[] {
  const span = Math.ceil(size / 4);
  return [0, 1, 2, 3].map(
    (index) => `bytes=${index * span}-${Math.min(size, (index + 1) * span) - 1}`,
  );
}

describe('GutenbergTextService — ranged reads of the largest files', () => {
  let http: FetchMockHarness;
  /**
   * Teardown aborts this and waits for every read the test started, so a test that
   * fails or times out with ranges in flight leaves none running into the next test.
   */
  let teardown: AbortController;
  let reads: Promise<unknown>[];
  const SIZE = 8 * MIB + 4096;
  const span = Math.ceil(SIZE / 4);

  beforeEach(() => {
    http = createFetchMock();
    http.install();
    teardown = new AbortController();
    reads = [];
  });

  afterEach(async () => {
    teardown.abort();
    await Promise.allSettled(reads);
    http.restore();
    vi.useRealTimers();
  });

  /** A tool context the teardown cancels, as well as any `signal` of the test's own. */
  const context = (signal?: AbortSignal) =>
    createMockContext({
      errors: gutenbergGetText.errors,
      signal: signal ? AbortSignal.any([teardown.signal, signal]) : teardown.signal,
    });

  /** Read book `id`'s plain text, tracked for teardown. */
  const read = ({
    ctx = context(),
    deadlineAtMs,
    id = BOOK_ID,
  }: {
    ctx?: Context;
    deadlineAtMs?: number;
    id?: number;
  } = {}) => {
    const pending = makeService().fetchAndCacheText(book, id, ctx, deadlineAtMs);
    reads.push(pending);
    return pending;
  };

  it('reads a file one capped connection cannot carry in four ranges, byte-identical to a single read', async () => {
    vi.useFakeTimers();
    const bytes = largeEdition(9 * MIB);
    /** 150 KiB/s per connection: one connection needs 61 s for the file, one range 15.4 s. */
    const bytesPerTick = 300 * 1024;
    /**
     * The same file on one capped connection, in capped ranges, and uncapped as the
     * reference, each under its own ID so all three reads start before the first await.
     */
    const ONE_CONNECTION_ID = BOOK_ID + 1;
    const REFERENCE_ID = BOOK_ID + 2;
    standInMirror(http, bytes, {
      id: ONE_CONNECTION_ID,
      bytesPerTick,
      headers: { 'accept-ranges': null },
    });
    const mirror = standInMirror(http, bytes, { bytesPerTick });
    standInMirror(http, bytes, { id: REFERENCE_ID, headers: { 'accept-ranges': null } });

    const single = read({ id: ONE_CONNECTION_ID }).catch((error: unknown) => error);
    const ranged = read();
    const reference = read({ id: REFERENCE_ID });
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    /** Both handlers, so a read the teardown cancels leaves no rejection unhandled. */
    ranged.then(markSettled, markSettled);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(settled).toBe(true);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await single).toMatchObject({
      message: `The Gutenberg text download for book ${ONE_CONNECTION_ID} did not finish in time.`,
      data: { reason: 'text_fetch_failed' },
    });

    const entry = await ranged;
    const expected = await reference;
    expect(entry.text.length).toBe(expected.text.length);
    expect(entry.text === expected.text).toBe(true);

    expect(mirror.requests.map((request) => request.headers.get('range'))).toEqual([
      null,
      ...rangesOf(bytes.length),
    ]);
    expect(mirror.requests[0]?.headers.get('accept-encoding')).toBe(
      process.versions.bun ? 'gzip, deflate, br, zstd' : null,
    );
    for (const request of mirror.requests.slice(1)) {
      expect(request.headers.get('accept-encoding')).toBe('identity');
      expect(request.headers.get('if-range')).toBe(ETAG);
    }
    expect(mirror.cancelled).toBe(1);
  });

  it('decodes a character split across each range boundary once, after assembly', async () => {
    const bytes = largeEdition(SIZE);
    for (let index = 1; index < 4; index++) {
      // A UTF-8 continuation byte opens the range: the boundary splits the character.
      expect((bytes[index * span] as number) & 0xc0).toBe(0x80);
    }
    const mirror = standInMirror(http, bytes);
    const entry = await read();
    expect(mirror.requests).toHaveLength(5);
    for (const request of mirror.requests.slice(1)) {
      expect(request.headers.get('accept-encoding')).toBe('identity');
      expect(request.headers.get('if-range')).toBe(ETAG);
    }
    expect(entry.text.match(/😀/gu)).toHaveLength(3);
    expect(entry.text).not.toContain('�');
  });

  it('reads a body one byte over 8 MiB as four ranges', async () => {
    const mirror = standInMirror(http, largeEdition(8 * MIB + 1));
    await read();
    expect(mirror.requests.map((request) => request.headers.get('range'))).toEqual([
      null,
      ...rangesOf(8 * MIB + 1),
    ]);
  });

  it.each([
    ['a body of exactly 8 MiB', 8 * MIB, {}],
    ['a compressed body', SIZE, { 'content-encoding': 'gzip' }],
    ['a body without Accept-Ranges', SIZE, { 'accept-ranges': null }],
    ['Accept-Ranges: none', SIZE, { 'accept-ranges': 'none' }],
    ['a body without an ETag', SIZE, { etag: null }],
    ['a weak ETag', SIZE, { etag: `W/${ETAG}` }],
    ['a body without Content-Length', SIZE, { 'content-length': null }],
  ])('reads %s on one connection, as before', async (_name, size, headers) => {
    const mirror = standInMirror(http, largeEdition(size), { headers });
    const entry = await read();
    expect(mirror.requests).toHaveLength(1);
    expect(mirror.requests[0]?.headers.get('range')).toBeNull();
    expect(mirror.requests[0]?.headers.get('accept-encoding')).toBe(
      process.versions.bun ? 'gzip, deflate, br, zstd' : null,
    );
    expect(mirror.cancelled).toBe(0);
    expect(entry.text.match(/😀/gu)).toHaveLength(3);
  });

  it.each([
    [
      'the whole file with 200',
      (bytes: Uint8Array) =>
        new Response(bytes, { headers: { 'content-length': String(bytes.length) } }),
    ],
    [
      'a 200 that carries the requested Content-Range',
      (bytes: Uint8Array, start: number, end: number) =>
        new Response(bytes.subarray(start, end + 1), {
          headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` },
        }),
    ],
    [
      'a different Content-Range',
      (bytes: Uint8Array, start: number, end: number) =>
        new Response(bytes.subarray(start + 1, end + 2), {
          status: 206,
          headers: { 'content-range': `bytes ${start + 1}-${end + 1}/${bytes.length}` },
        }),
    ],
    [
      'a different total',
      (bytes: Uint8Array, start: number, end: number) =>
        new Response(bytes.subarray(start, end + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${bytes.length + 1}` },
        }),
    ],
    [
      'a Content-Encoding',
      (bytes: Uint8Array, start: number, end: number) =>
        new Response(bytes.subarray(start, end + 1), {
          status: 206,
          headers: {
            'content-range': `bytes ${start}-${end}/${bytes.length}`,
            'content-encoding': 'gzip',
          },
        }),
    ],
    [
      'a body one byte short',
      (bytes: Uint8Array, start: number, end: number) =>
        new Response(bytes.subarray(start, end), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` },
        }),
    ],
    [
      'a body one byte long',
      (bytes: Uint8Array, start: number, end: number) =>
        new Response(bytes.subarray(start, end + 2), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` },
        }),
    ],
  ])(
    'fails a range answered with %s as text_fetch_failed, assembling nothing',
    async (_name, answer) => {
      const bytes = largeEdition(SIZE);
      const mirror = standInMirror(http, bytes, {
        answerRange: (_request, start, end) =>
          start === span ? answer(bytes, start, end) : undefined,
      });
      const ctx = context();
      const set = vi.spyOn(ctx.state, 'set');
      const error = (await read({ ctx }).catch((e: unknown) => e)) as McpError;
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toBe(
        `Failed to fetch text for book ${BOOK_ID}: the Gutenberg mirror remained temporarily unavailable.`,
      );
      expect(error.data).toMatchObject({
        reason: 'text_fetch_failed',
        recovery: { hint: expect.any(String) },
      });
      const second = rangesOf(SIZE)[1];
      expect(mirror.requests.filter((r) => r.headers.get('range') === second)).toHaveLength(1);
      expect(set).not.toHaveBeenCalled();
    },
  );

  it('fails a 404 on one range as text_file_not_found without retry, aborting the others', async () => {
    vi.useFakeTimers();
    const stalled: Request[] = [];
    const mirror = standInMirror(http, largeEdition(SIZE), {
      answerRange: (request, start) => {
        if (start === span) return new Response('missing', { status: 404 });
        stalled.push(request);
        return stallingResponder(request);
      },
    });
    let settled = false;
    const pending = read()
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    /**
     * Short of the first retry backoff: a retried 404, or a range left running, holds
     * the read open.
     */
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(true);
    const error = (await pending) as McpError;
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({
      reason: 'text_file_not_found',
      recovery: { hint: expect.any(String) },
    });
    expect(mirror.requests).toHaveLength(5);
    expect(stalled).toHaveLength(3);
    expect(stalled.every((request) => request.signal.aborted)).toBe(true);
  });

  it('retries a transient failure on one range alone within the allowance', async () => {
    vi.useFakeTimers();
    let failures = 0;
    const third = 2 * span;
    const mirror = standInMirror(http, largeEdition(SIZE), {
      answerRange: (_request, start) =>
        start === third && failures++ === 0 ? new Response('busy', { status: 503 }) : undefined,
    });
    const pending = read();
    await vi.advanceTimersByTimeAsync(5_000);
    const entry = await pending;
    const ranges = rangesOf(SIZE);
    expect(mirror.requests.map((request) => request.headers.get('range'))).toEqual([
      null,
      ...ranges,
      ranges[2],
    ]);
    expect(entry.text.match(/😀/gu)).toHaveLength(3);
  });

  it("gives up at once on a range retry that cannot fit the read's remaining allowance", async () => {
    vi.useFakeTimers();
    standInMirror(http, largeEdition(SIZE), {
      answerRange: () => new Response('busy', { status: 503 }),
    });
    let settled = false;
    /** A 1 s allowance cannot hold the first backoff, which waits at least 1.5 s. */
    const pending = read({ deadlineAtMs: Date.now() + 1_000 })
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe(true);
    expect(await pending).toMatchObject({
      message: `Failed to fetch text for book ${BOOK_ID}: the Gutenberg mirror remained temporarily unavailable.`,
      data: { reason: 'text_fetch_failed' },
    });
  });

  it('holds every range to the deadline the caller passed, not a fresh allowance', async () => {
    vi.useFakeTimers();
    const stalled: Request[] = [];
    standInMirror(http, largeEdition(SIZE), {
      answerRange: (request) => {
        stalled.push(request);
        return stallingResponder(request);
      },
    });
    let settled = false;
    const pending = read({ deadlineAtMs: Date.now() + 10_000 })
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(10_100);
    expect(settled).toBe(true);
    expect(await pending).toMatchObject({
      message: `The Gutenberg text download for book ${BOOK_ID} did not finish in time.`,
      data: { reason: 'text_fetch_failed' },
    });
    expect(stalled).toHaveLength(4);
    expect(stalled.every((request) => request.signal.aborted)).toBe(true);
  });

  it('fails at the allowance with every range in flight, aborting them all', async () => {
    vi.useFakeTimers();
    const stalled: Request[] = [];
    standInMirror(http, largeEdition(SIZE), {
      answerRange: (request) => {
        stalled.push(request);
        return stallingResponder(request);
      },
    });
    let settled = false;
    const pending = read()
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(49_900);
    expect(settled).toBe(false);
    expect(stalled).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: `The Gutenberg text download for book ${BOOK_ID} did not finish in time.`,
      data: { reason: 'text_fetch_failed', recovery: { hint: expect.any(String) } },
    });
    expect(stalled.every((request) => request.signal.aborted)).toBe(true);
  });

  it('stays a cancellation when the caller cancels with every range in flight', async () => {
    const controller = new AbortController();
    const stalled: Request[] = [];
    const mirror = standInMirror(http, largeEdition(SIZE), {
      answerRange: (request) => {
        stalled.push(request);
        if (stalled.length === 4) controller.abort('client cancelled the read');
        return stallingResponder(request);
      },
    });
    const error = (await read({ ctx: context(controller.signal) }).catch(
      (e: unknown) => e,
    )) as McpError;
    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error.data).not.toHaveProperty('reason');
    expect(stalled.every((request) => request.signal.aborted)).toBe(true);
    expect(mirror.requests).toHaveLength(5);
  });

  it('fails a file over 40 MiB before requesting any range, without retry or caching', async () => {
    vi.useFakeTimers();
    const mirror = standInMirror(http, new TextEncoder().encode(MIRROR_FILE), {
      bytesPerTick: 16,
      headers: { 'content-length': String(40 * MIB + 1) },
    });
    const ctx = context();
    const set = vi.spyOn(ctx.state, 'set');
    const pending = read({ ctx }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(50_001);
    const error = (await pending) as McpError;
    expect(error.code).toBe(JsonRpcErrorCode.InvalidRequest);
    expect(error.message).toBe(
      `The text file for book ${BOOK_ID} is 41,943,041 bytes, more than the 41,943,040 this server can download within one call.`,
    );
    expect(error.data).toMatchObject({
      reason: 'text_too_large',
      retryable: false,
      recovery: { hint: TOO_LARGE_RECOVERY },
    });
    expect(mirror.requests).toHaveLength(1);
    expect(mirror.cancelled).toBe(1);
    expect(set).not.toHaveBeenCalled();
  });

  it('reads a file of exactly 40 MiB in ranges', async () => {
    const mirror = standInMirror(http, new TextEncoder().encode(MIRROR_FILE), {
      headers: { 'content-length': String(40 * MIB) },
      answerRange: () => new Response('missing', { status: 404 }),
    });
    await expect(read()).rejects.toMatchObject({ data: { reason: 'text_file_not_found' } });
    expect(mirror.requests.map((request) => request.headers.get('range'))).toEqual([
      null,
      ...rangesOf(40 * MIB),
    ]);
  });

  it('carries text_too_large to both tool surfaces as not retryable', async () => {
    const config = {
      gutendexBaseUrl: 'https://catalog.test/books/',
      gutenbergTextBaseUrl: MIRROR_HOST,
      mirrorPath: ':memory:',
    };
    const storage = createInMemoryStorage();
    initGutendexService({} as AppConfig, storage, config);
    initGutenbergTextService(appConfig, storage, config);
    http.route({ match: RESOLVED_RDF_URL, respond: () => new Response(bookRdf(book)) });
    standInMirror(http, new TextEncoder().encode(MIRROR_FILE), {
      headers: { 'content-length': String(52_026_421) },
    });
    const call = runToolContract(
      gutenbergGetText,
      { id: BOOK_ID },
      { context: { signal: teardown.signal } },
    );
    reads.push(call);
    const result = await call;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidRequest,
        message: `The text file for book ${BOOK_ID} is 52,026,421 bytes, more than the 41,943,040 this server can download within one call.`,
        data: {
          reason: 'text_too_large',
          retryable: false,
          recovery: { hint: TOO_LARGE_RECOVERY },
        },
      },
    });
    const wire = JSON.stringify(result.content);
    expect(wire).toContain('52,026,421 bytes');
    expect(wire).toContain('repeating the call will not help');
    expect(wire).toContain('not retryable');
    expect(JSON.stringify(result)).not.toMatch(/mirror.test|cache\/epub/);
  });
});

// ── Mirror host disclosure through ctx.log (#14) ─────────────────────────────

describe('GutenbergTextService — log payload disclosure', () => {
  let http: FetchMockHarness;

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('emits no log payload carrying the configured mirror host on a successful fetch', async () => {
    // ctx.log is dual-sink: every call also leaves as notifications/message, so a
    // URL in the payload is a URL the client reads. Asserting the absence of the
    // host — rather than the presence of id/format — is what catches a re-added url.
    http.route({ match: RESOLVED_URL, respond: () => new Response(MIRROR_FILE) });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });

    await makeService().fetchAndCacheText(book, BOOK_ID, ctx);

    const payloads = JSON.stringify((ctx.log as MockContextLogger).calls);
    expect(payloads).not.toContain(MIRROR_HOST);
    expect(payloads).not.toContain('cache/epub');
  });

  it('keeps the book id and source format in the fetch log so it stays diagnosable', async () => {
    http.route({ match: RESOLVED_URL, respond: () => new Response(MIRROR_FILE) });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });

    await makeService().fetchAndCacheText(book, BOOK_ID, ctx);

    const fetchLog = (ctx.log as MockContextLogger).calls.find(
      (call) => call.msg === 'Fetching book text',
    );
    expect(fetchLog?.data).toEqual({ id: BOOK_ID, format: 'text/plain; charset=utf-8' });
  });

  it('emits no mirror host on the cache-hit path either', async () => {
    http.route({ match: RESOLVED_URL, respond: () => new Response(MIRROR_FILE) });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const service = makeService();

    await service.fetchAndCacheText(book, BOOK_ID, ctx);
    await service.fetchAndCacheText(book, BOOK_ID, ctx);

    expect(http.calls).toHaveLength(1);
    const payloads = JSON.stringify((ctx.log as MockContextLogger).calls);
    expect(payloads).not.toContain(MIRROR_HOST);
  });
});

// ── HTML entity decoding on the text/html fallback (#16) ─────────────────────

describe('GutenbergTextService — HTML entity decoding', () => {
  let http: FetchMockHarness;

  /** Fetch the HTML-only book through the real pipeline and return its stripped text. */
  async function readHtmlBook(): Promise<string> {
    const entry = await fetchHtmlEntry(http, MIRROR_HTML_FILE);
    expect(entry.sourceFormat).toBe('text/html');
    return entry.text;
  }

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it.each(['<', '<p', '&amp', '<div>'])(
    'bounds CPU growth for repeated HTML prefix %s over a 64× input span',
    (prefix) => {
      const service = makeService() as unknown as {
        processRaw(raw: string, format: string): { text: string };
      };
      const measure = (size: number) => {
        const raw = prefix.repeat(Math.ceil(size / prefix.length)).slice(0, size);
        const start = process.threadCpuUsage();
        for (let i = 0; i < 32; i++) service.processRaw(raw, 'text/html');
        const elapsed = process.threadCpuUsage(start);
        return elapsed.user + elapsed.system;
      };
      measure(5000);
      const baseline = measure(5000);
      expect(baseline).toBeGreaterThan(0);
      for (let size = 10000; size <= 320000; size *= 2) {
        const cpu = measure(size);
        expect(cpu).toBeLessThan(2_000_000);
        expect(cpu / baseline).toBeLessThan(256);
      }
    },
    15000,
  );

  it('preserves Unicode, nested blocks and table boundaries while excluding executable and style text', async () => {
    const html =
      '<html><head><style>hidden style</style></head><body><script>hidden script</script><div><p>Caf&eacute; &mdash; &ldquo;quoted&rdquo; &#x1F600; &#128512; &amp;lt;em&amp;gt;</p><div><p>Nested prose.</p></div></div><table><tr><th>Year</th><th>Value</th></tr><tr><td>1900</td><td>42</td></tr></table></body></html>';
    const entry = await fetchHtmlEntry(http, html);
    expect(entry.text).toContain('Café — “quoted” 😀 😀 &lt;em&gt;');
    expect(entry.text).toContain('Year\tValue\n1900\t42');
    expect(entry.text).toContain('Nested prose.');
    expect(entry.text).not.toContain('hidden');
  });

  it('suppresses nested template contents and separates prose after a table closes', async () => {
    const html =
      '<p>Before.</p><template>outer hidden<template><div>inner hidden</div></template>outer still hidden</template><table><tr><td>cell one<td>cell two</table>After.';
    const entry = await fetchHtmlEntry(http, html);
    expect(entry.text).not.toContain('hidden');
    expect(entry.text).toMatch(/cell one\tcell two\nAfter\./);
    expect(entry.text).toContain('Before.');
  });

  it('separates surrounding prose when a table omits its row start tag', async () => {
    const entry = await fetchHtmlEntry(http, 'intro<table><td>one<td>two</table>after');
    expect(entry.text).toBe('intro\none\ttwo\nafter');
  });

  it('preserves optional table end tags and a head closed implicitly by body', async () => {
    const html =
      '<html><head><title>Excluded title</title><body><p>Visible prose.</p><table><tr><td>one<td>two<tr><td>three<td>four</table></body></html>';
    const entry = await fetchHtmlEntry(http, html);
    expect(entry.text).toContain('Visible prose.');
    expect(entry.text).toContain('one\ttwo\nthree\tfour');
    expect(entry.text).not.toContain('Excluded title');
  });

  it('closes head implicitly when literary body content starts without a body tag', async () => {
    const html =
      '<head><title>Hidden title</title><style>hidden style</style><p>Visible book prose.</p>';
    const entry = await fetchHtmlEntry(http, html);
    expect(entry.text).toContain('Visible book prose.');
    expect(entry.text).not.toMatch(/Hidden title|hidden style/);
  });

  it('decodes each character reference exactly once, so an escaped reference stays text', async () => {
    const text = await readHtmlBook();

    // `&amp;lt;b&amp;gt;` is prose *about* markup — the reference the first
    // decode uncovers must not be decoded a second time into a real tag.
    expect(text).toContain('Tom & Jerry wrote &lt;b&gt; on the slate.');
    expect(text).not.toContain('<b>');
  });

  it('keeps decoding every reference form it handled before', async () => {
    const text = await readHtmlBook();

    expect(text).toContain('Markup: <em>, quote: "yes", apostrophe: \'tis, numeric: A.');
    expect(text).toContain('Unknown:\u00a0entity.');
  });

  it('treats a reference naming an Object prototype member as unknown', async () => {
    const text = await readHtmlBook();

    // `&constructor;` is a name, not a lookup into the prototype chain — a
    // plain-object table would resolve it and stringify a native function
    // into the reader's book text.
    expect(text).toContain('Prototype:&constructor;entity.');
    expect(text).not.toContain('native code');
  });
});

// ── chunkText without find: every byte of an ordinary read is pinned ─────────

describe('GutenbergTextService.chunkText — ordinary reads', () => {
  const TEXT = `${'a'.repeat(10)}\n\n${'b'.repeat(10)}\n\n${'c'.repeat(10)}`;
  const cached = cachedOf(TEXT);

  it.each([
    ['ends on a paragraph break', 0, 12, 'aaaaaaaaaa\n\n'],
    ['ends just past a paragraph break', 0, 13, 'aaaaaaaaaa\n\n'],
    ['ends inside a paragraph break', 0, 11, 'aaaaaaaaaa\n'],
    ['starts on a paragraph break', 10, 5, '\n\nbbb'],
    ['starts one character before a paragraph break', 9, 5, 'a\n\n'],
    ['holds two paragraph breaks', 0, 30, `aaaaaaaaaa\n\nbbbbbbbbbb\n\n`],
    ['reaches the end of the text', 20, 100, 'bb\n\ncccccccccc'],
  ])('%s', (_name, offset, limit, expected) => {
    const chunk = makeService().chunkText(cached, offset, limit);
    expect(chunk).toEqual({
      text: expected,
      offset,
      length: expected.length,
      totalChars: 34,
      remainingChars: 34 - offset - expected.length,
      hasMore: offset + expected.length < 34,
      title: 'T',
      sourceFormat: 'text/plain; charset=utf-8',
    });
  });

  it('ignores a paragraph break more than 500 characters behind the limit', () => {
    const text = `${'a'.repeat(100)}\n\n${'b'.repeat(600)}`;
    const chunk = makeService().chunkText({ ...cached, text }, 0, 650);
    expect(chunk.length).toBe(650);
  });
});

// ── Whole characters at chunk edges (#78) ────────────────────────────────────

describe('GutenbergTextService.chunkText — supplementary characters', () => {
  /** `𝄐` (U+1D110) is two UTF-16 code units, at 1 and 2. */
  const FERMATA = ' 𝄐, held';
  const read = (text: string, offset: number, limit: number, matchLength?: number) => {
    const chunk = makeService().chunkText(cachedOf(text), offset, limit, matchLength);
    expect(chunk.length).toBe(chunk.text.length);
    expect(chunk.remainingChars).toBe(text.length - chunk.offset - chunk.length);
    return [chunk.offset, chunk.text];
  };

  it.each([
    ['moves an end inside a character back one unit', 0, 2, [0, ' ']],
    ['reads the whole character next', 1, 2, [1, '𝄐']],
    ['moves the end forward when backing up would empty the chunk', 1, 1, [1, '𝄐']],
    ['starts an offset inside a character at that character', 2, 2, [1, '𝄐']],
    ['counts limit from the character it moved back to', 2, 3, [1, '𝄐,']],
    ['returns the whole character for an offset inside it at limit 1', 2, 1, [1, '𝄐']],
    ['keeps an end just past a character', 0, 3, [0, ' 𝄐']],
    ['keeps an offset just past a character', 3, 2, [3, ', ']],
  ])('%s', (_name, offset, limit, expected) => {
    expect(read(FERMATA, offset, limit)).toEqual(expected);
  });

  it('keeps a character that ends the text whole from either of its units', () => {
    expect(read('end 𝄐', 4, 1)).toEqual([4, '𝄐']);
    expect(read('end 𝄐', 5, 20_000)).toEqual([4, '𝄐']);
  });

  it('ends a match cut short by limit on a whole character', () => {
    expect(read('𝒜𝒷𝒸 and on', 0, 3, 6)).toEqual([0, '𝒜']);
    expect(read('𝒜𝒷𝒸 and on', 0, 1, 6)).toEqual([0, '𝒜']);
  });

  it('rebuilds the text from offset + length at every limit, with no empty or split chunk', () => {
    const text = `𝄐𝄐a𝄐\n\n𝄐b\n\n𝒜𝒷${'𝄐'.repeat(9)}\n\nend𝄐`;
    for (let limit = 1; limit <= text.length + 1; limit++) {
      let offset = 0;
      let rebuilt = '';
      while (offset < text.length) {
        const chunk = makeService().chunkText(cachedOf(text), offset, limit);
        expect(chunk.offset).toBe(offset);
        expect(chunk.length).toBeGreaterThan(0);
        expect(chunk.length).toBeLessThanOrEqual(Math.max(2, limit));
        expect(chunk.text.isWellFormed()).toBe(true);
        rebuilt += chunk.text;
        offset = chunk.offset + chunk.length;
      }
      expect(rebuilt).toBe(text);
    }
  });
});

// ── Plain-text and in-line whitespace the HTML rule must leave alone (#32) ───

describe('GutenbergTextService — whitespace that stays', () => {
  let http: FetchMockHarness;

  /** The stored text the real pipeline produces for an HTML-only book. */
  const storedHtml = async (html: string) => (await fetchHtmlEntry(http, html)).text;

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('keeps a space-only line in a plain-text edition', async () => {
    const file = [
      '*** START OF THE PROJECT GUTENBERG EBOOK PLAIN ***',
      'A stanza.',
      '   ',
      'Another stanza.',
      '*** END OF THE PROJECT GUTENBERG EBOOK PLAIN ***',
    ].join('\n');
    http.route({ match: RESOLVED_URL, respond: () => new Response(file) });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const entry = await makeService().fetchAndCacheText(book, BOOK_ID, ctx);
    expect(entry.text).toBe('A stanza.\n   \nAnother stanza.');
  });

  it('keeps U+00A0 inside a line', async () => {
    expect((await storedHtml('<p>a&nbsp;b</p>')).trim()).toBe('a\xa0b');
  });

  it('keeps indentation at the start of a line, in pre verse and in &nbsp; runs', async () => {
    const text = await storedHtml(
      '<pre>   Verse one\n      verse two</pre><p>&nbsp;&nbsp;Indented prose.</p>',
    );
    expect(text).toContain('   Verse one\n      verse two');
    expect(text).toContain('\xa0\xa0Indented prose.');
  });

  it('keeps a compact table exact', async () => {
    const text = await storedHtml(
      '<table><tr><th>Year</th><th>Value</th></tr><tr><td>1900</td><td>42</td></tr></table>',
    );
    expect(text).toBe('\nYear\tValue\n1900\t42\n');
  });

  it('keeps an empty cell tab in a row that holds data', async () => {
    const text = await storedHtml(
      '<table><tr><td>a</td><td></td><td>c</td></tr><tr><td></td><td>e</td></tr></table>',
    );
    expect(text).toBe('\na\t\tc\n\te\n');
  });

  it('keeps text between tags outside a cell', async () => {
    const text = await storedHtml('<table>before<tr>inside<td>a</td>middle<td>b</td></tr></table>');
    expect(text).toBe('\nbefore\ninsideamiddle\tb\n');
  });
});

// ── Locating a passage (#35) ─────────────────────────────────────────────────

describe('GutenbergTextService.findPassage', () => {
  const locate = (text: string, find: string, from = 0) =>
    makeService().findPassage(cachedOf(text), find, from);

  it.each([
    ['folds case', 'Well, Prince, so', 'WELL, PRINCE', { offset: 0, length: 12, laterMatches: 0 }],
    ['matches a line break with a space', 'of the\nBuonapartes', 'the Buonapartes', 3],
    ['matches a run with one space', 'a \n\t b', 'a b', { offset: 0, length: 6, laterMatches: 0 }],
    [
      'matches one space with a run',
      'x a b',
      'a \n\t b',
      { offset: 2, length: 3, laterMatches: 0 },
    ],
    ['matches U+00A0 with a space', 'a\xa0b', 'a b', 0],
    ['matches a straight apostrophe with a curly one', 'I’m afraid', "I'm afraid", 0],
    ['matches a curly apostrophe with a straight one', "I'm afraid", 'I’m afraid', 0],
    ['matches the opening curly quote', '‘tis', "'tis", 0],
    ['matches a straight double quote with curly ones', '“yes”', '"yes"', 0],
    ['matches curly double quotes with a straight one', '"yes"', '“yes”', 0],
    ['keeps stored offsets past İ, whose fold changes length', 'İİİ match', 'MATCH', 4],
    ['compares İ as itself', 'İx', 'İX', 0],
    ['folds final sigma', 'λόγος', 'ΛΌΓΟΣ', 0],
    ['folds sigma to final sigma', 'ΛΌΓΟΣ', 'λόγος', 0],
  ] as const)('%s', (_name, text, find, expected) => {
    const match = locate(text, find);
    if (typeof expected === 'number') expect(match?.offset).toBe(expected);
    else expect(match).toEqual(expected);
  });

  it.each([
    ['accents count in the text', 'café', 'cafe'],
    ['accents count in find', 'cafe', 'café'],
    ['ß does not match ss', 'straße', 'strasse'],
    ['ss does not match ß', 'strasse', 'straße'],
    ['the two-unit fold of İ does not match it', 'İx', `${'İ'.toLowerCase()}x`],
    ['a dot is literal', 'abc', 'a.c'],
    ['a star is literal', 'aaa', 'a*'],
    ['an unbalanced bracket is literal', 'abc', '['],
    ['an en dash does not match a hyphen', 'a-b', 'a–b'],
    ['a run does not match no whitespace', 'ab', 'a b'],
    ['the match does not run off the text', 'a  ', 'a b'],
  ])('%s', (_name, text, find) => {
    expect(locate(text, find)).toBeUndefined();
  });

  it('counts later occurrences without overlap', () => {
    expect(locate('aaaaa', 'aa')).toEqual({ offset: 0, length: 2, laterMatches: 1 });
    expect(locate('aaaaa', 'aa', 2)).toEqual({ offset: 2, length: 2, laterMatches: 0 });
  });

  it('starts at from', () => {
    expect(locate('a b a', 'a', 1)).toEqual({ offset: 4, length: 1, laterMatches: 0 });
  });

  it('never starts a match before from, even inside a surrogate pair', () => {
    expect(locate('😀😀', '😀', 1)).toEqual({ offset: 2, length: 2, laterMatches: 0 });
  });

  it('reports a match that ends the text', () => {
    expect(locate('one two', 'two')).toEqual({ offset: 4, length: 3, laterMatches: 0 });
  });

  it('falls back within a failed partial match', () => {
    expect(locate('aabaabaaab', 'aabaaab')?.offset).toBe(3);
    expect(locate('a a a b', 'a a b')).toEqual({ offset: 2, length: 5, laterMatches: 0 });
    expect(locate('a  a\n\na\tb', 'a a b')).toEqual({ offset: 3, length: 6, laterMatches: 0 });
  });

  it('takes a find of any length', () => {
    const passage = 'word '.repeat(200_000).trimEnd();
    expect(locate(`lead ${passage}.`, passage)).toEqual({
      offset: 5,
      length: passage.length,
      laterMatches: 0,
    });
  });

  it.each([
    [
      'periodic text and find',
      (n: number) => 'ab'.repeat(n * 2),
      (n: number) => `${'ab'.repeat(n)}c`,
      () => undefined,
    ],
    [
      'one long line ending in a break',
      (n: number) => `${'§1 x'.repeat(n)}\ny`,
      () => 'x y',
      (n: number) => ({ offset: n * 4 - 1, length: 3, laterMatches: 0 }),
    ],
    [
      'breaks throughout',
      (n: number) => `${'  \r\n'.repeat(n)}z`,
      () => 'z',
      (n: number) => ({ offset: n * 4, length: 1, laterMatches: 0 }),
    ],
    [
      'a run of matches',
      (n: number) => 'e'.repeat(n * 4),
      () => 'e',
      (n: number) => ({ offset: 0, length: 1, laterMatches: n * 4 - 1 }),
    ],
  ])(
    'bounds scan CPU growth over a 64× span: %s',
    (_name, buildText, buildFind, expected) => {
      const measure = (size: number) => {
        const units = Math.ceil(size / 4);
        const cached = cachedOf(buildText(units));
        const find = buildFind(units);
        const service = makeService();
        const start = process.threadCpuUsage();
        let match: unknown;
        for (let i = 0; i < 32; i++) match = service.findPassage(cached, find, 0);
        const elapsed = process.threadCpuUsage(start);
        expect(match).toEqual(expected(units));
        return elapsed.user + elapsed.system;
      };
      measure(5000);
      const baseline = measure(5000);
      expect(baseline).toBeGreaterThan(0);
      for (let size = 10000; size <= 320000; size *= 2) {
        const cpu = measure(size);
        expect(cpu).toBeLessThan(2_000_000);
        expect(cpu / baseline).toBeLessThan(256);
      }
    },
    15000,
  );
});

// ── Whole-word matching (#82) ────────────────────────────────────────────────

describe('GutenbergTextService.findPassage — whole words', () => {
  const locate = (text: string, find: string, from = 0, allMatches = false) =>
    makeService().findPassage(cachedOf(text), find, from, { allMatches, wholeWords: true });

  it.each([
    ['inside italic underscores', '_mist_', 'mist', 1],
    ['before a hyphen', 'mist-laden', 'mist', 0],
    ['before an apostrophe', 'mist’s', 'mist', 0],
    ['before and after an em dash', 'fog—mist—rain', 'mist', 4],
    ['at both ends of the text', 'mist', 'mist', 0],
    ['across a line break, in another case', 'the Thick\nMIST fell', 'thick mist', 4],
    ['a phrase ending in punctuation before a letter', 'mist,and', 'mist,', 0],
    ['a phrase opening with punctuation after a letter', 'x(mist) ', '(mist)', 1],
    ['before a supplementary symbol', 'mist😀', 'mist', 0],
    ['after a supplementary symbol', '😀mist', 'mist', 2],
    ['past a rejected overlapping candidate', 'xmist mist mist', 'mist mist', 6],
    ['past a rejected candidate and a partial one', 'aabs aa aab', 'aab', 8],
  ])('matches %s', (_name, text, find, offset) => {
    expect(locate(text, find)?.offset).toBe(offset);
  });

  it.each([
    ['before a letter', 'mists', 'mist'],
    ['after a letter', 'amist', 'mist'],
    ['before a digit', 'mist2', 'mist'],
    ['before a non-ASCII digit', 'mist٣', 'mist'],
    ['before a combining mark', 'mist́', 'mist'],
    ['after a letter outside ASCII', 'émist', 'mist'],
    ['before a supplementary letter', 'mist𝒜', 'mist'],
    ['after a supplementary letter', '𝒜mist', 'mist'],
    ['with a supplementary letter at its own edge', 'x𝒜y', '𝒜'],
    ['at only one good edge of a phrase', 'the mistaken', 'the mist'],
  ])('rejects a match %s', (_name, text, find) => {
    expect(locate(text, find)).toBeUndefined();
  });

  it('reads the character before from, so a mid-word start is no boundary', () => {
    expect(locate('xmist mist', 'mist', 1)?.offset).toBe(6);
    expect(locate('𝒜mist mist', 'mist', 2)?.offset).toBe(7);
    expect(locate(' mist', 'mist', 1)?.offset).toBe(1);
  });

  it('counts and lists only whole words, and says the rule applied', () => {
    const text = 'mist mistaken _mist_ amist mist.';
    expect(locate(text, 'mist', 0, true)).toEqual({
      offset: 0,
      length: 4,
      laterMatches: 2,
      offsets: [0, 15, 27],
      contexts: [text, text, text],
      offsetsTruncated: false,
      wholeWords: true,
    });
    expect(locate(text, 'mist')).toEqual({
      offset: 0,
      length: 4,
      laterMatches: 2,
      wholeWords: true,
    });
  });

  it('extracts stored line contexts cut to at most 80 UTF-16 units per side without splitting surrogate pairs (#98)', () => {
    const service = makeService();
    const book84 = ' Letter 4\n Chapter 1\n Chapter 10\n\nChapter 1\n\nBody text.';
    const res = service.findPassage(cachedOf(book84), 'chapter 1', 0, { allMatches: true });
    expect(res?.offsets).toEqual([11, 22, 34]);
    expect(res?.contexts).toEqual([' Chapter 1', ' Chapter 10', 'Chapter 1']);

    // Long single-line HTML paragraph: cut to at most 80 units on each side, never splitting surrogate pairs.
    const leftPad = `${'a'.repeat(79)}😀`; // 81 units; matchStart - 80 falls inside 😀!
    const rightPad = `${'b'.repeat(79)}😀z`; // 82 units; matchEnd + 80 falls inside 😀!
    const longLine = `X${leftPad}NEEDLE${rightPad}Y`;
    const longRes = service.findPassage(cachedOf(longLine), 'needle', 0, { allMatches: true });
    expect(longRes?.contexts).toHaveLength(1);
    const ctx = longRes?.contexts?.[0] ?? '';
    expect(ctx).toBe(`${'a'.repeat(78)}😀NEEDLE${'b'.repeat(79)}`);
    expect(ctx.length).toBeLessThanOrEqual(80 + 6 + 80);

    // Multi-line match returns from start of opening line to end of closing line.
    const multi = 'Header\nLine one Chapter\n1 end\nFooter';
    const multiRes = service.findPassage(cachedOf(multi), 'chapter 1', 0, { allMatches: true });
    expect(multiRes?.contexts).toEqual(['Line one Chapter\n1 end']);

    // Absent when allMatches is false/omitted.
    expect(service.findPassage(cachedOf(book84), 'chapter 1', 0)?.contexts).toBeUndefined();
  });

  it('bounds all_matches context extraction on a single long line without newlines over a 64× span (#98)', () => {
    const service = makeService();
    const measure = (size: number) => {
      const filler = 'x'.repeat(Math.floor(size / 120));
      const text = `${filler}needle`.repeat(120);
      const start = process.threadCpuUsage();
      service.findPassage(cachedOf(text), 'needle', 0, { allMatches: true });
      const elapsed = process.threadCpuUsage(start);
      return elapsed.user + elapsed.system;
    };
    measure(5000);
    for (let size = 10000; size <= 320000; size *= 2) {
      const baseline = measure(5000);
      const cpu = measure(size);
      expect(cpu).toBeLessThan(2_000_000);
      expect(cpu / Math.max(baseline, 1)).toBeLessThan(256);
    }
  }, 0);

  it('pages to the same offsets as one uninterrupted scan', () => {
    const unit = 'mists mist, mist2 mist\nmist ';
    const text = unit.repeat(90);
    const expected = Array.from({ length: 90 }, (_, index) =>
      [6, 18, 23].map((at) => index * unit.length + at),
    ).flat();
    const listed: number[] = [];
    const counts: number[] = [];
    for (let from: number | undefined = 0; from !== undefined; ) {
      const page = locate(text, 'mist', from, true);
      counts.push(page?.laterMatches ?? -1);
      listed.push(...(page?.offsets ?? []));
      from = page?.nextOffset;
    }
    expect(listed).toEqual(expected);
    expect(counts).toEqual([269, 169, 69]);
  });

  it('matches substrings, with no wholeWords field, when the rule is off', () => {
    const cached = cachedOf('mistaken mist');
    const substring = { offset: 0, length: 4, laterMatches: 1 };
    expect(makeService().findPassage(cached, 'mist', 0)).toEqual(substring);
    expect(makeService().findPassage(cached, 'mist', 0, { wholeWords: false })).toEqual(substring);
  });

  /** Every shape rejects each candidate it reaches, so the scan never resets. */
  it.each([
    ['a word run no candidate leaves', (n: number) => 'e'.repeat(n * 4), () => 'e'],
    [
      'periodic candidates as long as the find',
      (n: number) => 'ab'.repeat(n * 2),
      (n: number) => 'ab'.repeat(n),
    ],
    ['one long line ending in a break', (n: number) => `${'a1 x'.repeat(n)}1\ny`, () => '1 x'],
    ['breaks throughout', (n: number) => `${'  \r\n'.repeat(n)}zz`, () => 'z'],
    ['supplementary letters', (n: number) => '𝒜'.repeat(n * 2), () => '𝒜'],
  ])(
    'bounds scan CPU growth over a 64× span: %s',
    (_name, buildText, buildFind) => {
      const measure = (size: number) => {
        const units = Math.ceil(size / 4);
        const cached = cachedOf(buildText(units));
        const find = buildFind(units);
        const service = makeService();
        const start = process.threadCpuUsage();
        let match: unknown;
        for (let i = 0; i < 32; i++)
          match = service.findPassage(cached, find, 0, { wholeWords: true });
        const elapsed = process.threadCpuUsage(start);
        expect(match).toBeUndefined();
        return elapsed.user + elapsed.system;
      };
      measure(5000);
      const baseline = measure(5000);
      expect(baseline).toBeGreaterThan(0);
      for (let size = 10000; size <= 320000; size *= 2) {
        const cpu = measure(size);
        expect(cpu).toBeLessThan(2_000_000);
        expect(cpu / baseline).toBeLessThan(256);
      }
    },
    0,
  );
});

describe('GutenbergTextService.chunkText — a matched passage', () => {
  const TAIL = 'y'.repeat(600);

  it('never trims inside the match', () => {
    const text = `one\n\ntwo ${TAIL}`;
    const chunk = makeService().chunkText(cachedOf(text), 0, 200, 8);
    expect(chunk.text).toBe(text.slice(0, 200));
  });

  it('trims at a paragraph break past the match', () => {
    const text = `one\n\ntwo\n\n${TAIL}`;
    const chunk = makeService().chunkText(cachedOf(text), 0, 200, 8);
    expect(chunk.text).toBe('one\n\ntwo\n\n');
  });

  it('returns limit characters when limit is below the match length', () => {
    const chunk = makeService().chunkText(cachedOf(`one\n\ntwo ${TAIL}`), 0, 4, 8);
    expect(chunk.text).toBe('one\n');
    expect(chunk.length).toBe(4);
  });

  it('caps a match longer than the limit at the limit, with a break anywhere in it', () => {
    const text = `${'a'.repeat(100)}\n\n${'b'.repeat(100)}`;
    expect(makeService().chunkText(cachedOf(`${text}\n\n${TAIL}`), 0, 150, 202).length).toBe(150);
  });
});

// ── Source whitespace between table tags (#39) ───────────────────────────────

describe('GutenbergTextService — table source whitespace', () => {
  let http: FetchMockHarness;

  const storedHtml = async (html: string) => (await fetchHtmlEntry(http, html)).text;

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it.each([
    ['newlines', '<table>\n<tr>\n<td>Birth and Parentage</td>\n<td>1</td>\n</tr>\n</table>'],
    [
      'deep indentation',
      '<table>\n\t<tr>\n\t\t<td>Birth and Parentage</td>\n\t\t<td>1</td>\n\t</tr>\n</table>',
    ],
    [
      'carriage returns',
      '<table>\r\n<tr>\r\n<td>Birth and Parentage</td>\r\n<td>1</td>\r\n</tr>\r\n</table>',
    ],
    ['no-break spaces', '<table><tr><td>Birth and Parentage</td>&nbsp;<td>1</td></tr></table>'],
    [
      'section tags',
      '<table>\n<colgroup>\n<col>\n</colgroup>\n<tbody>\n<tr>\n<td>Birth and Parentage</td>\n<td>1</td>\n</tr>\n</tbody>\n</table>',
    ],
  ])('reads a row on one line whatever the source: %s', async (_name, html) => {
    expect(await storedHtml(html)).toBe('\nBirth and Parentage\t1\n');
  });

  it('reads every row of an indented table on its own line', async () => {
    const html =
      '<table>\n  <tr>\n    <th>Year</th>\n    <th>Value</th>\n  </tr>\n  <tr>\n    <td>1900</td>\n    <td>42</td>\n  </tr>\n</table>\n<p>After.</p>';
    expect(await storedHtml(html)).toBe('\nYear\tValue\n1900\t42\n\nAfter.\n\n');
  });

  it('keeps an empty cell tab in an indented row', async () => {
    const html = '<table>\n<tr>\n<td>a</td>\n<td></td>\n<td>c</td>\n</tr>\n</table>';
    expect(await storedHtml(html)).toBe('\na\t\tc\n');
  });

  it('keeps a cell its own whitespace and &nbsp;', async () => {
    const html = '<table>\n<tr>\n<td> <b>a</b> <i>b</i> </td>\n<td>c&nbsp;d</td>\n</tr>\n</table>';
    expect(await storedHtml(html)).toBe('\n a b \tc\xa0d\n');
  });

  it('keeps a hard-wrapped cell wrapped', async () => {
    const html = '<table>\n<tr>\n<td>Birth and\nParentage</td>\n<td>1</td>\n</tr>\n</table>';
    expect(await storedHtml(html)).toBe('\nBirth and\nParentage\t1\n');
  });

  it.each([
    [
      'paragraphs',
      '<table>\n<tr>\n<td>\n<p>one</p>\n<p>two</p>\n</td>\n<td>x</td>\n</tr>\n</table>',
      '\n\none\n\ntwo\n\n\tx\n',
    ],
    ['a line break', '<table>\n<tr>\n<td>a<br>b</td>\n<td>c</td>\n</tr>\n</table>', '\na\nb\tc\n'],
  ])('breaks a row at block markup inside a cell: %s', async (_name, html, text) => {
    expect(await storedHtml(html)).toBe(text);
  });

  it('keeps whitespace in a cell left open by an omitted end tag', async () => {
    const html = '<table>\n<tr>\n<td><b>a</b> <b>b</b>\n<td>c\n<tr>\n<td>d\n</table>';
    expect(await storedHtml(html)).toBe('\na b\n\tc\nd\n');
  });

  it('keeps a caption its own whitespace', async () => {
    const html =
      '<table>\n<caption><b>Table</b> <i>One</i></caption>\n<tr>\n<td>a</td>\n</tr>\n</table>';
    expect(await storedHtml(html)).toBe('\nTable One\na\n');
  });

  it('keeps text between tags outside a cell when it is not whitespace', async () => {
    const html = '<table>\n<tr>\n<td>a</td>\nstray\n<td>b</td>\n</tr>\n</table>';
    expect(await storedHtml(html)).toBe('\na\nstray\n\tb\n');
  });

  it('treats whitespace after a table as ordinary text', async () => {
    expect(await storedHtml('<table><tr><td>a</td></tr></table> <b>x</b>')).toBe('\na\n x');
  });

  it('keeps the rows and cells of nested tables, two levels down', async () => {
    const html = [
      '<table>',
      '<tr>',
      '<td>outer one',
      '<table>',
      '<tr>',
      '<td>inner a</td>',
      '<td>inner b</td>',
      '</tr>',
      '<tr>',
      '<td>inner c</td>',
      '<td>',
      '<table>',
      '<tr>',
      '<td>deep x</td>',
      '<td>deep y</td>',
      '</tr>',
      '</table>',
      '</td>',
      '</tr>',
      '</table>',
      '</td>',
      '<td>outer two</td>',
      '</tr>',
      '</table>',
    ].join('\n');
    expect(await storedHtml(html)).toBe(
      '\nouter one\ninner a\tinner b\ninner c\t\ndeep x\tdeep y\n\n\touter two\n',
    );
  });

  it('returns to the outer cell when a nested table closes', async () => {
    const html =
      '<table>\n<tr>\n<td><table>\n<tr>\n<td>x</td>\n</tr>\n</table><b>a</b> <b>b</b></td>\n</tr>\n</table>';
    expect(await storedHtml(html)).toBe('\nx\na b\n');
  });

  it.each([
    ['no rows', '<table></table>'],
    ['an empty row', '<table><tr></tr></table>'],
  ])("keeps the outer row's tab past a nested table with %s", async (_name, nested) => {
    const html = `<table><tr><td>a</td><td>${nested}</td><td>c</td></tr></table>`;
    expect(await storedHtml(html)).toBe('\na\t\n\tc\n');
  });

  it('ignores table structure inside a template', async () => {
    const html =
      '<table>\n<tr>\n<td>a</td><template><table><tr><td>hidden</td></tr></table></template>\n<td>b</td>\n</tr>\n</table>';
    expect(await storedHtml(html)).toBe('\na\tb\n');
  });

  it('leaves plain-text editions alone', async () => {
    const file = [
      '*** START OF THE PROJECT GUTENBERG EBOOK PLAIN ***',
      '<table>',
      '<tr>',
      '  <td>literal markup</td>',
      '</tr>',
      '</table>',
      '*** END OF THE PROJECT GUTENBERG EBOOK PLAIN ***',
    ].join('\n');
    http.route({ match: RESOLVED_URL, respond: () => new Response(file) });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    expect((await makeService().fetchAndCacheText(book, BOOK_ID, ctx)).text).toBe(
      '<table>\n<tr>\n  <td>literal markup</td>\n</tr>\n</table>',
    );
  });

  it.each([
    [
      'one long line ending in a break',
      (n: number) => `<table>${'§1 x'.repeat(n)}\ny</table>`,
      (n: number) => n * 4 + 4,
    ],
    [
      'breaks throughout',
      (n: number) => `<table>${'  \r\n'.repeat(n)}<tr><td>y</td></tr></table>`,
      () => 3,
    ],
    [
      'whitespace between many cells',
      (n: number) => `<table><tr>${'<td>y</td>\n'.repeat(n / 2)}</tr></table>`,
      (n: number) => n + 1,
    ],
  ])(
    'bounds CPU growth dropping table whitespace over a 64× span: %s',
    (_name, build, expectedLength) => {
      const service = makeService() as unknown as {
        processRaw(raw: string, format: string): { text: string };
      };
      const measure = (size: number) => {
        const units = Math.ceil(size / 4);
        const raw = build(units);
        const start = process.threadCpuUsage();
        let text = '';
        for (let i = 0; i < 32; i++) text = service.processRaw(raw, 'text/html').text;
        const elapsed = process.threadCpuUsage(start);
        expect(text).toHaveLength(expectedLength(units));
        return elapsed.user + elapsed.system;
      };
      measure(5000);
      const baseline = measure(5000);
      expect(baseline).toBeGreaterThan(0);
      for (let size = 10000; size <= 320000; size *= 2) {
        const cpu = measure(size);
        expect(cpu).toBeLessThan(2_000_000);
        expect(cpu / baseline).toBeLessThan(256);
      }
    },
    15000,
  );
});

// ── Whitespace-only lines on the HTML path (#32) ─────────────────────────────

describe('GutenbergTextService — whitespace-only lines on the HTML path', () => {
  let http: FetchMockHarness;

  const SPACED_BOOK = [
    '<html><body>',
    '<p>*** START OF THE PROJECT GUTENBERG EBOOK SPACED ***</p>',
    '<p>Copyright line</p>',
    '<p>&nbsp;</p>',
    '<p>&nbsp;</p>',
    '  <div>',
    '    <p>First paragraph.</p>',
    '  </div>',
    '<p>Second paragraph.</p>',
    '<p>*** END OF THE PROJECT GUTENBERG EBOOK SPACED ***</p>',
    '</body></html>',
  ].join('\n');
  const SPACED_TEXT = 'Copyright line\n\nFirst paragraph.\n\nSecond paragraph.';

  const storedHtml = (html: string) => fetchHtmlEntry(http, html);

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('empties indentation and &nbsp; spacer lines before the blank-line collapse', async () => {
    expect((await storedHtml(SPACED_BOOK)).text).toBe(SPACED_TEXT);
  });

  it('pins totalChars and chunk boundaries on the shortened text', async () => {
    const cached = await storedHtml(SPACED_BOOK);
    const service = makeService();
    const first = service.chunkText(cached, 0, 40);
    expect(first).toMatchObject({
      text: 'Copyright line\n\nFirst paragraph.\n\n',
      length: 34,
      totalChars: 51,
      remainingChars: 17,
      hasMore: true,
    });
    expect(service.chunkText(cached, first.length, 40)).toMatchObject({
      text: 'Second paragraph.',
      offset: 34,
      remainingChars: 0,
      hasMore: false,
    });
  });

  it('reads a row of empty cells as a blank line', async () => {
    const html =
      '<table><tr><td>a</td></tr><tr><td></td><td></td></tr><tr><td>&nbsp;</td><td>&nbsp;</td></tr><tr><td>b</td></tr></table>';
    expect((await storedHtml(html)).text).toBe('\na\n\nb\n');
  });

  it.each([
    ['U+00A0', 'a0'],
    ['a tab', '9'],
    ['U+3000', '3000'],
    ['U+FEFF', 'feff'],
    ['U+2028', '2028'],
    ['a carriage return', 'd'],
  ])('treats a line of only %s as blank', async (_name, hex) => {
    const { text } = await storedHtml(`<pre>one\n&#x${hex};&#x${hex};\ntwo</pre>`);
    expect(text.trim()).toBe('one\n\ntwo');
  });

  it('does not blank a line holding U+200B, which is not whitespace', async () => {
    const { text } = await storedHtml('<pre>one\n&#x200B;\ntwo</pre>');
    expect(text.trim()).toBe(`one\n${String.fromCodePoint(0x200b)}\ntwo`);
  });

  it('delimits lines on line feeds alone, so U+2028 leaves a line its trailing spaces', async () => {
    const { text } = await storedHtml('<pre>one&#x2028;  \ntwo</pre>');
    expect(text.trim()).toBe(`one${String.fromCodePoint(0x2028)}  \ntwo`);
  });

  /** Serve an HTML-only book through the real catalog and text services. */
  function serveHtmlBook(html: string): void {
    const config = {
      gutendexBaseUrl: 'https://catalog.test/books/',
      gutenbergTextBaseUrl: MIRROR_HOST,
      mirrorPath: ':memory:',
    };
    const storage = createInMemoryStorage();
    initGutendexService({} as AppConfig, storage, config);
    initGutenbergTextService(appConfig, storage, config);
    http.route({ match: RESOLVED_RDF_URL, respond: () => new Response(bookRdf(htmlOnlyBook)) });
    http.route({ match: RESOLVED_HTML_URL, respond: () => new Response(html) });
  }

  it('reports match offsets in the coordinates of the shortened text', async () => {
    serveHtmlBook(SPACED_BOOK);
    const result = await runToolContract(gutenbergGetText, {
      id: BOOK_ID,
      find: 'PARAGRAPH.\nsecond',
    });
    expect(result.structuredContent).toMatchObject({
      match: { offset: 22, length: 18, laterMatches: 0 },
      offset: 22,
      totalChars: 51,
      remainingChars: 0,
      text: 'paragraph.\n\nSecond paragraph.',
    });
  });

  it('turns an offset past the shortened text into offset_out_of_range', async () => {
    serveHtmlBook(`<p>Short.</p>${'<p>&nbsp;</p>'.repeat(100)}<p>Tail.</p>`);
    const inside = await runToolContract(gutenbergGetText, { id: BOOK_ID, offset: 10 });
    expect(inside.structuredContent).toMatchObject({ totalChars: 17 });
    const past = await runToolContract(gutenbergGetText, { id: BOOK_ID, offset: 200 });
    expect(past.structuredContent).toMatchObject({
      error: { data: { reason: 'offset_out_of_range' } },
    });
  });

  it.each([
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(n)}\ny`, 4, 2],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(n), 0, 2],
  ])(
    'bounds CPU growth blanking lines over a 64× span: %s',
    (_name, build, perUnit, tail) => {
      const service = makeService() as unknown as {
        processRaw(raw: string, format: string): { text: string };
      };
      const measure = (size: number) => {
        const raw = build(Math.ceil(size / 4));
        const start = process.threadCpuUsage();
        let text = '';
        for (let i = 0; i < 32; i++) text = service.processRaw(raw, 'text/html').text;
        const elapsed = process.threadCpuUsage(start);
        expect(text).toHaveLength(Math.ceil(size / 4) * perUnit + tail);
        return elapsed.user + elapsed.system;
      };
      measure(5000);
      const baseline = measure(5000);
      expect(baseline).toBeGreaterThan(0);
      for (let size = 10000; size <= 320000; size *= 2) {
        const cpu = measure(size);
        expect(cpu).toBeLessThan(2_000_000);
        expect(cpu / baseline).toBeLessThan(256);
      }
    },
    15000,
  );
});

// ── Line breaks on the HTML path (#60) ───────────────────────────────────────

describe('GutenbergTextService — line breaks on the HTML path', () => {
  let http: FetchMockHarness;

  const storedHtml = async (html: string) => (await fetchHtmlEntry(http, html)).text;

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('reads verse lines one newline apart, with a blank line between stanzas', async () => {
    const html = [
      '<html><body>',
      '<p>*** START OF THE PROJECT GUTENBERG EBOOK POEMS ***</p>',
      '<div class="poem"><div class="stanza">',
      '<span class="i0"><i>Though fancy and the might of rhyme,</i></span><br>',
      '<span class="i1"><i>That turneth like the tide,</i></span><br>',
      '<span class="i0"><i>Have borne me many a musing time,</i></span><br>',
      '<span class="i1"><i>Beloved, from thy side,</i></span><br>',
      '</div><div class="stanza">',
      '<span class="i0"><i>Ah yet, I pray thee, deem not, Sweet,</i></span><br>',
      '</div></div>',
      '<p>*** END OF THE PROJECT GUTENBERG EBOOK POEMS ***</p>',
      '</body></html>',
    ].join('\n');
    expect(await storedHtml(html)).toBe(
      [
        'Though fancy and the might of rhyme,',
        'That turneth like the tide,',
        'Have borne me many a musing time,',
        'Beloved, from thy side,',
        '',
        'Ah yet, I pray thee, deem not, Sweet,',
      ].join('\n'),
    );
  });

  it('keeps ordinary div paragraphs outside stanzas and nested inline verse text', async () => {
    const html =
      '<div class="unstanza"><div class="verse">One <i>line</i>.</div><div class="verse">Another paragraph.</div></div>';
    expect(await storedHtml(html)).toBe('\n\nOne line.\n\nAnother paragraph.\n\n');
  });

  it('reads verse divs with single line breaks across indented and adjacent tags', async () => {
    const html = [
      '<p>*** START OF THE PROJECT GUTENBERG EBOOK POEMS ***</p>',
      '<div class="poetry-container"><div class="poetry"><div class="accent stanza">',
      '    <div class="indent0\tverse"><i>Heroic saint! Bright sufferer! Thou dost lend</i></div>',
      '    <div class="verse indent2"> To science a new glory. Midst the press </div><div class="verse indent2">Of boasters, all thy meek-eyed fame confess,</div>',
      '    <div class="verse indent0">And worldlings thine unworldliness commend.</div>',
      '</div><div class="stanza">',
      '    <div class="verse indent0">Shine on, pure spirit! Though we see thee not,</div>',
      '</div></div></div><p>Following prose.</p>',
      '<div class="verse">An ordinary div.</div>',
      '<p>*** END OF THE PROJECT GUTENBERG EBOOK POEMS ***</p>',
    ].join('\r\n');
    expect(await storedHtml(html)).toBe(
      [
        'Heroic saint! Bright sufferer! Thou dost lend',
        ' To science a new glory. Midst the press ',
        'Of boasters, all thy meek-eyed fame confess,',
        'And worldlings thine unworldliness commend.',
        '',
        'Shine on, pure spirit! Though we see thee not,',
        '',
        'Following prose.',
        '',
        'An ordinary div.',
      ].join('\n'),
    );
  });

  it.each([
    [
      'a line break and its source newline as one newline',
      '<p>line one<br>\nline two<br>\n<br>\nline four</p>',
      '\n\nline one\nline two\n\nline four\n\n',
    ],
    [
      'the ASCII whitespace after a line break, across inline tags, as nothing',
      '<p>a<br> \t\r\n\f<i> </i>&#x2003;b</p>',
      '\n\na\n b\n\n',
    ],
    [
      'only the whitespace before the next visible text',
      '<p>a<br>\n  b  \n  c</p>',
      '\n\na\nb  \n  c\n\n',
    ],
    [
      '&nbsp; indentation after a line break',
      '<p>a<br>\n&nbsp;&nbsp;b</p>',
      '\n\na\n\xa0\xa0b\n\n',
    ],
    ['a stray </br> and a self-closing <br/>', '<p>a</br>\nb<br/>\nc</p>', '\n\na\nb\nc\n\n'],
    [
      'whitespace before inline markup later in a broken line',
      '<p>a<br>b <i>c</i> d</p>',
      '\n\na\nb c d\n\n',
    ],
    ['the source newline after a line break inside pre', '<pre>a<br>\nb</pre>', '\n\na\n\nb\n\n'],
    ['a line break after pre closes', '<pre> x </pre><p>a<br>\n  b</p>', '\n\n x \n\na\nb\n\n'],
    [
      'a hard-wrapped paragraph without line breaks',
      '<p>one\n  two\nthree</p>',
      '\n\none\n  two\nthree\n\n',
    ],
  ])('reads %s', async (_name, html, text) => {
    expect(await storedHtml(html)).toBe(text);
  });

  /**
   * Thread CPU per `processRaw` call over sizes doubling from 5k characters to
   * `maxSize`. Each size is timed three times, each beside a fresh baseline:
   * the least time stays under an absolute bound, the least growth under 256.
   */
  function boundsGrowth(
    build: (units: number) => string,
    unitLength: number,
    expectedLength: (units: number) => number,
    maxSize: number,
  ): void {
    const service = makeService() as unknown as {
      processRaw(raw: string, format: string): { text: string };
    };
    const perCall = (units: number, calls: number) => {
      const raw = build(units);
      let text = '';
      const start = process.threadCpuUsage();
      for (let i = 0; i < calls; i++) text = service.processRaw(raw, 'text/html').text;
      const elapsed = process.threadCpuUsage(start);
      expect(text).toHaveLength(expectedLength(units));
      return (elapsed.user + elapsed.system) / calls;
    };
    const BASE = 5000;
    const baseUnits = Math.ceil(BASE / unitLength);
    perCall(baseUnits, 32);
    for (let size = 2 * BASE; size <= maxSize; size *= 2) {
      const units = Math.ceil(size / unitLength);
      const calls = Math.max(1, Math.round((32 * BASE) / size));
      let least = Number.POSITIVE_INFINITY;
      let leastGrowth = Number.POSITIVE_INFINITY;
      for (let trial = 0; trial < 3; trial++) {
        const baseline = perCall(baseUnits, 32);
        const cpu = perCall(units, calls);
        least = Math.min(least, cpu);
        leastGrowth = Math.min(leastGrowth, cpu / Math.max(baseline, 1));
      }
      expect(least).toBeLessThan(250_000);
      expect(leastGrowth).toBeLessThan(256);
    }
  }

  it.each([
    ['dense line breaks', '<br>', () => 2],
    ['a line break before each indented line', 'x<br>\n  ', (units: number) => 2 * units],
    ['breaks throughout', '<br>  \r\n', () => 2],
  ])(
    'bounds CPU growth reading %s over a 64× span',
    (_name, unit, expectedLength) => {
      boundsGrowth((units) => unit.repeat(units), unit.length, expectedLength, 320_000);
    },
    30000,
  );

  it('bounds CPU growth reading one long line ending in a line break over a 64× span', () => {
    boundsGrowth(
      (units) => `<p>${'§1 x'.repeat(units)}<br>\ny`,
      4,
      (units) => 4 * units + 4,
      320_000,
    );
  }, 30000);

  /** One whitespace node past 80k characters crosses Bun's regex slow mode: span 16×. */
  it('bounds CPU growth reading one whitespace run after a line break over a 16× span', () => {
    boundsGrowth(
      (units) => `<br>${' \t\r\n\f'.repeat(units)}x`,
      5,
      () => 2,
      80_000,
    );
  }, 30000);
});

// ── Equations on the HTML path (#74) ─────────────────────────────────────────

describe('GutenbergTextService — equations on the HTML path', () => {
  let http: FetchMockHarness;

  const storedHtml = async (html: string) => (await fetchHtmlEntry(http, html)).text.trim();

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('reads inline variables and a display equation where book 79044 prints them', async () => {
    const html = [
      '<p>simplest analogy of all is that derived from the method of description,',
      String.raw`<img alt="r" data-tex="\({r}\)" src="images/8.svg" style="width: 1.02ex;" id="img_images_8.svg"> and <img alt="r prime" data-tex="\({r'}\)" src="images/9.svg" id="img_images_9.svg"> being the radients to any point of the curve from the`,
      'two foci.',
      String.raw`<span class="align-center"><img alt="m r plus n r Superscript prime Baseline equals constant comma" data-tex="\[ m r+n r^{\prime}=\text {constant}, \]" src="images/10.svg" id="img_images_10.svg"></span>`,
      'which, in fact, at once expresses it.</p>',
    ].join('\n');
    expect(await storedHtml(html)).toBe(
      [
        'simplest analogy of all is that derived from the method of description,',
        String.raw`\({r}\) and \({r'}\) being the radients to any point of the curve from the`,
        'two foci.',
        String.raw`\[ m r+n r^{\prime}=\text {constant}, \]`,
        'which, in fact, at once expresses it.',
      ].join('\n'),
    );
  });

  it('reads an equation with an empty alt, its own spaces kept, as book 41654 prints one', async () => {
    const html = [
      '<p>the series of',
      'whole numbers,',
      String.raw`<span class="align-center"><img alt="" data-tex=" 1,\ 2,\ 3,\ 4,\ \dots\ \text{etc.} " src="images/1.svg" id="img_images_1.svg"></span>`,
      '<span class="pagenum" id="Page_2">[Pg 2]</span>',
      'Probably only</p>',
    ].join('\n');
    expect(await storedHtml(html)).toBe(
      `the series of\nwhole numbers,\n${String.raw` 1,\ 2,\ 3,\ 4,\ \dots\ \text{etc.} `}\nProbably only`,
    );
  });

  it.each([
    [
      'keeps the space after one that follows a <br>',
      '<p>a<br>\n<img alt="" data-tex="x"> is b</p>',
      'a\nx is b',
    ],
    [
      'decodes its character references once',
      '<p><img data-tex="a &lt; b &amp;amp; c&#39;"></p>',
      "a < b &amp; c'",
    ],
    [
      'reads one inside a table cell',
      '<table><tr><td><img data-tex="x"></td><td>= 1</td></tr></table>',
      'x\t= 1',
    ],
    [
      'keeps the space between two that follow a verse line',
      '<div class="stanza"><div class="verse">a</div><img data-tex="x"> <img data-tex="y"><div class="verse">c</div></div>',
      'a\nx y\nc',
    ],
    ['reads a self-closing tag in capitals', '<p>a <IMG ALT="y" DATA-TEX="x"/> b</p>', 'a x b'],
  ])('%s', async (_name, html, expected) => {
    expect(await storedHtml(html)).toBe(expected);
  });

  it.each([
    ['a cover', '<img alt="Title page of the book" src="images/cover.jpg">'],
    ['a decorative image', '<img alt="decorative" src="images/i_001.jpg">'],
    [
      'a formula image with no TeX',
      '<img alt="12" class="frac middle" src="images/21076-t3x.png">',
    ],
    ['an empty data-tex', '<img alt="x" data-tex="">'],
    ['an equation inside a template', '<template><img alt="x" data-tex="x"></template>'],
  ])('emits nothing for %s', async (_name, image) => {
    expect(await storedHtml(`<p>before ${image}after</p>`)).toBe('before after');
  });

  it('finds a passage across an equation, in the coordinates of the stored text', async () => {
    const entry = await fetchHtmlEntry(http, '<p>If <img data-tex="\\(x\\)"> be small</p>');
    expect(makeService().findPassage(entry, 'if \\(x\\) be', 0)).toMatchObject({ length: 11 });
  });
});

// ── The date in the source header (#81) ──────────────────────────────────────

describe('GutenbergTextService — text update date', () => {
  let http: FetchMockHarness;

  /** A plain-text edition whose header prints `lines` under its release date. */
  const plainFile = (lines: string[], work = 'It is a truth universally acknowledged.') =>
    [
      'The Project Gutenberg eBook of Pride and Prejudice',
      '    ',
      'Title: Pride and Prejudice',
      '',
      'Release date: June 1, 1998 [eBook #1342]',
      ...lines,
      '',
      'Language: English',
      '',
      '*** START OF THE PROJECT GUTENBERG EBOOK PRIDE AND PREJUDICE ***',
      work,
      '*** END OF THE PROJECT GUTENBERG EBOOK PRIDE AND PREJUDICE ***',
    ].join('\r\n');
  const updated = (date: string) => `                Most recently updated: ${date}`;

  const fetchPlain = async (file: string) => {
    http.route({ match: RESOLVED_URL, respond: () => new Response(file) });
    return await makeService().fetchAndCacheText(
      book,
      BOOK_ID,
      createMockContext({ errors: gutenbergGetText.errors }),
    );
  };

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it.each([
    ['a one-digit day', ['September 1, 2026'], '2026-09-01'],
    ['a two-digit day', ['October 22, 2024'], '2024-10-22'],
    ['a leap day', ['February 29, 2024'], '2024-02-29'],
    ['the same date twice', ['March 14, 2018', 'March 14, 2018'], '2018-03-14'],
    ['no update line', [], null],
    ['two different dates', ['March 14, 2018', 'March 15, 2018'], null],
    ['a date beside one it cannot read', ['March 14, 2018', 'Spring 2019'], null],
    ['an impossible date', ['February 30, 2026'], null],
    ['an unknown month', ['Septembre 1, 2026'], null],
    ['words after the date', ['September 1, 2026 (second issue)'], null],
  ])('reads %s', async (_name, dates, expected) => {
    const entry = await fetchPlain(plainFile(dates.map(updated)));
    expect(entry.textUpdated).toBe(expected);
    expect(entry.text).toBe('It is a truth universally acknowledged.');
  });

  it('never takes a date from the work itself', async () => {
    const work = `Most recently updated: May 5, 1905`;
    expect((await fetchPlain(plainFile([], work))).textUpdated).toBeNull();
    http.reset();
    const entry = await fetchPlain(plainFile([updated('September 1, 2026')], work));
    expect(entry.textUpdated).toBe('2026-09-01');
    expect(entry.text).toBe(work);
  });

  it('leaves the date unknown when no START marker ends a header', async () => {
    const file = `${updated('September 1, 2026')}\n\nMarkerless prose.`;
    expect((await fetchPlain(file)).textUpdated).toBeNull();
  });

  it('reads the HTML edition’s own date, which can differ from the plain text’s', async () => {
    const entry = await fetchHtmlEntry(
      http,
      [
        '<html><head><title>Most recently updated: May 5, 1905</title></head><body><header>',
        '<p><strong>Release date</strong>: June 1, 1998 [eBook #1342]<br>',
        '                Most recently updated: September 29, 2026</p>',
        '<div id="pg-start-separator">',
        '<span>*** START OF THE PROJECT GUTENBERG EBOOK PRIDE AND PREJUDICE ***</span>',
        '</div></header><p>It is a truth.</p>',
        '<div>*** END OF THE PROJECT GUTENBERG EBOOK PRIDE AND PREJUDICE ***</div></body></html>',
      ].join('\n'),
    );
    expect(entry).toMatchObject({ text: 'It is a truth.', textUpdated: '2026-09-29' });
  });

  it('serves the date from the cache', async () => {
    http.route({
      match: RESOLVED_URL,
      respond: () => new Response(plainFile([updated('September 1, 2026')])),
    });
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const service = makeService();
    await service.fetchAndCacheText(book, BOOK_ID, ctx);
    const cached = await service.fetchAndCacheText(book, BOOK_ID, ctx);
    expect(cached.textUpdated).toBe('2026-09-01');
    expect(http.calls).toHaveLength(1);
  });
});

// ── Linear-time scaling helper for HTML & boilerplate scanners ───────────────

/**
 * Thread CPU per `processRaw` call over sizes doubling from 5k characters to
 * `maxSize`. Each size is timed three times, each beside a fresh baseline:
 * the least time stays under an absolute bound, the least growth under 256.
 */
function boundsProcessRawGrowth(
  build: (units: number) => string,
  unitLength: number,
  expectedLength: (units: number) => number,
  maxSize: number,
  format: 'text/html' | 'text/plain; charset=utf-8' = 'text/html',
): void {
  const service = makeService() as unknown as {
    processRaw(raw: string, format: string): { text: string };
  };
  const perCall = (units: number, calls: number) => {
    const raw = build(units);
    let text = '';
    const start = process.threadCpuUsage();
    for (let i = 0; i < calls; i++) text = service.processRaw(raw, format).text;
    const elapsed = process.threadCpuUsage(start);
    expect(text).toHaveLength(expectedLength(units));
    return (elapsed.user + elapsed.system) / calls;
  };
  const BASE = 5000;
  const baseUnits = Math.ceil(BASE / unitLength);
  perCall(baseUnits, 32);
  for (let size = 2 * BASE; size <= maxSize; size *= 2) {
    const units = Math.ceil(size / unitLength);
    const calls = Math.max(1, Math.round((32 * BASE) / size));
    let least = Number.POSITIVE_INFINITY;
    let leastGrowth = Number.POSITIVE_INFINITY;
    for (let trial = 0; trial < 3; trial++) {
      const baseline = perCall(baseUnits, 32);
      const cpu = perCall(units, calls);
      least = Math.min(least, cpu);
      leastGrowth = Math.min(leastGrowth, cpu / Math.max(baseline, 1));
    }
    expect(least).toBeLessThan(250_000);
    expect(leastGrowth).toBeLessThan(256);
  }
}

// ── Superscripts and subscripts on the HTML path (#87) ───────────────────────

describe('GutenbergTextService — superscripts and subscripts on the HTML path', () => {
  let http: FetchMockHarness;

  const storedHtml = async (html: string) => (await fetchHtmlEntry(http, html)).text.trim();

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('preserves exponents and indices as book 21076 prints them and finds across them', async () => {
    const html = [
      '<p>medians of a triangle intersect in O, ',
      '<span class="cmmi-8">AB</span><sup><span class="cmr-6">2</span></sup> ',
      '<span class="cmr-8">+ </span><span class="cmmi-8">BC</span><sup><span class="cmr-6">2</span></sup> ',
      '<span class="cmr-8">+ </span><span class="cmmi-8">CA</span><sup><span class="cmr-6">2</span></sup> ',
      '<span class="cmr-8">= 3(</span><span class="cmmi-8">OA</span><sup><span class="cmr-6">2</span></sup> ',
      '<span class="cmr-8">+ </span><span class="cmmi-8">OB</span><sup><span class="cmr-6">2</span></sup> ',
      '<span class="cmr-8">+ </span><span class="cmmi-8">OC</span><sup><span class="cmr-6">2</span></sup>',
      '<span class="cmr-8">).</span></p>',
    ].join('');
    const entry = await fetchHtmlEntry(http, html);
    expect(entry.text.trim()).toBe(
      'medians of a triangle intersect in O, AB^2 + BC^2 + CA^2 = 3(OA^2 + OB^2 + OC^2).',
    );
    expect(makeService().findPassage(entry, 'AB^2 + BC^2 + CA^2', 0)).toMatchObject({
      length: 18,
    });
  });

  it.each([
    ['a subscript with a single digit', '<p>H<sub>2</sub>O</p>', 'H_{2}O'],
    ['a subscript with multiple characters', '<p>A<sub>n+1</sub></p>', 'A_{n+1}'],
    [
      'a parenthesized superscript wrapped in a span',
      '<p><span class="cmmi-8">a</span><sup><span class="cmr-6">(13)</span></sup></p>',
      'a^{(13)}',
    ],
    [
      'a raised Cyrillic letter inside inline markup in a table cell',
      '<table><tr><td>бг҃обл<sup><i>д</i></sup>гтный</td><td>gloss</td></tr></table>',
      'бг҃обл^{д}гтный\tgloss',
    ],
    ['a single non-digit ASCII superscript', '<p>x<sup>n</sup></p>', 'x^{n}'],
    ['a non-digit ordinal exponent', '<p>n<sup>th</sup> part</p>', 'n^{th} part'],
    ['a degree-like symbol superscript', '<p>90<sup>∘</sup></p>', '90^{∘}'],
    [
      'a multi-digit superscript and subscript fraction',
      '<p>14<sup>10</sup>⁄<sub>13</sub></p>',
      '14^{10}⁄_{13}',
    ],
    ['a single-digit fraction compound', '<p>77<sup>1</sup>⁄<sub>2</sub></p>', '77^1⁄_{2}'],
    [
      'trailing whitespace hoisted out of sup (21076)',
      '<p>BF<sup><span class="cmr-7">2</span> </sup>+ CF</p>',
      'BF^2 + CF',
    ],
    [
      'leading space hoisted out of sup (49965)',
      '<p><i>present moment</i><sup> 3</sup>.</p>',
      'present moment ^3.',
    ],
    [
      'leading space hoisted out of non-digit sup (49965)',
      '<p><u>self</u><sup> B</sup> to</p>',
      'self ^{B} to',
    ],
    [
      'leading newline and spaces hoisted out of sup (49965)',
      '<p><i>gloomy</i><sup>\r\n  2</sup>.</p>',
      'gloomy\n  ^2.',
    ],
    ['leading and trailing whitespace hoisted out of sub', '<p>H<sub> 2 </sub>O</p>', 'H _{2} O'],
    [
      'a footnote link wrapping sup (13888)',
      '<p>text<a href="#fn1"><sup>1</sup></a></p>',
      'text^1',
    ],
    ['a footnote link inside sup', '<p>text<sup><a href="#fn2">2</a></sup></p>', 'text^2'],
    [
      'a blank sub beside a non-blank sup (49965)',
      '<p><u>self</u><sub> </sub><sup>F</sup></p>',
      'self ^{F}',
    ],
    ['nested sup inside sup', '<p>2<sup>x<sup>2</sup></sup></p>', '2^{x^2}'],
    ['nested sub inside sup', '<p>x<sup>a<sub>1</sub></sup></p>', 'x^{a_{1}}'],
    ['nested sub inside sub', '<p>a<sub>b<sub>c</sub></sub></p>', 'a_{b_{c}}'],
    [
      'a skipped page marker inside sup',
      '<p>x<sup>1<span class="pagenum">[Pg 2]</span>2</sup></p>',
      'x^{12}',
    ],
    [
      'a space separating a digit from th prevents ordinal suppression',
      '<p>4 <sup>th</sup></p>',
      '4 ^{th}',
    ],
  ])('formats %s', async (_name, html, expected) => {
    expect(await storedHtml(html)).toBe(expected);
  });

  it.each([
    [
      'bracketed asterisk (15791)',
      '<p>word<a class="pginternal"><sup>[*]</sup></a></p>',
      'word[*]',
    ],
    ['bracketed footnote number', '<p>word<sup><a href="#fn1">[1]</a></sup></p>', 'word[1]'],
    ['bracketed subscript', '<p>x<sub>[a]</sub></p>', 'x[a]'],
    ['blank sup with space', '<p>a<sup> </sup>b</p>', 'a b'],
    ['empty sup and sub', '<p>a<sup></sup>b<sub></sub>c</p>', 'abc'],
    ['lowercase ordinal after digit (49965)', '<p>4<sup>th</sup> line</p>', '4th line'],
    [
      'uppercase ordinal after digit',
      '<p>1<sup>ST</sup>, 2<sup>nd</sup>, 3<sup>Rd</sup></p>',
      '1ST, 2nd, 3Rd',
    ],
    [
      'ordinal after digit in preceding span',
      '<p><span>21</span><sup>st</sup> century</p>',
      '21st century',
    ],
    [
      'data-tex equation inside sup stays verbatim',
      '<p><sup><img data-tex="x^2"></sup></p>',
      'x^2',
    ],
    ['self-closing sup and sub never swallow text', '<p>a<sup/>b<sub/>c</p>', 'abc'],
    ['unclosed sup flushes at block boundary', '<p>a<sup>2</p><p>next</p>', 'a2\n\nnext'],
    ['unclosed sub flushes at EOF', '<p>a<sub>1', 'a1'],
    [
      'mismatched nested sub inside closed sup flushes inner raw',
      '<p>x<sup>a<sub>b</sup>c</p>',
      'x^{ab}c',
    ],
    [
      'sup and sub inside template emit nothing',
      '<p>a<template><sup>2</sup><sub>1</sub></template>b</p>',
      'ab',
    ],
    ['sup and sub inside style emit nothing', '<p>a<style><sup>2</sup></style>b</p>', 'ab'],
    [
      'sup and sub inside skipped page marker emit nothing',
      '<p>a<span class="pagenum"><sup>1</sup><sub>2</sub></span>b</p>',
      'ab',
    ],
  ])('keeps %s without corrupting output', async (_name, html, expected) => {
    expect(await storedHtml(html)).toBe(expected);
  });

  it('leaves literal <sup> and <sub> untouched in plain-text editions', async () => {
    const plain = [
      '*** START OF THE PROJECT GUTENBERG EBOOK PLAIN ***',
      'Literal <sup>2</sup> and H<sub>2</sub>O stay verbatim.',
      '*** END OF THE PROJECT GUTENBERG EBOOK PLAIN ***',
    ].join('\n');
    http.route({ match: RESOLVED_URL, respond: () => new Response(plain) });
    const entry = await makeService().fetchAndCacheText(
      book,
      BOOK_ID,
      createMockContext({ errors: gutenbergGetText.errors }),
    );
    expect(entry.text).toBe('Literal <sup>2</sup> and H<sub>2</sub>O stay verbatim.');
  });

  it.each([
    ['dense sup/sub elements', 'x<sup>2</sup>y<sub>1</sub>', (units: number) => 8 * units],
    ['unclosed sup tags', 'a<sup>b', (units: number) => 2 * units],
  ])(
    'bounds CPU growth reading %s over a 64× span',
    (_name, unit, expectedLength) => {
      boundsProcessRawGrowth((units) => unit.repeat(units), unit.length, expectedLength, 320_000);
    },
    0,
  );

  it('bounds CPU growth trimming a long whitespace run inside sup over a 64× span', () => {
    boundsProcessRawGrowth(
      (units) => `x<sup>${'  \r\n'.repeat(units)}2</sup>`,
      4,
      () => 7,
      320_000,
    );
  }, 0);
});

// ── Print page numbers on the HTML path (#88) ────────────────────────────────

describe('GutenbergTextService — print page numbers on the HTML path', () => {
  let http: FetchMockHarness;

  const storedHtml = async (html: string) => (await fetchHtmlEntry(http, html)).text.trim();

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('drops standalone page-number lines as book 41654 prints them so find matches across pages', async () => {
    const html = [
      '<p>It would be quite impossible',
      '<span class="pagenum" id="Page_105">[Pg 105]</span>',
      'to justify this thesis within the limits of the present</p>',
    ].join('\r\n');
    const entry = await fetchHtmlEntry(http, html);
    expect(entry.text.trim()).toBe(
      'It would be quite impossible\nto justify this thesis within the limits of the present',
    );
    expect(
      makeService().findPassage(entry, 'be quite impossible to justify this', 0),
    ).toMatchObject({
      offset: expect.any(Number),
      length: 35,
    });
  });

  it.each([
    [
      'pageno inline attached-right (51850)',
      '<p class="c000"><span class="pageno" id="Page_vi">vi</span>Special attention</p>',
      'Special attention',
    ],
    [
      'pagenumc standalone (29077)',
      '<p>before\n<span class="pagenumc">[Pg 12]</span>\nafter</p>',
      'before\nafter',
    ],
    [
      'nopagenum with nested spans (29360)',
      '<p>before\n<span class="nopagenum"><a id="Page_1"><span class="noshow">[Pg </span>1<span class="noshow">]</span></a></span>\nafter</p>',
      'before\nafter',
    ],
    [
      'pagenum with nested spans (29360)',
      '<p>before\n<span class="pagenum"><a id="Page_x"><span class="noshow">[Pg </span>x<span class="noshow">]</span></a></span>\nafter</p>',
      'before\nafter',
    ],
    [
      'three-level same-tag nesting',
      '<p>a<span class="pagenum"><span><span>deep</span>mid</span>outer</span>b</p>',
      'ab',
    ],
    [
      'multi-class token list on p and div',
      '<p>one</p><div class="meta pagenum right">[Pg 3]</div><p class="pageno">[4]</p><p>two</p>',
      'one\n\ntwo',
    ],
    [
      'inline attached-left (79044)',
      '<p>so that I<span class="pagenum" id="Page_121">[Pg 121]</span> can do</p>',
      'so that I can do',
    ],
    [
      'mid-word empty a.pagenum (13888)',
      '<p>char<a class="pagenum" title="Page vi" id="Page_vi"></a>acter</p>',
      'character',
    ],
    [
      'line-start attached-right (79044)',
      '<p>my name is not yet\r\n<span class="pagenum" id="Page_256">[Pg 256]</span>put out of question</p>',
      'my name is not yet\nput out of question',
    ],
    [
      'inline before br (12664)',
      '<p><span class="i0">I feel the sun upon my hands;</span><span class="pagenum"><a id="Page_9">[9]</a></span><br>\r\nNext line</p>',
      'I feel the sun upon my hands;\nNext line',
    ],
    [
      'inline space on both sides (29077)',
      '<p>precisely <span class="pagenum">\r\n<a id="Page_23">23</a></span> as if</p>',
      'precisely  as if',
    ],
    [
      'standalone marker with leading and trailing spaces/tabs',
      '<p>one\n  \t<span class="pagenum">[Pg 5]</span> \t \ntwo</p>',
      'one\ntwo',
    ],
    [
      'two consecutive standalone markers',
      '<p>one\n<span class="pagenum">[Pg 1]</span>\n<span class="pagenum">[Pg 2]</span>\ntwo</p>',
      'one\ntwo',
    ],
    [
      'two markers on one standalone line',
      '<p>one\n<span class="pagenum">[Pg 1]</span> <span class="pagenum">[Pg 2]</span>\ntwo</p>',
      'one\ntwo',
    ],
    [
      'marker after br preserves afterBreak (79044)',
      '<h2>CHAPTER V.<br>\r\n<span class="pagenum" id="Page_105">[Pg 105]</span>\r\n<span class="allsmcap">OPENING MANHOOD</span></h2>',
      'CHAPTER V.\nOPENING MANHOOD',
    ],
    [
      'span.pagenum between verse lines keeps single newline',
      '<div class="stanza"><div class="verse">Line 1</div>\n<span class="pagenum">[Pg 4]</span>\n<div class="verse">Line 2</div></div>',
      'Line 1\nLine 2',
    ],
    [
      'div.pagenum between verse lines keeps stanza balance',
      '<div class="stanza"><div class="verse">Line 1</div>\n<div class="pagenum">[Pg 4]</div>\n<div class="verse">Line 2</div></div>',
      'Line 1\nLine 2',
    ],
    [
      'self-closing a.pagenum and span.pagenum never swallow text',
      '<p>a<a class="pagenum" id="Page_10"/>b<span class="pagenum"/>c</p>',
      'abc',
    ],
    [
      'self-closing standalone marker drops its own line',
      '<p>one\n<a class="pagenum" id="Page_10"/>\ntwo</p>',
      'one\ntwo',
    ],
    [
      'void tags with pagenum class emit nothing and never swallow text',
      '<p>a<hr class="pagenum"><img class="pagenum" data-tex="x">b</p>',
      'ab',
    ],
    [
      'self-closing same tag inside pagenum does not unbalance depth',
      '<p>a<span class="pagenum"><span/>[Pg 1]</span>b</p>',
      'ab',
    ],
    [
      'block, equation, and table inside pagenum emit nothing',
      '<p>a<div class="pagenum"><img data-tex="x"><table><tr><td>9</td></tr></table></div>b</p>',
      'ab',
    ],
  ])('skips %s', async (_name, html, expected) => {
    expect(await storedHtml(html)).toBe(expected);
  });

  it.each([
    ['linenum', '<p><span class="linenum">5</span>In the beginning</p>', '5In the beginning'],
    [
      'pageref',
      '<p>see <span class="pageref"><span class="cmbx-10">42</span></span></p>',
      'see 42',
    ],
    ['pginternal', '<p><a class="pginternal" href="#ch1">Chapter 1</a></p>', 'Chapter 1'],
    ['titlepage', '<div class="titlepage">Title Page Text</div>', 'Title Page Text'],
  ])('keeps %s intact', async (_name, html, expected) => {
    expect(await storedHtml(html)).toBe(expected);
  });

  it('keeps literal [Pg N] intact in plain-text editions', async () => {
    const plain = [
      '*** START OF THE PROJECT GUTENBERG EBOOK PLAIN ***',
      'would be quite impossible\n[Pg 105]\nto justify this',
      '*** END OF THE PROJECT GUTENBERG EBOOK PLAIN ***',
    ].join('\n');
    http.route({ match: RESOLVED_URL, respond: () => new Response(plain) });
    const entry = await makeService().fetchAndCacheText(
      book,
      BOOK_ID,
      createMockContext({ errors: gutenbergGetText.errors }),
    );
    expect(entry.text).toBe('would be quite impossible\n[Pg 105]\nto justify this');
  });

  it('bounds CPU growth skipping deeply nested pagenum spans over a 64× span', () => {
    boundsProcessRawGrowth(
      (units) =>
        `<span class="pagenum">${'<span>'.repeat(units)}x${'</span>'.repeat(units)}</span>y`,
      13,
      () => 1,
      320_000,
    );
  }, 0);

  it('bounds CPU growth dropping standalone page markers over a 64× span', () => {
    boundsProcessRawGrowth(
      (units) => `a\n${'<span class="pagenum">[Pg 1]</span>\n'.repeat(units)}b`,
      36,
      () => 3,
      320_000,
    );
  }, 0);

  it('bounds CPU growth with horizontal spaces before repeated inline page markers over a 64× span', () => {
    boundsProcessRawGrowth(
      (units) =>
        `<p>${' '.repeat(units)}<span class="pagenum">[1]</span>${'§1 x'.repeat(units)}\ny</p>`,
      5,
      (units) => 5 * units + 6,
      320_000,
    );
  }, 0);
});

// ── Trailing "End of Project Gutenberg's" line (#89) ─────────────────────────

describe('GutenbergTextService — trailing End of Project Gutenberg line', () => {
  let http: FetchMockHarness;

  const wrappedPlain = (body: string) =>
    [
      '*** START OF THE PROJECT GUTENBERG EBOOK SAMPLE ***',
      body,
      '*** END OF THE PROJECT GUTENBERG EBOOK SAMPLE ***',
    ].join('\r\n');

  const fetchPlain = async (file: string) => {
    http.route({ match: RESOLVED_URL, respond: () => new Response(file) });
    return makeService().fetchAndCacheText(
      book,
      BOOK_ID,
      createMockContext({ errors: gutenbergGetText.errors }),
    );
  };

  beforeEach(() => {
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('strips the straight-apostrophe closing line as book 8893 prints it', async () => {
    const file = wrappedPlain(
      [
        'The quotation is from "Atrée et Thyeste."',
        '',
        '',
        "End of Project Gutenberg's Selections from Poe, by J. Montgomery Gambrill",
        '',
      ].join('\r\n'),
    );
    const entry = await fetchPlain(file);
    expect(entry.text).toBe('The quotation is from "Atrée et Thyeste."');
    expect(makeService().findPassage(entry, "End of Project Gutenberg's", 0)).toBeUndefined();
  });

  it('strips the curly-apostrophe closing line as book 1556 prints it', async () => {
    const file = wrappedPlain(
      [
        'A Daughter of Eve',
        '',
        'End of Project Gutenberg’s The Marriage Contract, by Honore de Balzac',
        '',
      ].join('\r\n'),
    );
    const entry = await fetchPlain(file);
    expect(entry.text).toBe('A Daughter of Eve');
  });

  it('strips the closing paragraph from HTML editions too (book 8893 HTML)', async () => {
    const html = [
      '<html><body>',
      '<div id="pg-start-separator"><span>*** START OF THE PROJECT GUTENBERG EBOOK SELECTIONS FROM POE ***</span></div>',
      '<p>The quotation is from "Atrée et Thyeste."</p>',
      '<p id="id01088">End of Project Gutenberg\'s Selections from Poe, by J. Montgomery Gambrill</p>',
      '<footer id="pg-footer"><div id="pg-end-separator"><span>*** END OF THE PROJECT GUTENBERG EBOOK SELECTIONS FROM POE ***</span></div></footer>',
      '</body></html>',
    ].join('\n');
    const entry = await fetchHtmlEntry(http, html);
    expect(entry.text).toBe('The quotation is from "Atrée et Thyeste."');
  });

  it.each([
    [
      'wrapped multi-line closing paragraph with leading spaces',
      "Final line.\n\n  End of Project Gutenberg's A Very Long Title,\n  by Some Author\n\n",
      'Final line.',
    ],
    [
      'plain-text space-only blank line separator and trailing space lines',
      "Final line.\n   \t \nEnd of Project Gutenberg's Title, by Author\n   \n\t\n",
      'Final line.',
    ],
  ])('strips %s', async (_name, body, expected) => {
    const entry = await fetchPlain(wrappedPlain(body));
    expect(entry.text).toBe(expected);
  });

  it.each([
    [
      'an earlier mid-body mention',
      wrappedPlain("Opening.\n\nEnd of Project Gutenberg's mention in body.\n\nReal ending."),
      "Opening.\n\nEnd of Project Gutenberg's mention in body.\n\nReal ending.",
    ],
    [
      'a markerless file ending with the line',
      "Story body.\n\nEnd of Project Gutenberg's Markerless Book, by Author",
      "Story body.\n\nEnd of Project Gutenberg's Markerless Book, by Author",
    ],
    [
      'a single-paragraph document with no preceding content',
      wrappedPlain("\n\nEnd of Project Gutenberg's Only Paragraph\n\n"),
      "End of Project Gutenberg's Only Paragraph",
    ],
    [
      'a line attached to the final paragraph without a blank line',
      wrappedPlain("Final sentence.\nEnd of Project Gutenberg's Title"),
      "Final sentence.\nEnd of Project Gutenberg's Title",
    ],
    [
      'ordinary closing lines such as THE END or colophons',
      wrappedPlain('Final sentence.\n\nTHE END'),
      'Final sentence.\n\nTHE END',
    ],
  ])('leaves %s untouched', async (_name, raw, expected) => {
    const entry = await fetchPlain(raw);
    expect(entry.text).toBe(expected);
  });

  it('bounds CPU growth scanning repeated End of Project Gutenberg lines over a 64× span', () => {
    const unit = "End of Project Gutenberg's Title\n\n";
    const head = '*** START OF THE PROJECT GUTENBERG EBOOK T ***\n';
    const tail = '*** END OF THE PROJECT GUTENBERG EBOOK T ***\n';
    boundsProcessRawGrowth(
      (units) => `${head}${unit.repeat(units)}${tail}`,
      unit.length,
      (units) => (units - 1) * unit.length - 2,
      320_000,
      'text/plain; charset=utf-8',
    );
  }, 0);

  it('bounds CPU growth scanning one giant final paragraph over a 64× span', () => {
    const head = '*** START OF THE PROJECT GUTENBERG EBOOK T ***\n';
    const tail = '\n*** END OF THE PROJECT GUTENBERG EBOOK T ***\n';
    boundsProcessRawGrowth(
      (units) => `${head}${'§1 x'.repeat(units)}\ny${tail}`,
      4,
      (units) => 4 * units + 2,
      320_000,
      'text/plain; charset=utf-8',
    );
  }, 0);

  it('carries sup/sub notation, page-number removal, and footer stripping through structuredContent and content[]', async () => {
    const config = {
      gutendexBaseUrl: 'https://catalog.test/books/',
      gutenbergTextBaseUrl: MIRROR_HOST,
      mirrorPath: ':memory:',
    };
    const storage = createInMemoryStorage();
    initGutendexService({} as AppConfig, storage, config);
    initGutenbergTextService(appConfig, storage, config);
    const html = [
      '<html><body>',
      '<div id="pg-start-separator"><span>*** START OF THE PROJECT GUTENBERG EBOOK SAMPLE ***</span></div>',
      '<p>By the 4<sup>th</sup> law, H<sub>2</sub>O and AB<sup>2</sup> make it',
      '<span class="pagenum" id="Page_12">[Pg 12]</span>',
      'quite impossible to miss.</p>',
      "<p>End of Project Gutenberg's Sample Book, by Author</p>",
      '<div id="pg-end-separator"><span>*** END OF THE PROJECT GUTENBERG EBOOK SAMPLE ***</span></div>',
      '</body></html>',
    ].join('\r\n');
    http.route({ match: RESOLVED_RDF_URL, respond: () => new Response(bookRdf(htmlOnlyBook)) });
    http.route({ match: RESOLVED_HTML_URL, respond: () => new Response(html) });

    const found = await runToolContract(gutenbergGetText, {
      id: BOOK_ID,
      find: 'make it quite impossible',
    });
    expect(found.isError).toBeUndefined();
    const expectedText = 'By the 4th law, H_{2}O and AB^2 make it\nquite impossible to miss.';
    expect(found.structuredContent).toMatchObject({
      text: 'make it\nquite impossible to miss.',
      totalChars: expectedText.length,
    });
    const contentText = found.content.map((block) => ('text' in block ? block.text : '')).join('');
    expect(contentText).toContain('make it\nquite impossible to miss.');
    expect(contentText).not.toContain('[Pg 12]');
    expect(contentText).not.toContain("End of Project Gutenberg's");

    const full = await runToolContract(gutenbergGetText, { id: BOOK_ID });
    expect(full.structuredContent).toMatchObject({ text: expectedText });
    expect(full.content.map((block) => ('text' in block ? block.text : '')).join('')).toContain(
      expectedText,
    );

    const missingFooter = await runToolContract(gutenbergGetText, {
      id: BOOK_ID,
      find: "End of Project Gutenberg's",
    });
    expect(missingFooter.isError).toBe(true);
    expect(missingFooter.structuredContent).toMatchObject({
      error: { data: { reason: 'passage_not_found' } },
    });
  });
});
