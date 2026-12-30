/**
 * @fileoverview Discovery contract across real SQLite, service routing and tool output.
 * @module tests/services/catalog-discovery.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gutenbergBrowsePopular } from '@/mcp-server/tools/definitions/gutenberg-browse-popular.tool.js';
import { gutenbergGetBook } from '@/mcp-server/tools/definitions/gutenberg-get-book.tool.js';
import { gutenbergSearchBooks } from '@/mcp-server/tools/definitions/gutenberg-search-books.tool.js';
import { LANGUAGE_CODE_MESSAGE } from '@/mcp-server/tools/discovery-criteria.js';
import {
  type CatalogMirrorService,
  initCatalogMirrorService,
} from '@/services/catalog-mirror/catalog-mirror-service.js';
import { rowFromBook } from '@/services/catalog-mirror/catalog-mirror-store.js';
import { getGutendexService, initGutendexService } from '@/services/gutendex/gutendex-service.js';
import type { Author, Book, SearchParams } from '@/services/gutendex/types.js';
import { contentText, readBack } from '../tools/markdown-read-back.js';

const config = {
  gutendexBaseUrl: 'https://catalog.test/books/',
  gutenbergTextBaseUrl: 'https://mirror.test',
  mirrorPath: ':memory:',
};
const fixture = (id: number, overrides: Partial<Book> = {}): Book => ({
  id,
  title: 'Éléphant % _ modern tale two',
  authors: [person('Ångström, Émile', null, 1900)],
  translators: [],
  editors: [],
  subjects: ['ÉTUDES -- Fiction'],
  bookshelves: ['Long shelf phrase'],
  languages: ['en'],
  copyright: false,
  media_type: 'Text',
  download_count: 10,
  summaries: [],
  summary: null,
  source_notes: null,
  alternative_titles: null,
  contributors: null,
  contents: null,
  edition: null,
  release_date: null,
  reading_ease: null,
  series: null,
  source_imprint: null,
  lcc: null,
  files: null,
  formats: { 'text/plain; charset=utf-8': 'https://mirror.test/book.txt' },
  has_plain_text: true,
  is_readable: true,
  ...overrides,
});
const person = (name: string, birth_year: number | null, death_year: number | null): Author => ({
  name,
  birth_year,
  death_year,
  aliases: null,
  webpage: null,
});
type ToolResult = Awaited<ReturnType<typeof runToolContract>>;
const bookIds = (result: ToolResult) =>
  (result.structuredContent as { books: { id: number }[] }).books.map((book) => book.id);
const noticeOf = (result: ToolResult) => (result.structuredContent as { notice?: string }).notice;
const seed = (books: Book[]) => mirror.mirror.store.applyBatch(books.map(rowFromBook), []);

/** Every way the mirror declines a discovery call, each of which reaches the same guards. */
const decliningMirrors = [
  ['cold', () => vi.spyOn(mirror, 'ready').mockResolvedValue(false)],
  ['unreadable', () => vi.spyOn(mirror, 'ready').mockRejectedValue(new Error('private path'))],
  [
    'failing on the call',
    () => vi.spyOn(mirror, 'searchBooks').mockRejectedValue(new Error('busy')),
  ],
] as const;
const answerLive = (results: unknown[]) =>
  http.route({
    match: /^https:\/\/catalog\.test\/books\//,
    respond: () => Response.json({ count: results.length, next: null, previous: null, results }),
  });
const liveRecord = {
  id: 1430,
  title: 'Beautiful Stories from Shakespeare',
  authors: [],
  translators: [],
  editors: [],
  subjects: [],
  bookshelves: [],
  languages: ['en'],
  copyright: false,
  media_type: 'Text',
  download_count: 1,
  summaries: [],
  formats: {},
};

let mirror: CatalogMirrorService;
let http: ReturnType<typeof createFetchMock>;

beforeEach(async () => {
  mirror = initCatalogMirrorService(config);
  initGutendexService({} as AppConfig, createInMemoryStorage(), config);
  await mirror.mirror.store.applyBatch(
    Array.from({ length: 70 }, (_, i) =>
      rowFromBook(
        fixture(i + 1, {
          copyright: i % 3 === 0 ? null : i % 3 === 1,
          languages: i % 2 ? ['en', 'fr'] : ['en'],
          ...(i === 69
            ? {
                title: 'Different record',
                authors: [],
                formats: {},
                subjects: [],
                bookshelves: [],
                download_count: 0,
              }
            : {}),
        }),
      ),
    ),
    [],
  );
  await mirror.mirror.store.writeState({
    status: 'complete',
    completedAt: new Date().toISOString(),
    total: 70,
  });
  http = createFetchMock();
  http.install();
});
afterEach(async () => {
  http.restore();
  vi.restoreAllMocks();
  await mirror.close();
});

describe('complete mirror discovery', () => {
  it('re-slices live native pages into contiguous caller pages and matches the mirror', async () => {
    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    const records = Array.from({ length: 70 }, (_, i) => ({ ...liveRecord, id: i + 1 }));
    http.route({
      match: /^https:\/\/catalog\.test\/books\//,
      respond: (request) => {
        const page = Number(new URL(request.url).searchParams.get('page') ?? 1);
        return Response.json({
          count: records.length,
          next: page < 3 ? 'https://catalog.test/books/?page=next' : null,
          previous: null,
          results: records.slice((page - 1) * 32, page * 32),
        });
      },
    });
    const result = await runToolContract(gutenbergSearchBooks, { page: 2, sort: 'ascending' });
    const expected = Array.from({ length: 20 }, (_, index) => index + 21);
    expect(bookIds(result)).toEqual(expected);
    expect(result.structuredContent).toMatchObject({
      totalCount: 70,
      hasMore: true,
      requestedLimit: 20,
      appliedLimit: 20,
    });
    expect(contentText(result)).toContain('Requested limit: 20 | Applied limit: 20');
    expect(http.calls.map(({ request }) => new URL(request.url).searchParams.get('page'))).toEqual([
      null,
      '2',
    ]);
    const local = await mirror.searchBooks({ page: 2, sort: 'ascending' });
    expect(local.books.map(({ id }) => id)).toEqual(expected);
    const final = await runToolContract(gutenbergSearchBooks, { page: 4, sort: 'ascending' });
    expect(bookIds(final)).toEqual(records.slice(60).map(({ id }) => id));
    expect(final.structuredContent).toMatchObject({ page: 4, hasMore: false, totalCount: 70 });
    const capped = await runToolContract(gutenbergSearchBooks, { limit: 100, sort: 'ascending' });
    expect(bookIds(capped)).toEqual(records.slice(0, 32).map(({ id }) => id));
    expect(capped.structuredContent).toMatchObject({ requestedLimit: 100, appliedLimit: 32 });
    expect(contentText(capped)).toContain('Requested limit: 100 | Applied limit: 32');
    const beyond = await runToolContract(gutenbergSearchBooks, { page: 5, sort: 'ascending' });
    expect(beyond.structuredContent).toMatchObject({
      error: { data: { reason: 'page_out_of_range' } },
    });
    expect(contentText(beyond)).toContain('Page 5 is beyond');
  });

  it('answers from one fresh pair when the two native pages of a window disagree', async () => {
    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    const pages: (string | null)[] = [];
    http.route({
      match: /^https:\/\/catalog\.test\/books\//,
      respond: (request) => {
        const page = new URL(request.url).searchParams.get('page');
        pages.push(page);
        /** The catalog gains a book at the top after the first request. */
        const records = [...(pages.length > 1 ? [900] : []), ...Array(64).keys()].map((id) => ({
          ...liveRecord,
          id: id + 1,
        }));
        const start = page === null ? 0 : 32;
        return Response.json({ count: records.length, results: records.slice(start, start + 32) });
      },
    });
    const result = await runToolContract(gutenbergSearchBooks, { page: 2, limit: 20 });
    expect(result.isError).toBeFalsy();
    expect(bookIds(result)).toEqual(Array.from({ length: 20 }, (_, index) => index + 20));
    expect(result.structuredContent).toMatchObject({ totalCount: 65, catalogSource: 'live' });
    expect(contentText(result)).toContain('**65 books found** (page 2, more available)');
    expect(pages).toEqual([null, '2', null, '2']);
  });

  it('reports a cancelled refetch as a cancellation on both surfaces', async () => {
    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    const controller = new AbortController();
    http.route({
      match: /^https:\/\/catalog\.test\/books\//,
      respond: (request) => {
        const second = new URL(request.url).searchParams.has('page');
        if (second && http.calls.length > 2) controller.abort('client gave up');
        return Response.json({
          count: second ? 65 : 64,
          results: Array.from({ length: 32 }, (_, i) => ({ ...liveRecord, id: i + 1 })),
        });
      },
    });
    const result = await runToolContract(
      gutenbergSearchBooks,
      { page: 2, limit: 20 },
      { context: { signal: controller.signal } },
    );
    expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
    expect(JSON.stringify(result)).not.toContain('catalog_unavailable');
  });

  it('reports a changed catalog when the second native page is still missing after a refetch', async () => {
    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    http.route({
      match: /^https:\/\/catalog\.test\/books\//,
      respond: (request) =>
        new URL(request.url).searchParams.has('page')
          ? Response.json({ detail: 'Invalid page.' }, { status: 404 })
          : Response.json({
              count: 64,
              next: 'https://catalog.test/books/?page=2',
              previous: null,
              results: Array.from({ length: 32 }, (_, i) => ({ ...liveRecord, id: i + 1 })),
            }),
    });
    const result = await runToolContract(gutenbergSearchBooks, { page: 2, limit: 20 });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'catalog_unavailable', retryable: true } },
    });
    expect(contentText(result)).toContain('catalog_unavailable');
    expect(http.calls).toHaveLength(4);
  });

  it('never returns a partial live window when the second request exhausts the shared budget', async () => {
    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    vi.useFakeTimers();
    try {
      http.route({
        match: /^https:\/\/catalog\.test\/books\//,
        respond: (request) =>
          new Promise<Response>((resolve, reject) => {
            if (new URL(request.url).searchParams.has('page')) {
              request.signal.addEventListener('abort', () => reject(request.signal.reason), {
                once: true,
              });
              return;
            }
            setTimeout(
              () =>
                resolve(
                  Response.json({
                    count: 64,
                    next: 'https://catalog.test/books/?page=2',
                    previous: null,
                    results: Array.from({ length: 32 }, (_, i) => ({ ...liveRecord, id: i + 1 })),
                  }),
                ),
              14_000,
            );
          }),
      });
      const pending = runToolContract(gutenbergSearchBooks, { page: 2, limit: 20 });
      await vi.advanceTimersByTimeAsync(15_000);
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'catalog_unavailable', retryable: true } },
      });
      expect(contentText(result)).toContain('catalog_unavailable');
      expect(http.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves no-I/O empty ID selections and rejects invalid limits at the tool boundary', async () => {
    const ready = vi.spyOn(mirror, 'ready');
    const result = await runToolContract(gutenbergSearchBooks, { ids: [], page: 5, limit: 2 });
    expect(result.structuredContent).toMatchObject({
      books: [],
      page: 5,
      totalCount: 0,
      hasMore: false,
      requestedLimit: 2,
      appliedLimit: 2,
    });
    expect(contentText(result)).toContain('Requested limit: 2 | Applied limit: 2');
    for (const limit of [0, -1, 1.5]) {
      const invalid = await runToolContract(gutenbergSearchBooks, { limit });
      expect(invalid.structuredContent).toMatchObject({ error: { code: -32602 } });
    }
    expect(ready).not.toHaveBeenCalled();
    expect(http.calls).toHaveLength(0);
  });

  it('discloses partial RDF matching on both tools without a false empty or ID verdict', async () => {
    (await mirror.mirror.raw()).exec('UPDATE books SET author_aliases = NULL WHERE id = 1');
    const empty = await runToolContract(gutenbergSearchBooks, { author: 'missing', ids: [1] });
    expect(empty.structuredContent).toMatchObject({ books: [], totalCount: 0 });
    expect(noticeOf(empty)).toContain('partial');
    expect(noticeOf(empty)).toContain('Omitted IDs may still match after refresh.');
    expect(noticeOf(empty)).not.toMatch(/No books matched|IDs that matched nothing/);
    expect(contentText(empty)).toContain(noticeOf(empty));

    await seed([fixture(80, { lcc: ['PS'] }), fixture(81, { lcc: ['PS'] })]);
    const browse = await runToolContract(gutenbergBrowsePopular, { lcc: ['PS'], limit: 1 });
    expect(bookIds(browse)).toEqual([80]);
    expect(noticeOf(browse)).toContain('partial');
    expect(contentText(browse)).toContain('Other known matches omitted from this page');
    expect(contentText(browse)).toContain(noticeOf(browse));
    expect(browse.structuredContent).toMatchObject({
      continuation: { arguments: { lcc: ['PS'], page: 2, limit: 1 } },
    });
    for (const filter of [
      { query: 'elephant' },
      { author: 'Émile' },
      { contents: 'missing' },
      { contributor: 'missing' },
      { lcc: ['PS'] },
    ]) {
      expect(noticeOf(await runToolContract(gutenbergSearchBooks, filter))).toContain('partial');
    }
    for (const filter of [
      {},
      { query: '  ' },
      { lcc: ['  '] },
      { media_type: ['Text'] },
      { ids: [], author: 'Émile' },
    ]) {
      expect(noticeOf(await runToolContract(gutenbergSearchBooks, filter)) ?? '').not.toContain(
        'partial',
      );
    }
    const past = await runToolContract(gutenbergSearchBooks, { lcc: ['PS'], page: 9 });
    expect(past.isError).toBeFalsy();
    expect(noticeOf(past)).toContain('partial');
  });

  it('uses only the durable archive checkpoint for mirror provenance', async () => {
    const service = getGutendexService();
    const ctx = createMockContext();
    const checkpoint = '2026-08-21T14:40:50.000Z';
    await expect(service.searchBooks({ ids: [1] }, ctx)).resolves.toMatchObject({
      source: 'mirror',
      catalogAsOf: null,
    });
    await mirror.mirror.store.writeState({
      status: 'complete',
      completedAt: '2026-08-22T00:00:00.000Z',
      checkpoint,
      total: 70,
    });
    await expect(service.searchBooks({ ids: [1] }, ctx)).resolves.toMatchObject({
      source: 'mirror',
      catalogAsOf: checkpoint,
    });
    const status = vi.spyOn(mirror, 'status').mockRejectedValue(new Error('status unavailable'));
    await expect(service.searchBooks({ ids: [1] }, ctx)).resolves.toMatchObject({
      books: [expect.objectContaining({ id: 1 })],
      source: 'mirror',
      catalogAsOf: null,
    });
    expect(status).toHaveBeenCalledOnce();
    expect(http.calls).toHaveLength(0);
  });

  it.each(['resolves', 'rejects'])(
    'preserves caller cancellation when the checkpoint read %s',
    async (outcome) => {
      const controller = new AbortController();
      const reason = new Error('Caller cancelled');
      const status = await mirror.status();
      vi.spyOn(mirror, 'status').mockImplementationOnce(async () => {
        controller.abort(reason);
        if (outcome === 'rejects') throw new Error('Mirror unavailable');
        return status;
      });
      const ctx = createMockContext({ signal: controller.signal });
      await expect(getGutendexService().searchBooks({ ids: [1] }, ctx)).rejects.toBe(reason);
      expect(http.calls).toHaveLength(0);
    },
  );

  it('keeps aliases on their named creator and alternatives in ordinary query only', async () => {
    await seed([
      fixture(76, {
        authors: [{ ...person('Twain, Mark', 1835, 1910), aliases: ['Clemens, Samuel'] }],
      }),
      fixture(77, { authors: [person('Samuel', null, null), person('Clemens', null, null)] }),
      fixture(78, {
        authors: [
          person('Mark', null, null),
          { ...person('Twain', null, null), aliases: ['Clemens, Samuel'] },
        ],
      }),
      fixture(11, {
        authors: [{ ...person('Carroll, Lewis', 1832, 1898), aliases: ['Dodgson, Charles'] }],
      }),
      fixture(28885, { authors: [person('Carroll, Lewis', 1832, 1898)] }),
      fixture(1184, {
        title: 'The Count of Monte Cristo',
        alternative_titles: ['Le comte de Monte-Cristo. English'],
      }),
    ]);
    const cases: [SearchParams, number[]][] = [
      [{ author: 'Samuel Clemens', ids: [76, 77] }, [76]],
      [{ author: 'Mark Samuel', ids: [76, 77, 78] }, [76]],
      [{ author: 'Dodgson', ids: [11, 28885] }, [11]],
      [{ author: 'Carroll', ids: [11, 28885] }, [11, 28885]],
      [{ query: 'Samuel Clemens', ids: [76] }, []],
      [{ query: 'comte monte cristo', ids: [1184] }, [1184]],
      [{ author: 'comte', ids: [1184] }, []],
    ];
    for (const [params, ids] of cases) {
      const result = await mirror.searchBooks(params);
      expect(result.books.map((book) => book.id)).toEqual(ids);
      expect(result.total).toBe(ids.length);
    }
  });

  it('filters catalog credits and contents literally across null and populated rows', async () => {
    const contents = 'A ré d-headed league\nSPECKLED  Band % _';
    await seed([
      fixture(1661, {
        contents,
        contributors: [
          { name: 'Rackham, Arthur', birth_year: 1867, death_year: 1939, role: 'Illustrator' },
        ],
      }),
      fixture(1662, { contents: 'Speckled Band xy', contributors: [] }),
    ]);
    const detail = await runToolContract(gutenbergGetBook, { id: 1661 });
    expect(detail.structuredContent).toMatchObject({ contents });
    expect(readBack(contentText(detail)).blocks).toContainEqual({
      kind: 'code',
      container: undefined,
      text: contents,
    });
    const cases: [SearchParams, number[]][] = [
      [{ contents: ' league  speckled\n band ', ids: [1661, 1662, 1] }, [1661]],
      [{ contents: 're d-headed league', ids: [1661, 1662, 1] }, [1661]],
      [{ contents: 'Band % _', ids: [1661, 1662, 1] }, [1661]],
      [{ contents: 'Band _', ids: [1661, 1662, 1] }, []],
      [{ contributor: 'Arthur RACKHAM', ids: [1661, 1662, 1] }, [1661]],
      [{ contributor: '%', ids: [1661, 1662, 1] }, []],
    ];
    for (const [params, ids] of cases) {
      expect((await mirror.searchBooks(params)).books.map((book) => book.id)).toEqual(ids);
    }
  });

  it('pages media-type and LCC matches using the same exact and prefix filters as totals', async () => {
    await seed(
      Array.from({ length: 35 }, (_, i) =>
        fixture(800 + i, { media_type: 'Sound', lcc: [i % 2 ? 'PS' : 'PR123'] }),
      ).concat([
        fixture(900, { media_type: 'Text', lcc: ['PS'] }),
        fixture(901, { media_type: 'Sound', lcc: [] }),
        fixture(902, { media_type: 'StillImage', lcc: ['PZ'] }),
      ]),
    );
    const service = getGutendexService();
    const ctx = createMockContext();
    const filters = { media_type: [' sound '], lcc: ['pr1', 'ps'] };
    const first = await service.searchBooks(filters, ctx);
    const second = await service.searchBooks({ ...filters, page: 2 }, ctx);
    expect(first).toMatchObject({ totalCount: 35, hasMore: true });
    expect(second).toMatchObject({ totalCount: 35, hasMore: false });
    expect(first.books.concat(second.books).map((book) => book.id)).toEqual(
      Array.from({ length: 35 }, (_, i) => 800 + i),
    );
    await expect(service.searchBooks({ ...filters, page: 3 }, ctx)).rejects.toMatchObject({
      data: { reason: 'page_out_of_range' },
    });
    const criteria: [SearchParams, number][] = [
      [{ media_type: ['Sound', 'StillImage'] }, 37],
      [{ media_type: ['Sou'] }, 0],
      [{ media_type: ['other'] }, 0],
      [{ lcc: ['P'] }, 37],
      [{ lcc: ['r1'] }, 0],
      [{ lcc: ['P%'] }, 0],
      [{ lcc: ['P_'] }, 0],
    ];
    for (const [params, total] of criteria) {
      expect((await mirror.searchBooks(params)).total).toBe(total);
    }
  });

  it.each(decliningMirrors)(
    'reports active local filters before live I/O on a %s mirror',
    async (_label, decline) => {
      decline();
      const ctx = createMockContext({ errors: gutenbergSearchBooks.errors });
      const service = getGutendexService();
      const active = {
        author: 'Twain',
        contributor: 'Rackham',
        contents: 'league',
        media_type: ['Sound'],
        lcc: ['PS'],
      };
      for (const filter of Object.keys(active) as (keyof typeof active)[]) {
        await expect(service.searchBooks({ [filter]: active[filter] }, ctx)).rejects.toMatchObject({
          data: { reason: 'filter_requires_mirror', filter },
        });
      }
      await expect(service.searchBooks({ ...active, ids: [] }, ctx)).resolves.toEqual({
        books: [],
        page: 1,
        hasMore: false,
        totalCount: 0,
        source: 'none',
      });
      expect(http.calls).toHaveLength(0);
      answerLive([liveRecord]);
      const blank = {
        author: '\u0301',
        contributor: ' ',
        contents: ' \n',
        media_type: [' '],
        lcc: [],
      };
      for (let call = 0; call < 2; call++) {
        await expect(service.searchBooks(blank, ctx)).resolves.toMatchObject({
          books: [expect.objectContaining({ lcc: null })],
          source: 'live',
          catalogAsOf: null,
        });
      }
      expect(http.calls.map(({ request }) => request.url)).toEqual([config.gutendexBaseUrl]);
    },
  );

  it('folds accents and mapped letters consistently through real mirror discovery', async () => {
    const marked = 'Æ Œ Ø ß Ł Ð Þ É Σς';
    const plain = 'ae oe o ss l d th e σσ';
    await seed([
      fixture(71, {
        title: marked,
        authors: [],
        translators: [person(marked, null, null)],
        subjects: [marked],
        bookshelves: [],
      }),
    ]);
    for (const field of ['query', 'translator', 'topic'] as const) {
      for (const value of [marked, plain]) {
        const result = await runToolContract(gutenbergSearchBooks, { [field]: value, ids: [71] });
        expect(result.isError).toBeFalsy();
        expect(bookIds(result)).toEqual([71]);
        expect(result.structuredContent).toMatchObject({ totalCount: 1 });
        expect(contentText(result)).toContain(marked);
      }
    }
    expect((await mirror.searchBooks({ query: '\u0301 elephant' })).total).toBe(69);
    expect((await mirror.searchBooks({ topic: '\u0301 \u0301', ids: [70] })).total).toBe(1);
    expect((await mirror.searchBooks({ query: 'elephant', page: 5 })).books).toEqual([]);
  });

  it('matches straight and curly quotes identically across all six folded filters on search and browse', async () => {
    await seed([
      fixture(71, {
        title: 'Three hundred Aesop’s “Fables”',
        authors: [
          {
            ...person("O'Brien, Patrick", 1914, 2000),
            aliases: ['“O’Brien”, P.'],
          },
        ],
        translators: [person('D’Arcy, “Anne”', null, null)],
        contributors: [{ ...person("L'Estrange, Roger", null, null), role: 'Editor' }],
        alternative_titles: ["Alice's “Wonderland”"],
        contents: 'I. “Aesop’s” Lion — II. Fox’s Tale',
        subjects: ["Children's stories", '“Fables”'],
        bookshelves: ['Children’s “Classics”'],
      }),
      fixture(72, {
        title: '«Educação» 5′ ʻAbdu',
        authors: [],
        subjects: ['«Educação»'],
        bookshelves: [],
      }),
    ]);

    const searchPairs: [keyof SearchParams, string, string][] = [
      ['query', 'aesop\'s "fables"', 'aesop’s “fables”'],
      ['query', 'alice\'s "wonderland"', 'alice’s “wonderland”'],
      ['author', "o'brien", 'o’brien'],
      ['author', '"o\'brien"', '“o’brien”'],
      ['contributor', "l'estrange", 'l’estrange'],
      ['contents', '"aesop\'s" lion', '“aesop’s” lion'],
      ['translator', 'd\'arcy "anne"', 'd’arcy “anne”'],
      ['topic', "children's stories", 'children’s stories'],
      ['topic', 'children\'s "classics"', 'children’s “classics”'],
    ];
    for (const [field, straight, curly] of searchPairs) {
      const a = await runToolContract(gutenbergSearchBooks, { [field]: straight, ids: [71, 72] });
      const b = await runToolContract(gutenbergSearchBooks, { [field]: curly, ids: [71, 72] });
      expect(a.isError).toBeFalsy();
      expect(b.isError).toBeFalsy();
      expect(bookIds(a)).toEqual([71]);
      expect(bookIds(b)).toEqual([71]);
      expect((a.structuredContent as { totalCount: number }).totalCount).toBe(1);
      expect((b.structuredContent as { totalCount: number }).totalCount).toBe(1);
      expect(contentText(a)).toContain('Three hundred Aesop’s “Fables”');
      expect(contentText(b)).toContain('Three hundred Aesop’s “Fables”');
    }

    const browseStraight = await runToolContract(gutenbergBrowsePopular, {
      topic: "children's stories",
    });
    const browseCurly = await runToolContract(gutenbergBrowsePopular, {
      topic: 'children’s stories',
    });
    expect(bookIds(browseStraight)).toEqual([71]);
    expect(bookIds(browseCurly)).toEqual([71]);
    expect(contentText(browseStraight)).toContain('Three hundred Aesop’s “Fables”');
    expect(contentText(browseCurly)).toContain('Three hundred Aesop’s “Fables”');

    // Guillemets, primes, and Hawaiian okina stay literal (not folded to ASCII quotes):
    // on topic (literal phrase, no #95 word-end trimming) straight quotes never match them,
    // and on query #95 trims surrounding " directly and only retries ' after an empty pass 1.
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { query: '«educacao»', ids: [72] })),
    ).toEqual([72]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { topic: '"educacao"', ids: [72] })),
    ).toEqual([]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { query: '5′', ids: [72] })),
    ).toEqual([72]);
    const primeRetry = await runToolContract(gutenbergSearchBooks, { query: "5'", ids: [72] });
    expect(bookIds(primeRetry)).toEqual([72]);
    expect(primeRetry.structuredContent).toMatchObject({ effectiveCriteria: { query: '5' } });
    expect(noticeOf(primeRetry)).toContain("?, !, and '");
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { query: 'ʻabdu', ids: [72] })),
    ).toEqual([72]);
    const okinaRetry = await runToolContract(gutenbergSearchBooks, { query: "'abdu", ids: [72] });
    expect(bookIds(okinaRetry)).toEqual([72]);
    expect(okinaRetry.structuredContent).toMatchObject({ effectiveCriteria: { query: 'abdu' } });
    expect(noticeOf(okinaRetry)).toContain("?, !, and '");
  });

  it('matches unspaced initials, hyphenated terms, dashes, and combined forms across mirror filters', async () => {
    await seed([
      fixture(71, {
        title: 'The War of the Worlds',
        authors: [person('Wells, H. G.', 1866, 1946)],
        subjects: ['Science fiction'],
        bookshelves: ['Category: Science-Fiction & Fantasy'],
      }),
      fixture(72, {
        title: 'Orthodoxy',
        authors: [person('Chesterton, G. K.', 1874, 1936)],
        contributors: [{ ...person('Wyeth, N. C.', 1882, 1945), role: 'Illustrator' }],
        translators: [person('Scott Moncrieff, C. K.', 1889, 1930)],
      }),
      fixture(73, {
        title: 'Against the Grain',
        authors: [
          person('Huysmans, J.-K.', 1848, 1907),
          person('Tolkien, J. R. R.', 1892, 1973),
          person('Hoffmann, E. T. A.', 1776, 1822),
          person('Пушкин, А. С.', 1799, 1837),
          person('Zola, É. Z.', 1840, 1902),
          person("Smith, D'A. B.", null, null),
        ],
        subjects: ['England -- Fiction'],
      }),
      fixture(74, {
        title: 'Moby-Dick; or, The Whale',
        authors: [person("O'Brien-Smith, Pat", null, null)],
        subjects: ['Science-Fiction'],
        bookshelves: ['Adventure'],
      }),
      fixture(75, {
        title: 'Moby Dick — Twenty Thousand Leagues',
        authors: [person('Mr. Smith, Ph. D. St. John', null, null)],
        contents: 'Chapter 1 — É. Z.-Test\nChapter 2 — Foo',
        subjects: ['England Fiction', 'Mr.Smith'],
        bookshelves: ['X-ray'],
      }),
      fixture(76, {
        title: 'Max and Ray',
        authors: [person('Max, Ray', null, null)],
        subjects: ['Max and Ray'],
        bookshelves: [],
      }),
    ]);

    const ids = [71, 72, 73, 74, 75, 76];

    for (const form of ['H.G. Wells', 'H. G. Wells', 'H.G.Wells']) {
      expect(bookIds(await runToolContract(gutenbergSearchBooks, { author: form, ids }))).toEqual([
        71,
      ]);
      expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: form, ids }))).toEqual([
        71,
      ]);
    }
    for (const form of ['G.K. Chesterton', 'G. K. Chesterton', 'G.K.Chesterton']) {
      expect(bookIds(await runToolContract(gutenbergSearchBooks, { author: form, ids }))).toEqual([
        72,
      ]);
    }
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { contributor: 'N.C. Wyeth', ids })),
    ).toEqual([72]);
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, { translator: 'C.K. Scott Moncrieff', ids }),
      ),
    ).toEqual([72]);
    for (const form of [
      'J.-K. Huysmans',
      'J.K. Huysmans',
      'J. K. Huysmans',
      'J.-K.Huysmans',
      'J.R.R. Tolkien',
      'E.T.A. Hoffmann',
      'А.С. Пушкин',
      'É.Z. Zola',
      'E\u0301.Z. Zola',
      "d'a.b. smith",
    ]) {
      expect(bookIds(await runToolContract(gutenbergSearchBooks, { author: form, ids }))).toEqual([
        73,
      ]);
    }

    // Non-split controls stay unsplit on both query and stored sides.
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { author: 'Mr.Smith', ids })),
    ).toEqual([]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { author: 'Mr. Smith', ids })),
    ).toEqual([75]);
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { author: 'Ph.D.', ids }))).toEqual(
      [],
    );
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { author: 'St.John', ids })),
    ).toEqual([]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { topic: 'Mr.Smith', ids })),
    ).toEqual([75]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { topic: 'Mr. Smith', ids })),
    ).toEqual([]);

    // Hyphens, dashes, combined curly+hyphen, leading/trailing dashes, and phrase-preserving x-ray.
    for (const q of ['moby-dick', 'moby dick']) {
      expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: q, ids }))).toEqual([
        74, 75,
      ]);
    }
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, { query: 'twenty-thousand leagues', ids }),
      ),
    ).toEqual([75]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { author: 'o’brien-smith', ids })),
    ).toEqual([74]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { query: 'moby -- dick', ids })),
    ).toEqual([74, 75]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { query: 'moby - dick', ids })),
    ).toEqual([74, 75]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { contents: 'é.z.-test', ids })),
    ).toEqual([75]);
    for (const q of ['-moby', 'moby-']) {
      expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: q, ids }))).toEqual([
        74, 75,
      ]);
    }
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: 'x-ray', ids }))).toEqual(
      [],
    );
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { topic: 'x-ray', ids }))).toEqual([
      75,
    ]);
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { topic: 'x ray', ids }))).toEqual([
      75,
    ]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { topic: 'England -- Fiction', ids })),
    ).toEqual([73, 75]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { topic: 'England Fiction', ids })),
    ).toEqual([73, 75]);
    for (const topic of ['science-fiction', 'science fiction']) {
      const searchRes = await runToolContract(gutenbergSearchBooks, { topic, ids });
      const browseRes = await runToolContract(gutenbergBrowsePopular, { topic });
      expect(bookIds(searchRes)).toEqual([71, 74]);
      expect(bookIds(browseRes)).toEqual([71, 74]);
      expect(contentText(browseRes)).toContain('The War of the Worlds');
    }
  });

  it.each(['ready', 'cold'])(
    'refuses a text filter that folds to nothing before reading a %s mirror or the live catalog',
    async (state) => {
      const ready = vi.spyOn(mirror, 'ready').mockResolvedValue(state === 'ready');
      const searchFields = [
        'query',
        'author',
        'contributor',
        'contents',
        'topic',
        'translator',
      ] as const;
      const calls = [
        ...searchFields.map((field) => [gutenbergSearchBooks, field] as const),
        [gutenbergBrowsePopular, 'topic'] as const,
      ];
      for (const [tool, field] of calls) {
        const hint = tool.errors?.find((entry) => entry.reason === 'unsearchable_filter')?.recovery;
        expect(hint).toEqual(expect.any(String));
        for (const value of ['\u{301}', '\u{b4}', '\u{a8}', '-', '--', '–', '—', '−', ' - — ']) {
          const result = await runToolContract(tool, { [field]: value, limit: 1 });
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              code: -32007,
              message: expect.stringContaining(field),
              data: { reason: 'unsearchable_filter', filter: field, recovery: { hint } },
            },
          });
          const { text } = readBack(contentText(result));
          expect(text).toContain('only accents, marks, or dashes');
          expect(text).toContain(`Recovery: ${hint}`);
          expect(text).toContain('(reason unsearchable_filter)');
          expect(contentText(result)).not.toContain('criteria');
        }
      }
      expect(ready).not.toHaveBeenCalled();
      expect(http.calls).toHaveLength(0);
    },
  );

  it('matches and echoes only the searchable words of a text filter on the mirror', async () => {
    const elephant = person('Elephant, Ella', null, null);
    await seed([
      fixture(71, {
        title: 'Elephant',
        authors: [elephant],
        translators: [elephant],
        contributors: [{ ...elephant, role: 'Illustrator' }],
        contents: 'The elephant walks',
      }),
      fixture(72, { title: 'Other', authors: [], contributors: [], contents: 'Nothing' }),
    ]);
    for (const field of ['query', 'author', 'contributor', 'contents', 'translator'] as const) {
      const plain = await runToolContract(gutenbergSearchBooks, {
        [field]: 'elephant',
        ids: [71, 72],
      });
      expect(bookIds(plain)).toEqual([71]);
      for (const value of ['\u{301} elephant', '\u{b4} elephant']) {
        const result = await runToolContract(gutenbergSearchBooks, {
          [field]: value,
          ids: [71, 72],
        });
        expect(result.structuredContent).toEqual(plain.structuredContent);
      }
    }
  });

  it('sends only searchable words to the live catalog and counts only those', async () => {
    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    answerLive([liveRecord]);
    const result = await runToolContract(gutenbergSearchBooks, {
      query: '\u{b4} H.G.Wells - a \u{301} tale — two \u{a8}',
    });
    expect(result.structuredContent).toMatchObject({
      effectiveCriteria: { query: 'H.G.Wells a tale two' },
    });
    expect(new URL(http.calls[0]!.request.url).searchParams.get('search')).toBe(
      'H.G.Wells a tale two',
    );
  });

  it.each(['%', '_', '!!!', '\u{200b}', '\u{c9}l\u{e9}phant'])(
    'keeps %j literal, never an unsearchable filter',
    async (query) => {
      const result = await runToolContract(gutenbergSearchBooks, { query });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        totalCount: query === '!!!' || query === '\u{200b}' ? 0 : 69,
        effectiveCriteria: { query },
      });
    },
  );

  it('lets an empty ID selection win over a filter that folds to nothing', async () => {
    const result = await runToolContract(gutenbergSearchBooks, {
      ids: [],
      query: '-',
      author: '\u{b4}',
      topic: '—',
      translator: '\u{301}',
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ books: [], totalCount: 0 });
    expect(http.calls).toHaveLength(0);
  });

  it('executes browse continuation through later search pages without losing filters or books', async () => {
    for (const limit of [20, 32, 100]) {
      const browse = await runToolContract(gutenbergBrowsePopular, {
        limit,
        languages: ['EN'],
        mime_type: 'text/',
        copyright: ['true', 'false', 'null'],
      });
      expect(browse.isError).toBeFalsy();
      const output = browse.structuredContent as {
        books: { id: number }[];
        continuation: { arguments: Record<string, unknown> };
      };
      const args = output.continuation.arguments;
      expect(args).toMatchObject({
        languages: ['en'],
        mime_type: 'text/',
        copyright: ['true', 'false', 'null'],
        sort: 'popular',
        page: 2,
        limit: Math.min(limit, 32),
      });
      const seen = new Set(output.books.map((book) => book.id));
      let hasMore = true;
      let page = Number(args.page);
      while (hasMore) {
        const search = await runToolContract(gutenbergSearchBooks, { ...args, page });
        expect(search.isError).toBeFalsy();
        const result = search.structuredContent as {
          books: { id: number }[];
          totalCount: number;
          hasMore: boolean;
        };
        expect(result.totalCount).toBe(69);
        for (const book of result.books) {
          expect(seen.has(book.id)).toBe(false);
          seen.add(book.id);
        }
        hasMore = result.hasMore;
        page += 1;
      }
      expect([...seen]).toEqual(Array.from({ length: 69 }, (_, i) => i + 1));
    }
  });

  it('does not leak mutable query arguments, criteria or books into later calls', async () => {
    const input = { ids: [1, 2], languages: ['en'] };
    const first = await runToolContract(gutenbergSearchBooks, input);
    const output = first.structuredContent as {
      books: { title: string }[];
      effectiveCriteria: { ids: number[]; languages: string[] };
    };
    output.books[0]!.title = 'mutated';
    output.effectiveCriteria.ids.push(70);
    output.effectiveCriteria.languages[0] = 'xx';
    expect(input).toEqual({ ids: [1, 2], languages: ['en'] });
    const second = await runToolContract(gutenbergSearchBooks, input);
    expect(second.structuredContent).toMatchObject({
      totalCount: 2,
      books: [{ id: 1, title: 'Éléphant % _ modern tale two' }, { id: 2 }],
      effectiveCriteria: input,
    });
  });

  it('keeps many distinct terms in one parameter and keeps topic phrases within one heading', async () => {
    const words = Array.from({ length: 1100 }, (_, i) => `word${i}`);
    await mirror.mirror.store.applyBatch(
      [
        rowFromBook(
          fixture(71, {
            title: words.join(' '),
            subjects: ['alpha', 'beta'],
            bookshelves: ['gamma', 'delta'],
          }),
        ),
      ],
      [],
    );
    expect(
      (await mirror.searchBooks({ query: words.join(' ') })).books.map((book) => book.id),
    ).toEqual([71]);
    expect((await mirror.searchBooks({ topic: 'alpha beta', ids: [71] })).total).toBe(0);
    expect((await mirror.searchBooks({ topic: 'gamma delta', ids: [71] })).total).toBe(0);
  });
  it.each(['´ alpha', 'alpha ´', '´ gamma'])(
    'matches a heading for topic %j, whose lone accent folds to spaces',
    async (topic) => {
      await seed([fixture(71, { subjects: ['Alpha'], bookshelves: ['Gamma'] })]);
      const result = await runToolContract(gutenbergSearchBooks, { topic, ids: [71] });
      expect(bookIds(result)).toEqual([71]);
    },
  );

  it('matches Greek sigma variants at word boundaries in each searchable field', async () => {
    await mirror.mirror.store.applyBatch(
      [
        rowFromBook(
          fixture(71, {
            title: 'ΟΣΑ',
            authors: [person('ΟΣΑ', null, null)],
            subjects: ['ΟΣΑ'],
            bookshelves: ['ΟΣΑ'],
          }),
        ),
      ],
      [],
    );
    for (const query of ['ΟΣ', 'οσ', 'ος', 'ΟΣΑ']) {
      expect((await mirror.searchBooks({ query, ids: [71] })).total).toBe(1);
    }
    for (const topic of ['ΟΣ', 'οσ', 'ος']) {
      expect((await mirror.searchBooks({ topic, ids: [71] })).total).toBe(1);
    }
  });
  it('rejects malformed new filters and preserves optional form blanks on both tools', async () => {
    for (const tool of [gutenbergSearchBooks, gutenbergBrowsePopular]) {
      for (const input of [{ mime_type: {} }, { copyright: [123] }, { copyright: ['unknown'] }]) {
        // @ts-expect-error Exercise invalid wire arguments through the production schema boundary.
        const result = await runToolContract(tool, input);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({ error: { code: -32602 } });
      }
      const result = await runToolContract(tool, {
        topic: ' ',
        languages: [],
        mime_type: ' ',
        copyright: [],
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        effectiveCriteria: { sort: 'popular', page: 1 },
      });
    }
    expect(http.calls).toHaveLength(0);
  });

  it('does not turn a cancelled empty-ID tool call into an empty success', async () => {
    const controller = new AbortController();
    controller.abort('cancelled');
    const result = await runToolContract(
      gutenbergSearchBooks,
      { ids: [] },
      { context: { signal: controller.signal } },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
    expect(http.calls).toHaveLength(0);
  });
  it('accepts many repeated terms and IDs without SQLite expression or variable limits', async () => {
    const result = await mirror.searchBooks({
      query: Array(2000).fill('modern').join(' '),
      ids: Array.from({ length: 40000 }, (_, i) => i + 1),
    });
    expect(result.total).toBe(69);
    expect(result.books).toHaveLength(20);
  });
  it('uses Unicode literal substrings and all words at the actual SQL seam', async () => {
    const result = await mirror.searchBooks({ query: 'ÉLÉ åNG % _ modern tale two' });
    expect(result.total).toBe(69);
    expect(result.books.map((book) => book.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    expect((await mirror.searchBooks({ query: 'elephant' })).total).toBe(69);
    expect((await mirror.searchBooks({ query: 'ÉLÉ åNG % _ modern tale absent' })).total).toBe(0);
    expect((await mirror.searchBooks({ topic: 'études' })).total).toBe(69);
    expect((await mirror.searchBooks({ topic: 'shelf phrase' })).total).toBe(69);
    expect((await mirror.searchBooks({ query: 'fiction' })).total).toBe(0);
  });

  it.each([
    [{ copyright: ['null'] }, 24],
    [{ copyright: ['false'] }, 23],
    [{ copyright: ['true'] }, 23],
    [{ copyright: ['false', 'null'] }, 47],
    [{ copyright: [] }, 70],
    [{ mime_type: 'text/' }, 69],
    [{ mime_type: 'missing' }, 0],
    [{ mime_type: 'text/%' }, 0],
    [{ languages: ['FR'] }, 35],
    [{ languages: ['e'] }, 0],
    [{ author_year_start: 1899 }, 69],
    [{ author_year_start: 1901 }, 0],
    [{ author_year_end: 1900 }, 69],
    [{ author_year_end: 1899 }, 0],
    [{ ids: [1, 2, 70], copyright: ['null'], mime_type: 'text/' }, 1],
  ])('filters %j before counts and pages', async (params, total) => {
    const result = await mirror.searchBooks(params as Parameters<typeof mirror.searchBooks>[0]);
    expect(result.total).toBe(total);
    expect(result.books.length).toBe(Math.min(total, 20));
  });

  it('walks all pages deterministically, with stable totals and explicit exhausted-page errors', async () => {
    const ids: number[] = [];
    for (const page of [1, 2, 3, 4]) {
      const result = await getGutendexService().searchBooks({ page }, createMockContext());
      ids.push(...result.books.map((book) => book.id));
      expect(result.totalCount).toBe(70);
      expect(result.hasMore).toBe(page < 4);
    }
    expect(ids).toEqual(Array.from({ length: 70 }, (_, i) => i + 1));
    expect((await mirror.searchBooks({ sort: 'descending', page: 2 })).books[0]?.id).toBe(50);
    expect(
      (await mirror.searchBooks({ sort: 'ascending', page: 4 })).books.map((book) => book.id),
    ).toEqual([61, 62, 63, 64, 65, 66, 67, 68, 69, 70]);
    expect((await mirror.searchBooks({ page: 5 })).books).toEqual([]);
    const result = await runToolContract(gutenbergSearchBooks, { page: 5 });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'page_out_of_range', recovery: { hint: expect.any(String) } } },
    });
    expect(http.calls).toHaveLength(0);
  });

  it('serves both discovery contracts, including empty successes, without live I/O', async () => {
    for (const tool of [gutenbergSearchBooks, gutenbergBrowsePopular]) {
      const empty = await runToolContract(tool, { topic: 'absent' });
      expect(empty.isError).toBeFalsy();
      expect(empty.structuredContent).toMatchObject({
        books: [],
        notice: expect.any(String),
        effectiveCriteria: { topic: 'absent', page: 1, sort: 'popular' },
      });
      expect(
        empty.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      ).toContain('No books matched');
      const result = await runToolContract(tool, { mime_type: 'text/', copyright: ['null'] });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        effectiveCriteria: { mime_type: 'text/', copyright: ['null'] },
      });
      expect(
        result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      ).toContain('text/');
    }
    expect(http.calls).toHaveLength(0);
  });

  it('does no mirror operation for an empty ID selection, even with a long query', async () => {
    const ready = vi.spyOn(mirror, 'ready');
    expect(
      await getGutendexService().searchBooks(
        { ids: [], query: 'one two three four five' },
        createMockContext(),
      ),
    ).toMatchObject({ books: [], totalCount: 0 });
    expect(ready).not.toHaveBeenCalled();
    expect(http.calls).toHaveLength(0);
  });

  it.each(['cold', 'unreadable'])(
    'uses live fallback for %s mirrors and rejects long queries on both surfaces',
    async (state) => {
      if (state === 'cold') vi.spyOn(mirror, 'ready').mockResolvedValue(false);
      else vi.spyOn(mirror, 'searchBooks').mockRejectedValue(new Error('private database path'));
      http.route({
        match: /^https:\/\/catalog\.test\/books\//,
        respond: () => Response.json({ count: 0, next: null, previous: null, results: [] }),
      });
      const result = await runToolContract(gutenbergSearchBooks, {
        query: 'dickens a tale of two',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          data: { reason: 'query_requires_mirror', recovery: { hint: expect.any(String) } },
        },
      });
      expect(
        result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      ).toContain('four');
      expect(http.calls).toHaveLength(0);
      for (const copyright of [['true'], ['false'], ['null'], ['false', 'null']] as const) {
        await getGutendexService().searchBooks(
          {
            query: 'a\t tale\n of  two',
            languages: ['EN'],
            mime_type: 'text/plain',
            copyright: [...copyright],
          },
          createMockContext(),
        );
        const url = new URL(http.calls.at(-1)!.request.url);
        expect(url.searchParams.get('search')).toBe('a tale of two');
        expect(url.searchParams.get('languages')).toBe('en');
        expect(url.searchParams.get('mime_type')).toBe('text/plain');
        expect(url.searchParams.get('copyright')).toBe(copyright.join(','));
      }
    },
  );

  it('propagates cancellation before mirror work and through a failed mirror read', async () => {
    const controller = new AbortController();
    vi.spyOn(mirror, 'ready').mockImplementation(async () => {
      controller.abort('cancelled');
      throw new Error('read failed');
    });
    await expect(
      getGutendexService().searchBooks({}, createMockContext({ signal: controller.signal })),
    ).rejects.toThrow('read failed');
    expect(http.calls).toHaveLength(0);
    const query = vi.spyOn(mirror, 'searchBooks');
    await expect(
      getGutendexService().searchBooks({}, createMockContext({ signal: controller.signal })),
    ).rejects.toBe('cancelled');
    expect(query).not.toHaveBeenCalled();
  });
});

describe('author-year bounds', () => {
  const LIVE_BOUNDS_CAVEAT =
    'The live catalog answered, so author_year_start and author_year_end were checked separately: one author can satisfy each bound.';
  const EMPTY_SELECTION =
    'The empty ID selection selects no books. Supply one or more IDs, or omit ids to search the catalog.';
  const scope = [301, 302, 303, 304, 305, 1430, 13725];

  beforeEach(() =>
    seed([
      fixture(301, { authors: [person('Birth, Only', 1800, null)] }),
      fixture(302, { authors: [person('Death, Only', null, 1850)] }),
      fixture(303, { authors: [] }),
      fixture(304, { authors: [person('Undated', null, null)] }),
      fixture(305, { authors: [person('Homer', -750, -650)] }),
      fixture(306, {
        authors: [
          person('Early, A.', 1700, 1750),
          person('Undated, B.', null, null),
          person('Late, C.', 1850, 1900),
        ],
      }),
      fixture(1430, {
        authors: [
          person('Nesbit, E. (Edith)', 1858, 1924),
          person('Shakespeare, William', 1564, 1616),
        ],
      }),
      fixture(13725, {
        authors: [person('Havell, H. L.', null, 1913), person('Homer', -750, -650)],
      }),
    ]),
  );

  it.each([
    [{ author_year_start: 1800 }, [301, 302, 1430, 13725]],
    [{ author_year_start: 1801 }, [302, 1430, 13725]],
    [{ author_year_start: 1851 }, [1430, 13725]],
    [{ author_year_start: 1914 }, [1430]],
    [{ author_year_start: -650 }, [301, 302, 305, 1430, 13725]],
    [{ author_year_end: 1850 }, [301, 302, 305, 1430, 13725]],
    [{ author_year_end: 1800 }, [301, 305, 1430, 13725]],
    [{ author_year_end: 1799 }, [305, 1430, 13725]],
    [{ author_year_end: -750 }, [305, 13725]],
    [{ author_year_end: -751 }, []],
  ])('keeps the books a single bound returns for %j', async (bound, expected) => {
    const result = await mirror.searchBooks({ ...bound, ids: scope, sort: 'ascending' });
    expect(result.books.map((book) => book.id)).toEqual(expected);
    expect(result.total).toBe(expected.length);
  });

  it.each([
    [1430, 1800, 1800, 0],
    [1430, 1900, 1900, 1],
    [1430, 1600, 1600, 1],
    [1430, 1500, 1500, 0],
    [13725, 1800, 1899, 0],
  ])(
    'requires one author of book %i to meet %i and %i, reporting %i on both surfaces',
    async (id, author_year_start, author_year_end, totalCount) => {
      const result = await runToolContract(gutenbergSearchBooks, {
        ids: [id],
        author_year_start,
        author_year_end,
      });
      expect(result.structuredContent).toMatchObject({ totalCount });
      expect(contentText(result)).toContain(`**${totalCount} books found**`);
      expect(http.calls).toHaveLength(0);
    },
  );

  /** A year bound as text sorts above every number, so each expected match below would miss. */
  it.each([
    [305, -700, -700, 1],
    [305, -750, -750, 1],
    [305, -650, -650, 1],
    [305, -800, -800, 0],
    [305, -600, -600, 0],
    [306, 1880, 1890, 1],
    [306, 1760, 1790, 0],
    [301, 1800, 1800, 1],
    [301, 1790, 1810, 1],
    [301, 1801, 1810, 0],
    [302, 1850, 1850, 1],
    [302, 1800, 1849, 0],
    [303, 1800, 1899, 0],
    [304, 1800, 1899, 0],
    [1430, 1900, 1800, 0],
  ])(
    'compares book %i against bounds %i and %i numerically on this driver',
    async (id, author_year_start, author_year_end, total) => {
      const result = await mirror.searchBooks({ ids: [id], author_year_start, author_year_end });
      expect(result.total).toBe(total);
    },
  );

  it.each(['ready', 'cold'])(
    'refuses a reversed range before reading a %s mirror or the live catalog',
    async (state) => {
      const ready = vi.spyOn(mirror, 'ready').mockResolvedValue(state === 'ready');
      const hint = gutenbergSearchBooks.errors?.find(
        (entry) => entry.reason === 'reversed_year_range',
      )?.recovery;
      expect(hint).toContain('negative numbers');
      for (const [author_year_start, author_year_end] of [
        [1840, 1810],
        [500, 400],
        [-400, -500],
        [0, -1],
        [1, 0],
      ] as const) {
        const result = await runToolContract(gutenbergSearchBooks, {
          ids: [1430],
          author_year_start,
          author_year_end,
        });
        const message = `author_year_start (${author_year_start}) is later than author_year_end (${author_year_end}).`;
        expect(result.structuredContent).toEqual({
          error: {
            code: -32007,
            message,
            data: { reason: 'reversed_year_range', recovery: { hint } },
          },
        });
        expect(readBack(contentText(result)).text).toBe(
          `Error: ${message}\n\nRecovery: ${hint}\n\n(reason reversed_year_range)`,
        );
      }
      expect(ready).not.toHaveBeenCalled();
      expect(http.calls).toHaveLength(0);
    },
  );

  it.each([
    [{ author_year_start: 1900, author_year_end: 1900 }, [1430]],
    [{ author_year_start: 0, author_year_end: 0 }, []],
    [{ author_year_start: -700, author_year_end: -600 }, [305, 13725]],
    [{ author_year_start: -500, author_year_end: -400 }, []],
    [{ author_year_start: -700, author_year_end: 1 }, [305, 13725]],
    [{ author_year_start: 1914 }, [1430]],
    [{ author_year_end: -750 }, [305, 13725]],
  ])('keeps answering the ordered or single bound %j', async (bounds, expected) => {
    const result = await runToolContract(gutenbergSearchBooks, {
      ...bounds,
      ids: scope,
      sort: 'ascending',
    });
    expect(result.isError).toBeFalsy();
    expect(bookIds(result)).toEqual(expected);
    expect(result.structuredContent).toMatchObject({ effectiveCriteria: bounds });
  });

  it('lets an empty ID selection win over a reversed range', async () => {
    const result = await runToolContract(gutenbergSearchBooks, {
      ids: [],
      author_year_start: 1840,
      author_year_end: 1810,
    });
    expect(result.isError).toBeFalsy();
    expect(noticeOf(result)).toBe(EMPTY_SELECTION);
  });

  it('counts and pages only same-author matches', async () => {
    await seed([
      fixture(500, {
        download_count: 9_000,
        authors: [person('Earlier, A.', 1700, 1750), person('Later, B.', 1950, 2000)],
      }),
    ]);
    const input = { author_year_start: 1800, author_year_end: 1900, sort: 'popular' } as const;
    const seen: number[] = [];
    for (const page of [1, 2, 3, 4]) {
      const result = await getGutendexService().searchBooks(
        { ...input, page },
        createMockContext(),
      );
      /** The 69 base rows plus 301, 302, 306 and 1430; 500 and 13725 split the bounds. */
      expect(result.totalCount).toBe(73);
      expect(result.hasMore).toBe(page < 4);
      seen.push(...result.books.map((book) => book.id));
    }
    expect(seen).toHaveLength(73);
    expect(seen).not.toContain(500);
    expect(seen).not.toContain(13725);
    expect((await mirror.searchBooks({ author_year_start: 1800 })).books[0]?.id).toBe(500);
  });

  it.each(decliningMirrors)(
    'states that the live catalog checked the bounds separately on a %s mirror',
    async (_state, decline) => {
      decline();
      answerLive([liveRecord]);
      const result = await runToolContract(gutenbergSearchBooks, {
        ids: [1430],
        author_year_start: 1800,
        author_year_end: 1800,
      });
      expect(result.structuredContent).toMatchObject({ totalCount: 1 });
      expect(noticeOf(result)).toBe(LIVE_BOUNDS_CAVEAT);
      expect(contentText(result)).toContain(LIVE_BOUNDS_CAVEAT);
      expect(http.calls).toHaveLength(1);
    },
  );

  it('opens one notice with the caveat, then the empty-result text', async () => {
    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    answerLive([]);
    const result = await runToolContract(gutenbergSearchBooks, {
      author_year_start: 1500,
      author_year_end: 1500,
    });
    const notice = `${LIVE_BOUNDS_CAVEAT} No books matched these criteria. Broaden or remove the supplied filters: author_year_start, author_year_end.`;
    expect(noticeOf(result)).toBe(notice);
    expect(contentText(result)).toContain(notice);
  });

  it('omits the caveat for one bound and when the mirror answers', async () => {
    const answered = await runToolContract(gutenbergSearchBooks, {
      ids: [1430],
      author_year_start: 1900,
      author_year_end: 1900,
    });
    expect(answered.structuredContent).not.toHaveProperty('notice');
    const emptied = await runToolContract(gutenbergSearchBooks, {
      ids: [1430],
      author_year_start: 1800,
      author_year_end: 1800,
    });
    expect(noticeOf(emptied)).toBe(
      'No books matched these criteria. Broaden or remove the supplied filters: author_year_start, author_year_end, ids. IDs that matched nothing under these filters: 1430.',
    );

    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    answerLive([liveRecord]);
    for (const bound of [{ author_year_start: 1800 }, { author_year_end: 1800 }]) {
      const live = await runToolContract(gutenbergSearchBooks, bound);
      expect(live.isError).toBeFalsy();
      expect(live.structuredContent).not.toHaveProperty('notice');
    }
  });

  it.each(decliningMirrors)(
    'keeps only the empty-selection text for ids: [] on a %s mirror',
    async (_state, decline) => {
      decline();
      const result = await runToolContract(gutenbergSearchBooks, {
        ids: [],
        author_year_start: 1800,
        author_year_end: 1800,
      });
      expect(noticeOf(result)).toBe(EMPTY_SELECTION);
      expect(http.calls).toHaveLength(0);
    },
  );

  it('reports which source answered, and keeps that out of tool output', async () => {
    const service = getGutendexService();
    const fromMirror = await service.searchBooks({ ids: [1430] }, createMockContext());
    expect(fromMirror.source).toBe('mirror');
    expect((await service.searchBooks({ ids: [] }, createMockContext())).source).toBe('none');
    const shown = await runToolContract(gutenbergSearchBooks, { ids: [1430] });
    expect(shown.structuredContent).not.toHaveProperty('source');

    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    answerLive([liveRecord]);
    expect((await service.searchBooks({ ids: [1430] }, createMockContext())).source).toBe('live');
  });
});

describe('catalog language codes', () => {
  it('preserves an empty mirror answer when optional language diagnostics fail, without live I/O', async () => {
    vi.spyOn(mirror, 'hasLanguages').mockRejectedValue(new Error('diagnostic failure'));
    const result = await runToolContract(gutenbergSearchBooks, { languages: ['eng'] });
    expect(result.isError).toBeFalsy();
    expect(bookIds(result)).toEqual([]);
    expect(noticeOf(result)).not.toContain('English');
    expect(contentText(result)).not.toContain('English');
    expect(http.calls).toHaveLength(0);
  });
  it('does no language diagnostic work on populated results or two-letter empty filters', async () => {
    const diagnostic = vi.spyOn(mirror, 'hasLanguages');
    await runToolContract(gutenbergSearchBooks, { languages: ['enm'] });
    await runToolContract(gutenbergSearchBooks, { languages: ['xx'] });
    await runToolContract(gutenbergBrowsePopular, {});
    expect(diagnostic).not.toHaveBeenCalled();
  });
  it('keeps unmatched-ID guidance off incomplete and later pages', async () => {
    const ids = [...Array.from({ length: 70 }, (_, index) => index + 1), 999999];
    for (const page of [1, 2, 3]) {
      const result = await runToolContract(gutenbergSearchBooks, { ids, page });
      expect(result.isError).toBeFalsy();
      expect(noticeOf(result)).toBeUndefined();
    }
  });
  it('uses only continuation advice at the browse cap', async () => {
    for (const limit of [31, 32, 100]) {
      const result = await runToolContract(gutenbergBrowsePopular, { limit });
      expect(result.isError).toBeFalsy();
      expect(noticeOf(result)?.includes('Raise limit')).toBe(limit < 32);
      expect(contentText(result)).toContain('gutenberg_search_books');
      expect(result.structuredContent).toHaveProperty('continuation');
    }
  });
  it('normalizes MIME type casing through the mirror and live source', async () => {
    const input = { mime_type: 'TEXT/PLAIN', ids: [1] };
    const local = await runToolContract(gutenbergSearchBooks, input);
    expect(bookIds(local)).toEqual([1]);
    expect(local.structuredContent).toHaveProperty('effectiveCriteria.mime_type', 'text/plain');
    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    answerLive([liveRecord]);
    const live = await runToolContract(gutenbergSearchBooks, input);
    expect(live.isError).toBeFalsy();
    expect(new URL(http.calls[0]!.request.url).searchParams.get('mime_type')).toBe('text/plain');
  });
  it('composes the accent hint only for an empty live ASCII query', async () => {
    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    answerLive([]);
    const ascii = await runToolContract(gutenbergSearchBooks, {
      query: 'moliere',
      languages: ['eng'],
    });
    expect(noticeOf(ascii)).toContain('may require accents');
    expect(noticeOf(ascii)?.match(/may require accents/gu)).toHaveLength(1);
    expect(contentText(ascii)).toContain('may require accents');
    const accented = await runToolContract(gutenbergSearchBooks, { query: 'molière' });
    expect(noticeOf(accented)).not.toContain('may require accents');
  });
  it('does not suspect a known three-letter code when another filter excludes its books', async () => {
    const result = await runToolContract(gutenbergSearchBooks, {
      languages: ['enm'],
      topic: 'absent',
    });
    expect(result.isError).toBeFalsy();
    expect(noticeOf(result)).not.toContain('English');
    expect(noticeOf(result)).not.toContain('query');
    expect(contentText(result)).toContain('topic');
  });
  it('reports unmatched filtered IDs only for a complete first page', async () => {
    const result = await runToolContract(gutenbergSearchBooks, { ids: [1, 999999] });
    expect(noticeOf(result)).toContain('999999');
    expect(contentText(result)).toContain('999999');
  });
  it.each(['fr,de', 'zh-CN', 'English'])(
    'explains invalid language %s on both tools',
    async (code) => {
      for (const tool of [gutenbergSearchBooks, gutenbergBrowsePopular]) {
        const result = await runToolContract(tool, { languages: [code] });
        expect(contentText(result)).toContain('Pass several codes as separate items.');
      }
    },
  );
  const EXACT_CODES = 'Language codes match exactly: English is "en", not "eng".';
  const NO_SEARCH_MATCH =
    'No books matched these criteria. Broaden or remove the supplied filters: languages.';
  const NO_BROWSE_MATCH =
    'No books matched these criteria. Broaden or remove the supplied filters: languages.';

  beforeEach(() =>
    seed([
      fixture(8102, { title: 'The Forme of Cury', languages: ['en', 'enm'] }),
      fixture(8103, { title: 'Middle English only', languages: ['enm'] }),
      fixture(9700, { title: 'Beowulf', languages: ['ang', 'en'], download_count: 5 }),
      fixture(9701, { title: 'Beowulf, old', languages: ['ang'], download_count: 9 }),
    ]),
  );

  it.each([['enm'], ['ENM']])('searches a three-letter code given as %s', async (code) => {
    const result = await runToolContract(gutenbergSearchBooks, { languages: [code] });
    expect(result.isError).toBeFalsy();
    expect(bookIds(result)).toEqual([8102, 8103]);
    expect(result.structuredContent).toMatchObject({
      totalCount: 2,
      effectiveCriteria: { languages: ['enm'] },
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(contentText(result)).toContain('[8102]');
  });

  it('answers empty for a code that a full lowercase would push past the cap', async () => {
    const search = await runToolContract(gutenbergSearchBooks, { languages: ['İİ'] });
    expect(search.isError).toBeFalsy();
    expect(search.structuredContent).toMatchObject({
      totalCount: 0,
      effectiveCriteria: { languages: ['İİ'] },
    });
    const browse = await runToolContract(gutenbergBrowsePopular, { languages: ['İİ'] });
    expect(browse.isError).toBeFalsy();
    expect(bookIds(browse)).toEqual([]);
  });

  it('browses a three-letter code on both surfaces', async () => {
    const result = await runToolContract(gutenbergBrowsePopular, { languages: ['ang'] });
    expect(result.isError).toBeFalsy();
    expect(bookIds(result)).toEqual([9701, 9700]);
    expect(result.structuredContent).toMatchObject({
      totalInCatalog: 2,
      effectiveCriteria: { languages: ['ang'] },
    });
    expect(contentText(result)).toContain('[9701]');
  });

  it.each([['en'], ['EN']])('leaves the two-letter filter %s unchanged', async (code) => {
    const search = await runToolContract(gutenbergSearchBooks, { languages: [code] });
    expect(search.structuredContent).toMatchObject({ totalCount: 72 });
    const browse = await runToolContract(gutenbergBrowsePopular, { languages: [code] });
    expect(browse.structuredContent).toMatchObject({ totalInCatalog: 72 });
  });

  it('tells a caller that a three-letter miss may be the wrong form of the code', async () => {
    const search = await runToolContract(gutenbergSearchBooks, { languages: ['eng'] });
    expect(search.isError).toBeFalsy();
    expect(search.structuredContent).toMatchObject({ books: [], totalCount: 0 });
    expect(noticeOf(search)).toBe(`${NO_SEARCH_MATCH} ${EXACT_CODES}`);
    expect(contentText(search)).toContain(EXACT_CODES);

    const browse = await runToolContract(gutenbergBrowsePopular, { languages: ['eng'] });
    expect(browse.isError).toBeFalsy();
    expect(browse.structuredContent).toMatchObject({ books: [], totalInCatalog: 0 });
    expect(noticeOf(browse)).toBe(`${NO_BROWSE_MATCH} ${EXACT_CODES}`);
    expect(contentText(browse)).toContain(EXACT_CODES);
  });

  it('keeps the plain notice for an unknown two-letter code', async () => {
    const search = await runToolContract(gutenbergSearchBooks, { languages: ['xx'] });
    expect(noticeOf(search)).toBe(NO_SEARCH_MATCH);
    const browse = await runToolContract(gutenbergBrowsePopular, { languages: ['xx'] });
    expect(noticeOf(browse)).toBe(NO_BROWSE_MATCH);
  });

  it('leaves the empty-selection notice alone, since no language was consulted', async () => {
    const result = await runToolContract(gutenbergSearchBooks, { ids: [], languages: ['eng'] });
    expect(noticeOf(result)).toBe(
      'The empty ID selection selects no books. Supply one or more IDs, or omit ids to search the catalog.',
    );
  });

  it('composes the live bounds caveat, the empty text and the code sentence in one notice', async () => {
    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    answerLive([]);
    const result = await runToolContract(gutenbergSearchBooks, {
      languages: ['eng'],
      author_year_start: 1800,
      author_year_end: 1899,
    });
    expect(noticeOf(result)).toBe(
      `The live catalog answered, so author_year_start and author_year_end were checked separately: one author can satisfy each bound. No books matched these criteria. Broaden or remove the supplied filters: languages, author_year_start, author_year_end. ${EXACT_CODES}`,
    );
  });

  it('still rejects a four-character value on both tools', async () => {
    for (const tool of [gutenbergSearchBooks, gutenbergBrowsePopular]) {
      const result = await runToolContract(tool, { languages: ['abcd'] });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: { code: -32602 } });
      expect(contentText(result)).toContain('languages');
    }
    expect(http.calls).toHaveLength(0);
  });

  it('keeps a three-letter code through a truncated browse continuation into search', async () => {
    const browse = await runToolContract(gutenbergBrowsePopular, { languages: ['ang'], limit: 1 });
    expect(bookIds(browse)).toEqual([9701]);
    const { continuation } = JSON.parse(JSON.stringify(browse.structuredContent)) as {
      continuation: { tool: string; arguments: Record<string, unknown> };
    };
    expect(continuation.tool).toBe('gutenberg_search_books');
    expect(continuation.arguments).toEqual({
      languages: ['ang'],
      sort: 'popular',
      page: 2,
      limit: 1,
    });
    expect(contentText(browse)).toContain('"languages":["ang"]');

    const parsed = gutenbergSearchBooks.input.parse(continuation.arguments);
    expect(parsed.languages).toEqual(['ang']);
    const next = await runToolContract(gutenbergSearchBooks, continuation.arguments);
    expect(next.isError).toBeFalsy();
    expect(bookIds(next)).toEqual([9700]);
    expect(next.structuredContent).toMatchObject({ totalCount: 2 });
  });

  it.each(decliningMirrors)(
    'forwards a three-letter code to the live catalog on a %s mirror',
    async (_state, decline) => {
      decline();
      answerLive([{ ...liveRecord, id: 8102, languages: ['en', 'enm'] }]);
      const result = await runToolContract(gutenbergSearchBooks, { languages: ['ENM'] });
      expect(result.isError).toBeFalsy();
      expect(bookIds(result)).toEqual([8102]);
      expect(new URL(http.calls[0]!.request.url).searchParams.get('languages')).toBe('enm');
    },
  );
});

describe('translator filter', () => {
  const tolstoy = person('Tolstoy, Leo, graf', 1828, 1910);
  const maudes = [person('Maude, Aylmer', 1858, 1938), person('Maude, Louise', 1855, 1939)];
  const garnett = person('Garnett, Constance', 1861, 1946);

  beforeEach(() =>
    seed([
      fixture(2600, { title: 'War and Peace', authors: [tolstoy], translators: maudes }),
      fixture(1399, { title: 'Anna Karenina', authors: [tolstoy], translators: [garnett] }),
      fixture(2554, {
        title: 'Crime and Punishment',
        authors: [person('Dostoyevsky, Fyodor', 1821, 1881)],
        translators: [garnett],
      }),
      fixture(17509, {
        title: 'Faust',
        languages: ['fr'],
        translators: [person('Grenier, Édouard', 1819, 1901)],
      }),
      fixture(69566, {
        title: 'Other',
        translators: [person('Naville, Edouard', 1844, 1926)],
      }),
      fixture(5000, { title: 'Maude, a title word' }),
      fixture(5001, { title: 'Greek', translators: [person('ΟΣΑ', null, null)] }),
    ]),
  );

  it.each([
    ['maude', [2600]],
    ['garnett', [1399, 2554]],
    ['édouard', [17509, 69566]],
    ['ÉDOUARD', [17509, 69566]],
    ['edouard', [17509, 69566]],
    ['louise aylmer', [2600]],
    ['maude garnett', []],
    ['aude, Lou', [2600]],
    ['m_ude', []],
    ['ος', [5001]],
    ['ΟΣ', [5001]],
  ])('matches %j against translator names', async (translator, expected) => {
    const result = await runToolContract(gutenbergSearchBooks, {
      translator,
      sort: 'ascending',
    });
    expect(result.isError).toBeFalsy();
    expect(bookIds(result)).toEqual(expected);
    expect(result.structuredContent).toMatchObject({
      totalCount: expected.length,
      effectiveCriteria: { translator },
    });
    expect(contentText(result)).toContain(`**${expected.length} books found**`);
    expect(http.calls).toHaveLength(0);
  });

  it('narrows the other filters and leaves the query surface alone', async () => {
    const narrowed = await runToolContract(gutenbergSearchBooks, {
      query: 'tolstoy',
      translator: 'maude',
      languages: ['en'],
    });
    expect(bookIds(narrowed)).toEqual([2600]);
    const query = await runToolContract(gutenbergSearchBooks, { query: 'maude' });
    expect(bookIds(query)).toEqual([5000]);
  });

  it('succeeds empty with the plain notice, and rejects a value that is not a string', async () => {
    const empty = await runToolContract(gutenbergSearchBooks, { translator: 'nobody' });
    expect(empty.isError).toBeFalsy();
    expect(noticeOf(empty)).toBe(
      'No books matched these criteria. Broaden or remove the supplied filters: translator.',
    );
    // @ts-expect-error Exercise invalid wire arguments through the production schema boundary.
    const invalid = await runToolContract(gutenbergSearchBooks, { translator: {} });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({ error: { code: -32602 } });
  });

  it('counts and pages only matching books', async () => {
    await seed(
      Array.from({ length: 33 }, (_, i) =>
        fixture(1000 + i, { translators: [person('Pager, Paula', null, null)] }),
      ),
    );
    const first = await getGutendexService().searchBooks(
      { translator: 'pager' },
      createMockContext(),
    );
    expect(first).toMatchObject({ totalCount: 33, hasMore: true, page: 1, source: 'mirror' });
    expect(first.books).toHaveLength(20);
    const second = await getGutendexService().searchBooks(
      { translator: 'pager', page: 2 },
      createMockContext(),
    );
    expect(second).toMatchObject({ totalCount: 33, hasMore: false, page: 2 });
    expect(second.books).toHaveLength(13);
    const past = await runToolContract(gutenbergSearchBooks, { translator: 'pager', page: 3 });
    expect(past.structuredContent).toMatchObject({
      error: { data: { reason: 'page_out_of_range' } },
    });
  });

  it('echoes the normalized value, and treats a blank as omitted', async () => {
    const result = await runToolContract(gutenbergSearchBooks, { translator: '  maude \n ' });
    expect(result.structuredContent).toMatchObject({ effectiveCriteria: { translator: 'maude' } });
    expect(contentText(result)).toContain('"translator":"maude"');

    const unfiltered = await runToolContract(gutenbergSearchBooks, {});
    const total = (unfiltered.structuredContent as { totalCount: number }).totalCount;
    expect(total).toBe(77);
    for (const translator of ['', '   ']) {
      const blank = await runToolContract(gutenbergSearchBooks, { translator });
      expect(blank.structuredContent).toMatchObject({ totalCount: total });
      expect(JSON.stringify(blank.structuredContent)).not.toContain('"translator"');
      expect(contentText(blank)).not.toContain('"translator"');
    }
  });

  it('matches nothing on a row whose folded column is null', async () => {
    const db = await mirror.mirror.raw();
    db.prepare('UPDATE books SET translators_folded = NULL WHERE id = 2600').run();
    expect((await mirror.searchBooks({ translator: 'maude' })).total).toBe(0);
    expect((await mirror.searchBooks({ translator: 'garnett' })).total).toBe(2);
    expect((await mirror.searchBooks({ ids: [2600] })).total).toBe(1);
  });

  it('keeps many distinct and repeated words in one parameter', async () => {
    const words = Array.from({ length: 1100 }, (_, i) => `word${i}`);
    await seed([fixture(3000, { translators: [person(words.join(' '), null, null)] })]);
    expect((await mirror.searchBooks({ translator: words.join(' ') })).books[0]?.id).toBe(3000);
    expect(
      (await mirror.searchBooks({ translator: Array(2000).fill('maude').join(' ') })).total,
    ).toBe(1);
  });

  it.each(decliningMirrors)(
    'declines with recovery and no request on a %s mirror',
    async (_state, decline) => {
      decline();
      for (const input of [
        { translator: 'maude' },
        { translator: 'maude', query: 'one two three four five' },
      ]) {
        const result = await runToolContract(gutenbergSearchBooks, input);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            data: {
              reason: 'translator_requires_mirror',
              recovery: {
                hint: 'Remove the translator filter and read translators from gutenberg_get_book, or ask the server operator to initialize or repair the local catalog mirror.',
              },
            },
          },
        });
        expect(contentText(result)).toContain('gutenberg_get_book');
      }
      expect(http.calls).toHaveLength(0);
    },
  );

  it.each(decliningMirrors)(
    'lets an empty ID selection win on a %s mirror',
    async (_state, decline) => {
      decline();
      const result = await runToolContract(gutenbergSearchBooks, {
        ids: [],
        translator: 'maude',
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        books: [],
        totalCount: 0,
        notice:
          'The empty ID selection selects no books. Supply one or more IDs, or omit ids to search the catalog.',
        effectiveCriteria: { ids: [], translator: 'maude' },
      });
      expect(http.calls).toHaveLength(0);
    },
  );

  it('propagates cancellation instead of reporting a declining mirror', async () => {
    const controller = new AbortController();
    vi.spyOn(mirror, 'ready').mockImplementation(async () => {
      controller.abort('cancelled');
      throw new Error('read failed');
    });
    await expect(
      getGutendexService().searchBooks(
        { translator: 'maude' },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toThrow('read failed');
    expect(http.calls).toHaveLength(0);
  });

  it('keeps browse input closed, with a continuation that carries no translator', async () => {
    const rejected = await runToolContract(gutenbergBrowsePopular, {
      // @ts-expect-error Exercise an unknown wire argument through the production schema boundary.
      translator: 'maude',
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({ error: { code: -32602 } });

    const browse = await runToolContract(gutenbergBrowsePopular, { limit: 1 });
    const { continuation } = JSON.parse(JSON.stringify(browse.structuredContent)) as {
      continuation: { arguments: object };
    };
    expect(continuation.arguments).not.toHaveProperty('translator');
    const next = await runToolContract(gutenbergSearchBooks, continuation.arguments);
    expect(next.isError).toBeFalsy();
  });
});

describe('initial-run phrases, word-boundary phrases, punctuation trimming, and editor filter (#94, #95, #97, #99)', () => {
  beforeEach(async () => {
    await seed([
      fixture(18292, {
        title: 'S.O.S. Stand to!',
        authors: [person('Grant, Reginald', null, null)],
      }),
      fixture(25085, {
        title: 'The Stars and Stripes, Vol. 1, No. 1',
        authors: [person('United States. Army. Mrs.', null, null)],
      }),
      fixture(14353, {
        title: 'The Poems of Jonathan Swift, D.D., Volume 1',
        authors: [person('Swift, Jonathan', 1667, 1745)],
      }),
      fixture(14354, {
        title: 'Notes of Ed. D. and Other Essays',
        authors: [person('Smith, Richard.', null, null)],
      }),
      fixture(1245, {
        title: 'Night and Day',
        authors: [person('Woolf, Virginia', 1882, 1941)],
        subjects: ['Night and Day -- Fiction'],
        contents: 'Chapter 1: Night and Day',
      }),
      fixture(1246, {
        title: 'Night and Day: (D-Day) Chronicle',
        authors: [person('Author, Test', null, null)],
        subjects: ['History -- D-Day'],
        contents: 'Night and Day\nPart II: D-Day',
      }),
      fixture(84, {
        title: 'Frankenstein; or, the modern prometheus',
        authors: [person('Shelley, Mary Wollstonecraft', 1797, 1851)],
      }),
      fixture(35205, { title: 'Who?', authors: [person('Kent, Elizabeth', null, null)] }),
      fixture(35206, { title: 'Who Was There', authors: [person('Anon', null, null)] }),
      fixture(27669, { title: '!!!', authors: [person('Hepworth, George H.', null, null)] }),
      fixture(1342, {
        title: 'Pride and Prejudice',
        authors: [person('Austen, Jane', 1775, 1817)],
      }),
      fixture(78106, {
        title: 'Things near & far',
        authors: [person('Machen, Arthur', null, null)],
      }),
      fixture(57584, {
        title: 'The Book of the Homeless',
        authors: [],
        editors: [person('Wharton, Edith', 1862, 1937), person('James, Henry', 1843, 1916)],
        contributors: [
          { name: 'Rackham, Arthur', role: 'Illustrator', birth_year: 1867, death_year: 1939 },
        ],
        translators: [person('Jowett, Benjamin', 1817, 1893)],
      }),
    ]);
  });

  it('keeps initial runs as one phrase and starts phrase terms at word boundaries across all filters (#94)', async () => {
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: 'S.O.S.' }))).toEqual([
      18292,
    ]);
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: 'S. O. S.' }))).toEqual([
      18292,
    ]);
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: 'D.D.' }))).toEqual([
      14353,
    ]);
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: 'D. D.' }))).toEqual([
      14353,
    ]);
    // Matches the second occurrence at a word boundary even when "and day" appears earlier in the same string!
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: 'D-Day' }))).toEqual([
      1246,
    ]);
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { topic: 'D-Day' }))).toEqual([
      1246,
    ]);
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { contents: 'D-Day' }))).toEqual([
      1246,
    ]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { query: 'D-Day', ids: [1245] })),
    ).toEqual([]);
  });

  it('ignores surrounding , ; : " ( ) [ ] and standalone & when other words remain, preserving lone punctuation (#95)', async () => {
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, {
          query: 'Frankenstein, or the Modern Prometheus',
        }),
      ),
    ).toEqual([84]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { query: '“Frankenstein” (Shelley)' })),
    ).toEqual([84]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { query: 'Pride & Prejudice' })),
    ).toEqual([1342]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { query: '&', ids: [78106, 1342] })),
    ).toEqual([78106]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { query: '!!!', ids: [27669, 84] })),
    ).toEqual([27669]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { contributor: 'Rackham, Arthur,' })),
    ).toEqual([57584]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { translator: 'Jowett, Benjamin,' })),
    ).toEqual([57584]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { editor: '(Wharton, Edith)' })),
    ).toEqual([57584]);
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: '(S.O.S.)' }))).toEqual([
      18292,
    ]);
  });

  it("keeps ? ! ' when pass 1 matches and retries once on empty with echoed effectiveCriteria and notice (#95)", async () => {
    // Pass 1 matches Who? -> must NOT broaden to "Who Was There" (35206).
    const exact = await runToolContract(gutenbergSearchBooks, { query: 'Who?' });
    expect(bookIds(exact)).toEqual([35205]);
    expect(noticeOf(exact)).toBeUndefined();
    expect(exact.structuredContent).toMatchObject({ effectiveCriteria: { query: 'Who?' } });

    // Pass 1 matches 0 -> retry strips ? and finds Frankenstein (84), updating effectiveCriteria and notice.
    const retried = await runToolContract(gutenbergSearchBooks, { query: 'Frankenstein?' });
    expect(bookIds(retried)).toEqual([84]);
    expect(retried.structuredContent).toMatchObject({
      effectiveCriteria: { query: 'Frankenstein' },
    });
    expect(noticeOf(retried)).toContain("?, !, and '");
    expect(contentText(retried)).toContain('"query":"Frankenstein"');
    expect(contentText(retried)).toContain("?, !, and '");

    // Same choice on page 2 -> page_out_of_range (total is 1, consistent with page 1).
    const page2 = await runToolContract(gutenbergSearchBooks, { query: 'Frankenstein?', page: 2 });
    expect(page2.structuredContent).toMatchObject({
      error: { data: { reason: 'page_out_of_range' } },
    });

    // Only punctuation -> must NOT retry into an unfiltered search.
    const onlyPunct = await runToolContract(gutenbergSearchBooks, { query: '???' });
    expect(bookIds(onlyPunct)).toEqual([]);
    expect(onlyPunct.structuredContent).toMatchObject({ effectiveCriteria: { query: '???' } });
    expect(noticeOf(onlyPunct)).not.toContain("?, !, and '");

    // Retry that still yields 0 keeps original effectiveCriteria and normal empty notice.
    const stillEmpty = await runToolContract(gutenbergSearchBooks, {
      query: 'Frankenstein?',
      languages: ['zz'],
    });
    expect(bookIds(stillEmpty)).toEqual([]);
    expect(stillEmpty.structuredContent).toMatchObject({
      effectiveCriteria: { query: 'Frankenstein?' },
    });
    expect(noticeOf(stillEmpty)).not.toContain("?, !, and '");
  });

  it('filters by editor across multiple editors, echoes criteria, and declines on missing mirror (#97)', async () => {
    const found = await runToolContract(gutenbergSearchBooks, { editor: 'wharton james' });
    expect(bookIds(found)).toEqual([57584]);
    expect(found.structuredContent).toMatchObject({
      effectiveCriteria: { editor: 'wharton james' },
      books: [
        expect.objectContaining({
          id: 57584,
          editors: [
            { name: 'Wharton, Edith', birth_year: 1862, death_year: 1937 },
            { name: 'James, Henry', birth_year: 1843, death_year: 1916 },
          ],
        }),
      ],
    });
    expect(contentText(found)).toContain(
      'Editors: Wharton, Edith (1862–1937), James, Henry (1843–1916)',
    );

    const empty = await runToolContract(gutenbergSearchBooks, { editor: 'nobody' });
    expect(bookIds(empty)).toEqual([]);
    expect(noticeOf(empty)).toContain('editor');

    const unsearchable = await runToolContract(gutenbergSearchBooks, { editor: '---' });
    expect(unsearchable.structuredContent).toMatchObject({
      error: { data: { reason: 'unsearchable_filter', filter: 'editor' } },
    });

    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    const noMirror = await runToolContract(gutenbergSearchBooks, { editor: 'wharton' });
    expect(noMirror.structuredContent).toMatchObject({
      error: { data: { reason: 'filter_requires_mirror', filter: 'editor' } },
    });
    expect(http.calls).toHaveLength(0);

    const rejectedBrowse = await runToolContract(gutenbergBrowsePopular, {
      // @ts-expect-error editor is search-only.
      editor: 'wharton',
    });
    expect(rejectedBrowse.structuredContent).toMatchObject({ error: { code: -32602 } });
  });

  it('lists catalog media types in the empty-result notice on both search and browse when none match (#99)', async () => {
    const searchEmpty = await runToolContract(gutenbergSearchBooks, { media_type: ['Audio'] });
    expect(bookIds(searchEmpty)).toEqual([]);
    expect(noticeOf(searchEmpty)).toContain(
      'Catalog media types are Text, Sound, Dataset, Image, MovingImage, Collection and StillImage.',
    );

    const browseEmpty = await runToolContract(gutenbergBrowsePopular, { media_type: ['Audio'] });
    expect(bookIds(browseEmpty)).toEqual([]);
    expect(noticeOf(browseEmpty)).toContain(
      'Catalog media types are Text, Sound, Dataset, Image, MovingImage, Collection and StillImage.',
    );
  });
});

describe('initial-run boundaries (#102) and language alias (#104) across mirror and live discovery', () => {
  const rawArgs = (args: Record<string, unknown>): Record<string, unknown> => args;

  beforeEach(async () => {
    await seed([
      fixture(10410, {
        title: 'The Lightning Conductor',
        authors: [
          person('Williamson, C. N. (Charles Norris)', 1859, 1920),
          person('Williamson, A. M. (Alice Muriel)', 1869, 1933),
        ],
        languages: ['en'],
      }),
      fixture(11016, {
        title: 'The Princess Passes',
        authors: [
          person('Williamson, C. N. (Charles Norris)', 1859, 1920),
          person('Williamson, A. M. (Alice Muriel)', 1869, 1933),
        ],
        languages: ['en'],
      }),
      fixture(22589, {
        title: 'Jubilation, U.S.A.',
        authors: [person('Vandenburg, G. L.', null, null)],
        languages: ['en'],
      }),
      fixture(18468, {
        title: 'The Fife and Forfar Yeomanry, and 14th (F. & F. Yeo.) Battn. R.H. 1914-1919',
        authors: [person('Ogilvie, D. Douglas', null, null)],
        languages: ['en'],
      }),
      fixture(13219, {
        title: 'Histoire des écoles',
        authors: [
          person('Brasier, L. (Léon)', null, null),
          person('Brunet, J. L. (J. Louis)', null, null),
        ],
        languages: ['fr'],
      }),
      fixture(1317, {
        title: 'Saltbush Bill, J. P.',
        authors: [person('Paterson, A. B. (Andrew Barton)', 1864, 1941)],
        languages: ['en'],
      }),
      fixture(22028, {
        title: 'The War Service of the 1/4 Royal Berkshire Regiment (T. F.)',
        authors: [person('Cruttwell, C. R. M. F. (Charles Robert Mowbray Fraser)', 1887, 1941)],
        languages: ['en'],
      }),
      fixture(30001, {
        title: 'S.O.S. in U.S.A. — D.D. Anthology',
        authors: [
          person('Wells, H. G.', 1866, 1946),
          person('Tolkien, J. R. R.', 1892, 1973),
          person('Hoffmann, E. T. A.', 1776, 1822),
          person('Huysmans, J.-K.', 1848, 1907),
        ],
        translators: [
          person('Wells, H. G.', 1866, 1946),
          person('Brunet, J. L. (J. Louis)', null, null),
          person('Tolkien, J. R. R.', 1892, 1973),
          person('Hoffmann, E. T. A.', 1776, 1822),
          person('Huysmans, J.-K.', 1848, 1907),
        ],
        editors: [
          person('Wells, H. G.', 1866, 1946),
          person('Williamson, C. N.', 1859, 1920),
          person('Williamson, A. M.', 1869, 1933),
          person('Tolkien, J. R. R.', 1892, 1973),
          person('Hoffmann, E. T. A.', 1776, 1822),
          person('Huysmans, J.-K.', 1848, 1907),
        ],
        contributors: [
          { ...person('Wells, H. G.', 1866, 1946), role: 'Illustrator' },
          { ...person('Brunet, J. L. (J. Louis)', null, null), role: 'Commentator' },
          { ...person('Tolkien, J. R. R.', 1892, 1973), role: 'Author of introduction' },
          { ...person('Hoffmann, E. T. A.', 1776, 1822), role: 'Illustrator' },
          { ...person('Huysmans, J.-K.', 1848, 1907), role: 'Annotator' },
        ],
        languages: ['de'],
        download_count: 50,
      }),
      fixture(30002, {
        title: 'Faust',
        authors: [person('Goethe, Johann Wolfgang von', 1749, 1832)],
        languages: ['de'],
        download_count: 100,
      }),
      fixture(30003, {
        title: 'Beowulf',
        authors: [person('Anonymous', null, null)],
        languages: ['ang'],
        download_count: 80,
      }),
      fixture(30004, {
        title: 'Old English Homilies',
        authors: [person('Anonymous', null, null)],
        languages: ['ang'],
        download_count: 60,
      }),
      fixture(30005, {
        title: 'The Forme of Cury',
        authors: [person('Pegge, Samuel', 1704, 1796)],
        languages: ['enm'],
        download_count: 40,
      }),
    ]);
  });

  it('matches every #102 separated-initial query and preserves #94/#95 forms across all five word filters', async () => {
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { query: 'C. N. & A. M. Williamson' })),
    ).toEqual([10410, 11016]);
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, {
          query: 'C. N. Williamson, A. M. Williamson',
        }),
      ),
    ).toEqual([10410, 11016]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { query: 'C. N. , A. M. Williamson' })),
    ).toEqual([10410, 11016]);
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, {
          query: 'Jubilation, U.S.A. G. L. Vandenburg',
        }),
      ),
    ).toEqual([22589]);
    expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: 'G. L. U.S.A.' }))).toEqual(
      [22589],
    );
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, {
          query: 'The Fife and Forfar Yeomanry, and 14th (F. & F. Yeo.) Battn. R.H. 1914-1919',
        }),
      ),
    ).toEqual([18468]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { author: 'Brunet, J. L. (J. Louis)' })),
    ).toEqual([13219]);
    const saltbush = await runToolContract(gutenbergSearchBooks, {
      query: '"Saltbush Bill, J. P." A. B. Paterson',
    });
    expect(bookIds(saltbush)).toEqual([1317]);
    expect(contentText(saltbush)).toContain('[1317]');
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, {
          query:
            '"The War Service of the 1/4 Royal Berkshire Regiment (T. F.)" C. R. M. F. Cruttwell',
        }),
      ),
    ).toEqual([22028]);

    // #102 boundary rules work across translator, editor, and contributor filters too.
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, { translator: 'Brunet, J. L. (J. Louis)' }),
      ),
    ).toEqual([30001]);
    expect(
      bookIds(await runToolContract(gutenbergSearchBooks, { editor: 'C. N. & A. M. Williamson' })),
    ).toEqual([30001]);
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, { contributor: 'Brunet, J. L. (J. Louis)' }),
      ),
    ).toEqual([30001]);

    // #94/#95 forms stay intact across query and all four person word filters.
    for (const q of ['S.O.S.', 'S. O. S.', 'D.D.', 'D. D.']) {
      expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: q }))).toEqual([30001]);
    }
    for (const q of ['U.S.A.', 'U. S. A.']) {
      expect(bookIds(await runToolContract(gutenbergSearchBooks, { query: q }))).toEqual([
        30001, 22589,
      ]);
    }
    for (const filter of ['query', 'author', 'contributor', 'translator', 'editor'] as const) {
      for (const form of [
        'H.G. Wells',
        'H.G.Wells',
        'H. G. Wells',
        '(H. G. Wells)',
        'J.R.R. Tolkien',
        'E.T.A. Hoffmann',
        'J.-K. Huysmans',
      ]) {
        expect(bookIds(await runToolContract(gutenbergSearchBooks, { [filter]: form }))).toEqual([
          30001,
        ]);
      }
    }

    // Combined: #80 blank sort + #104 language alias + #102 quoted initials + #95 retry punctuation.
    const combined = await runToolContract(
      gutenbergSearchBooks,
      rawArgs({
        query: '“Saltbush Bill, J. P.” A. B. Paterson?',
        sort: '',
        language: 'en',
        limit: 5,
      }),
    );
    expect(combined.isError).toBeFalsy();
    expect(bookIds(combined)).toEqual([1317]);
    expect(combined.structuredContent).toMatchObject({
      effectiveCriteria: {
        query: '“Saltbush Bill, J. P.” A. B. Paterson',
        languages: ['en'],
        sort: 'popular',
        page: 1,
      },
    });
    expect(noticeOf(combined)).toContain("?, !, and '");
    expect(http.calls).toHaveLength(0);

    // Phase 4 fix-round regressions: bare dash/accent separators survive normalizeSearchParams()
    // into mirror matching across all five word filters, and #95 sentence-punctuation retries
    // preserve initial-run boundaries and balanced outer delimiters.
    for (const separator of ['-', '—', '–', '--', '\u0301']) {
      expect(
        bookIds(
          await runToolContract(gutenbergSearchBooks, {
            query: `C. N. ${separator} A. M. Williamson`,
          }),
        ),
      ).toEqual([10410, 11016]);
      expect(
        bookIds(
          await runToolContract(gutenbergSearchBooks, {
            editor: `C. N. ${separator} A. M. Williamson`,
          }),
        ),
      ).toEqual([30001]);
    }
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, {
          query: 'Saltbush Bill, J. P. — A. B. Paterson',
        }),
      ),
    ).toEqual([1317]);
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, {
          author: 'Brunet, J. L. — J. Louis',
        }),
      ),
    ).toEqual([13219]);
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, {
          translator: 'Brunet, J. L. — J. Louis',
        }),
      ),
    ).toEqual([30001]);
    expect(
      bookIds(
        await runToolContract(gutenbergSearchBooks, {
          contributor: 'Brunet, J. L. — J. Louis',
        }),
      ),
    ).toEqual([30001]);

    // #95 retries keep punctuation boundaries intact and echo balanced outer quotes/parens.
    const singleQuoted = await runToolContract(gutenbergSearchBooks, {
      query: "'Saltbush Bill, J. P.' A. B. Paterson",
    });
    expect(bookIds(singleQuoted)).toEqual([1317]);
    expect(noticeOf(singleQuoted)).toContain("?, !, and '");

    const bangQuoted = await runToolContract(gutenbergSearchBooks, {
      query: '"Saltbush Bill, J. P.!" A. B. Paterson',
    });
    expect(bookIds(bangQuoted)).toEqual([1317]);
    expect(bangQuoted.structuredContent).toMatchObject({
      effectiveCriteria: { query: '"Saltbush Bill, J. P." A. B. Paterson' },
    });

    const queryMark = await runToolContract(gutenbergSearchBooks, {
      query: 'Saltbush Bill, J. P.? A. B. Paterson',
    });
    expect(bookIds(queryMark)).toEqual([1317]);

    const cruttwellQuoted = await runToolContract(gutenbergSearchBooks, {
      query: "'The War Service of the 1/4 Royal Berkshire Regiment (T. F.)' C. R. M. F. Cruttwell",
    });
    expect(bookIds(cruttwellQuoted)).toEqual([22028]);
    expect(cruttwellQuoted.structuredContent).toMatchObject({
      effectiveCriteria: {
        query: 'The War Service of the 1/4 Royal Berkshire Regiment (T. F.) C. R. M. F. Cruttwell',
      },
    });

    const cruttwellBang = await runToolContract(gutenbergSearchBooks, {
      query: '(T. F.)! C. R. M. F. Cruttwell',
    });
    expect(bookIds(cruttwellBang)).toEqual([22028]);
    expect(cruttwellBang.structuredContent).toMatchObject({
      effectiveCriteria: { query: '(T. F.) C. R. M. F. Cruttwell' },
    });

    for (const sep of ['!', '?']) {
      expect(
        bookIds(
          await runToolContract(gutenbergSearchBooks, {
            query: `C. N. ${sep} A. M. Williamson`,
          }),
        ),
      ).toEqual([10410, 11016]);
    }

    // Combined dash separator + sentence-punctuation retry.
    const dashRetry = await runToolContract(gutenbergSearchBooks, {
      query: 'C. N. — A. M. Williamson?',
    });
    expect(bookIds(dashRetry)).toEqual([10410, 11016]);
    expect(noticeOf(dashRetry)).toContain("?, !, and '");
  });

  it('aliases language to languages on both discovery tools across mirror and live paths without extra requests (#104)', async () => {
    const searchScalar = await runToolContract(
      gutenbergSearchBooks,
      rawArgs({ query: 'faust', language: 'de' }),
    );
    expect(searchScalar.isError).toBeFalsy();
    expect(bookIds(searchScalar)).toEqual([30002]);
    expect(searchScalar.structuredContent).toMatchObject({
      effectiveCriteria: { query: 'faust', languages: ['de'], sort: 'popular', page: 1 },
    });
    expect(contentText(searchScalar)).toContain('"languages":["de"]');

    const searchArray = await runToolContract(
      gutenbergSearchBooks,
      rawArgs({ language: ['de', 'fr'], ids: [10410, 13219, 30001, 30002] }),
    );
    expect(bookIds(searchArray)).toEqual([30002, 30001, 13219]);
    expect(searchArray.structuredContent).toMatchObject({
      effectiveCriteria: { languages: ['de', 'fr'] },
    });

    for (const key of ['Language', 'LANGUAGE'] as const) {
      const searchCase = await runToolContract(
        gutenbergSearchBooks,
        rawArgs({ query: 'faust', [key]: 'de' }),
      );
      expect(searchCase.isError).toBeFalsy();
      expect(bookIds(searchCase)).toEqual([30002]);
    }

    const searchBlank = await runToolContract(
      gutenbergSearchBooks,
      rawArgs({ query: 'faust', language: '' }),
    );
    expect(searchBlank.isError).toBeFalsy();
    expect(bookIds(searchBlank)).toEqual([30002]);
    expect(
      (searchBlank.structuredContent as { effectiveCriteria: { languages?: unknown } })
        .effectiveCriteria.languages,
    ).toBeUndefined();
    expect(contentText(searchBlank)).not.toContain('"languages"');

    // Three-letter codes: valid catalog code preserved, "eng" emits the "en" notice.
    const searchEnm = await runToolContract(gutenbergSearchBooks, rawArgs({ language: 'enm' }));
    expect(bookIds(searchEnm)).toEqual([30005]);
    const searchEng = await runToolContract(gutenbergSearchBooks, rawArgs({ language: 'eng' }));
    expect(searchEng.isError).toBeFalsy();
    expect(bookIds(searchEng)).toEqual([]);
    expect(noticeOf(searchEng)).toContain(
      'Language codes match exactly: English is "en", not "eng".',
    );
    expect(contentText(searchEng)).toContain('English is "en", not "eng".');

    // Browse emits canonical `languages` in continuation.arguments, never `language`.
    const browseAng = await runToolContract(
      gutenbergBrowsePopular,
      rawArgs({ language: 'ang', limit: 1 }),
    );
    expect(browseAng.isError).toBeFalsy();
    expect(bookIds(browseAng)).toEqual([30003]);
    expect(browseAng.structuredContent).toMatchObject({
      effectiveCriteria: { languages: ['ang'], sort: 'popular', page: 1 },
      continuation: {
        tool: 'gutenberg_search_books',
        arguments: { languages: ['ang'], sort: 'popular', page: 2, limit: 1 },
      },
    });
    expect(contentText(browseAng)).toContain('"languages":["ang"]');
    expect(contentText(browseAng)).not.toContain('"language":');
    const contArgs = (
      browseAng.structuredContent as { continuation: { arguments: Record<string, unknown> } }
    ).continuation.arguments;
    expect(bookIds(await runToolContract(gutenbergSearchBooks, contArgs))).toEqual([30004]);

    const browseEng = await runToolContract(gutenbergBrowsePopular, rawArgs({ language: 'eng' }));
    expect(browseEng.isError).toBeFalsy();
    expect(noticeOf(browseEng)).toContain(
      'Language codes match exactly: English is "en", not "eng".',
    );

    // Invalid language forms and conflicts fail with -32602 and zero upstream requests.
    for (const tool of [gutenbergSearchBooks, gutenbergBrowsePopular]) {
      const tooLong = await runToolContract(tool, rawArgs({ language: ['english'] }));
      expect(tooLong.isError).toBe(true);
      expect(tooLong.structuredContent).toMatchObject({
        error: { code: -32602, data: { reason: 'invalid_arguments' } },
      });
      expect(contentText(tooLong)).toContain(LANGUAGE_CODE_MESSAGE);

      for (const bad of ['de,fr', 'english', '  ']) {
        const invalid = await runToolContract(tool, rawArgs({ language: bad }));
        expect(invalid.isError).toBe(true);
        expect(invalid.structuredContent).toMatchObject({
          error: { code: -32602, data: { reason: 'invalid_arguments' } },
        });
      }

      for (const aliasKey of ['language', 'Language'] as const) {
        const conflict = await runToolContract(
          tool,
          rawArgs({ [aliasKey]: 'de', languages: ['fr'] }),
        );
        expect(conflict.isError).toBe(true);
        expect(conflict.structuredContent).toMatchObject({
          error: {
            code: -32602,
            message: expect.stringContaining(`Unrecognized key: "${aliasKey}"`),
            data: {
              reason: 'invalid_arguments',
              recovery: {
                hint: expect.stringContaining(
                  `${aliasKey} is an alias of languages; send one of them, not both.`,
                ),
              },
            },
          },
        });
        expect(contentText(conflict)).toContain(
          `${aliasKey} is an alias of languages; send one of them, not both.`,
        );
      }
    }
    expect(http.calls).toHaveLength(0);

    // Live fallback forwards aliased language in exactly one upstream request on both tools.
    vi.spyOn(mirror, 'ready').mockResolvedValue(false);
    answerLive([{ ...liveRecord, id: 30002, title: 'Faust', languages: ['de'] }]);
    const liveSearch = await runToolContract(
      gutenbergSearchBooks,
      rawArgs({ query: 'faust', language: 'DE' }),
    );
    expect(liveSearch.isError).toBeFalsy();
    expect(bookIds(liveSearch)).toEqual([30002]);
    expect(http.calls).toHaveLength(1);
    expect(new URL(http.calls[0]!.request.url).searchParams.get('languages')).toBe('de');

    const liveBrowse = await runToolContract(
      gutenbergBrowsePopular,
      rawArgs({ language: 'DE', limit: 1 }),
    );
    expect(liveBrowse.isError).toBeFalsy();
    expect(bookIds(liveBrowse)).toEqual([30002]);
    expect(http.calls).toHaveLength(2);
    expect(new URL(http.calls[1]!.request.url).searchParams.get('languages')).toBe('de');
  });
});
