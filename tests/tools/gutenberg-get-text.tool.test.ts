/**
 * @fileoverview Tests for the gutenberg_get_text tool — handler logic, chunking, and
 * boilerplate-stripping behavior from the GutenbergTextService pipeline.
 * @module tests/tools/gutenberg-get-text.tool.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  createInMemoryStorage,
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import * as fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gutenbergGetText } from '@/mcp-server/tools/definitions/gutenberg-get-text.tool.js';
import { GutenbergTextService } from '@/services/gutenberg-text/gutenberg-text-service.js';
import type { CachedText, PassageOptions } from '@/services/gutenberg-text/types.js';
import type { Book } from '@/services/gutendex/types.js';
import {
  ACTIVE_MARKDOWN,
  contentText,
  hostileLine,
  PROPERTY_RUNS,
  readBack,
} from './markdown-read-back.js';

// ── Service mocks ────────────────────────────────────────────────────────────

vi.mock('@/services/gutendex/gutendex-service.js', () => ({
  getGutendexService: vi.fn(() => mockGutendexService),
}));

vi.mock('@/services/gutenberg-text/gutenberg-text-service.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/services/gutenberg-text/gutenberg-text-service.js')>();
  return {
    ...original, // keep GutenbergTextService class so we can use its real chunkText
    getGutenbergTextService: vi.fn(() => mockTextService),
  };
});

const mockGutendexService = { getBook: vi.fn() };
const mockTextService = { fetchAndCacheText: vi.fn(), chunkText: vi.fn(), findPassage: vi.fn() };

// ── Shared fixtures ──────────────────────────────────────────────────────────

const textBook = {
  id: 84,
  title: 'Frankenstein',
  authors: [
    {
      name: 'Shelley, Mary Wollstonecraft',
      birth_year: 1797,
      death_year: 1851,
      aliases: null,
      webpage: null,
    },
  ],
  translators: [],
  editors: [],
  subjects: ['Horror tales'],
  bookshelves: [],
  languages: ['en'],
  copyright: false,
  media_type: 'Text',
  download_count: 45000,
  summary: null,
  summaries: [],
  files: null,
  formats: {
    'text/plain; charset=utf-8': 'https://www.gutenberg.org/ebooks/84.txt.utf-8',
  },
  has_plain_text: true,
  is_readable: true,
  source_notes: null,
  alternative_titles: null,
  contributors: null,
  contents: null,
  edition: null,
  release_date: null,
  series: null,
  source_imprint: null,
  reading_ease: null,
  lcc: null,
};

const audioBook = {
  ...textBook,
  id: 55555,
  title: 'An Audio Recording',
  media_type: 'Sound',
  formats: { 'audio/mpeg': 'https://www.gutenberg.org/ebooks/55555.mp3' },
  has_plain_text: false,
};

const LITERARY_TEXT =
  'Chapter 1. You will rejoice to hear that no disaster has accompanied\n\nthe commencement of an enterprise which you have regarded with such evil\n\npresentiments.';

const cachedText: CachedText = {
  text: LITERARY_TEXT,
  sourceFormat: 'text/plain; charset=utf-8',
  title: 'Frankenstein',
  textUpdated: null,
};

/** The one app setting the text service reads. */
const appConfig = { storage: { providerType: 'in-memory' } };

/** The real service class, so chunking and matching run unmocked. */
function realTextService(): GutenbergTextService {
  return new (
    GutenbergTextService as unknown as new (
      _c: unknown,
      _s: unknown,
      _sc: unknown,
    ) => GutenbergTextService
  )(appConfig, null, {
    gutenbergTextBaseUrl: 'https://gutenberg.pglaf.org',
    gutendexBaseUrl: 'https://gutendex.com/books/',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // Default: real chunkText and findPassage logic from the service class
  mockTextService.chunkText.mockImplementation(
    (cached: CachedText, offset: number, limit: number, matchLength?: number) =>
      realTextService().chunkText(cached, offset, limit, matchLength),
  );
  mockTextService.findPassage.mockImplementation(
    (cached: CachedText, find: string, from: number, options?: PassageOptions) =>
      realTextService().findPassage(cached, find, from, options),
  );
});

// ── Happy path ───────────────────────────────────────────────────────────────

describe('gutenbergGetText — happy path', () => {
  it.each(['StillImage', 'Text'])(
    'still attempts supported formats on an ineligible %s record',
    async (media_type) => {
      mockGutendexService.getBook.mockResolvedValue({
        ...textBook,
        media_type,
        is_readable: false,
      });
      mockTextService.fetchAndCacheText.mockResolvedValue(cachedText);
      const result = await runToolContract(gutenbergGetText, { id: 84 });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ text: LITERARY_TEXT });
      expect(contentText(result)).toContain('Chapter 1.');
      expect(mockTextService.fetchAndCacheText).toHaveBeenCalledOnce();
    },
  );
  it('uses the normalized catalog title for title and provenance even with an older cached text title', async () => {
    mockGutendexService.getBook.mockResolvedValue({
      ...textBook,
      title: 'Peter Pan: [Peter and Wendy]',
    });
    mockTextService.fetchAndCacheText.mockImplementation(
      async (book: Book, id: number, ctx: Context) => {
        await ctx.state.set(`gutenberg/text/v7/${id}`, {
          ...cachedText,
          title: 'Peter Pan : $b [Peter and Wendy]',
        });
        return realTextService().fetchAndCacheText(book, id, ctx);
      },
    );
    const result = await runToolContract(gutenbergGetText, { id: 84 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      title: 'Peter Pan: [Peter and Wendy]',
      text: LITERARY_TEXT,
      provenance:
        'Project Gutenberg eBook #84: Peter Pan: [Peter and Wendy] — https://www.gutenberg.org/ebooks/84 — License: www.gutenberg.org/license',
    });
    const rendered = readBack(contentText(result)).text;
    expect(rendered).toContain('Peter Pan: [Peter and Wendy]');
    expect(rendered).not.toContain('$b');
  });
  it('threads one absolute allowance through catalog resolution and text retrieval', async () => {
    vi.useFakeTimers();
    try {
      const deadlineAtMs = Date.now() + 50_000;
      mockGutendexService.getBook.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 14000));
        return textBook;
      });
      mockTextService.fetchAndCacheText.mockResolvedValue(cachedText);
      const ctx = createMockContext({ errors: gutenbergGetText.errors });
      const pending = gutenbergGetText.handler(gutenbergGetText.input.parse({ id: 84 }), ctx);
      await vi.advanceTimersByTimeAsync(14000);
      await pending;
      expect(mockGutendexService.getBook).toHaveBeenCalledWith(84, ctx, deadlineAtMs);
      expect(mockTextService.fetchAndCacheText).toHaveBeenCalledWith(
        textBook,
        84,
        ctx,
        deadlineAtMs,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders literal book text in a collision-safe fence without changing offsets or structured text', async () => {
    const literary = '<em> *asterisks* _underscores_\n```\n``````\nend';
    mockGutendexService.getBook.mockResolvedValue(textBook);
    mockTextService.fetchAndCacheText.mockResolvedValue({ ...cachedText, text: literary });
    const result = await runToolContract(gutenbergGetText, { id: 84 });
    expect(result.structuredContent).toMatchObject({
      text: literary,
      offset: 0,
      length: literary.length,
    });
    const rendered = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(rendered).toContain(`\n\`\`\`\`\`\`\`text\n${literary}\n\`\`\`\`\`\`\`\n`);
  });
  it.each([50000, 50001, 1_000_000])(
    'caps a requested %i characters on both surfaces',
    async (limit) => {
      mockGutendexService.getBook.mockResolvedValue(textBook);
      mockTextService.fetchAndCacheText.mockResolvedValue({
        ...cachedText,
        text: 'x'.repeat(100001),
      });
      const result = await runToolContract(gutenbergGetText, { id: 84, limit });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        requestedLimit: limit,
        appliedLimit: 50000,
        length: 50000,
        hasMore: true,
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain(`Requested limit: ${limit.toLocaleString()}`);
      expect(text).toContain('Applied limit: 50,000');
      expect(text).toContain('offset=50000');
      expect(mockTextService.chunkText).toHaveBeenCalledWith(expect.anything(), 0, 50000);
    },
  );

  it('does not claim remaining text merely because the requested limit was clamped', async () => {
    mockGutendexService.getBook.mockResolvedValue(textBook);
    mockTextService.fetchAndCacheText.mockResolvedValue(cachedText);
    const result = await runToolContract(gutenbergGetText, { id: 84, limit: 50001 });
    expect(result.structuredContent).toMatchObject({
      hasMore: false,
      remainingChars: 0,
      requestedLimit: 50001,
      appliedLimit: 50000,
    });
  });

  it.each([0, -1, 1.5, Infinity, NaN])(
    'rejects invalid limit %s before fetching',
    async (limit) => {
      const result = await runToolContract(gutenbergGetText, { id: 84, limit });
      expect(result.isError).toBe(true);
      expect(mockGutendexService.getBook).not.toHaveBeenCalled();
    },
  );

  it('returns the first chunk with correct metadata', async () => {
    mockGutendexService.getBook.mockResolvedValue(textBook);
    mockTextService.fetchAndCacheText.mockResolvedValue(cachedText);

    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const input = gutenbergGetText.input.parse({ id: 84, offset: 0, limit: 50000 });
    const result = await gutenbergGetText.handler(input, ctx);

    expect(result.id).toBe(84);
    expect(result.title).toBe('Frankenstein');
    expect(result.text).toBe(LITERARY_TEXT);
    expect(result.offset).toBe(0);
    expect(result.totalChars).toBe(LITERARY_TEXT.length);
    expect(result.hasMore).toBe(false);
    expect(result.remainingChars).toBe(0);
    expect(result.provenance).toContain('84');
    expect(result.provenance).toContain('Frankenstein');
    expect(result.provenance).toContain('gutenberg.org/ebooks/84');
    expect(result.sourceFormat).toBe('text/plain; charset=utf-8');
  });

  it('applies defaults: offset=0, limit=20000', async () => {
    mockGutendexService.getBook.mockResolvedValue(textBook);
    mockTextService.fetchAndCacheText.mockResolvedValue(cachedText);
    const input = gutenbergGetText.input.parse({ id: 84 });

    expect(input.offset).toBe(0);
    expect(input.limit).toBe(20000);
  });
});

// ── Copyright status (#91) ───────────────────────────────────────────────────

describe('gutenbergGetText — copyright status (#91)', () => {
  it.each([
    [false, 'Public Domain (USA)'],
    [true, 'Under Copyright'],
    [null, 'Unknown'],
  ] as const)(
    'reports copyright=%j as %j on both surfaces across ordinary reads, paging, find, and textUpdated states',
    async (copyright, label) => {
      mockGutendexService.getBook.mockResolvedValue({ ...textBook, copyright });
      for (const textUpdated of ['2026-09-01', null] as const) {
        mockTextService.fetchAndCacheText.mockResolvedValue({ ...cachedText, textUpdated });
        for (const args of [{}, { offset: 20, limit: 10 }, { find: 'enterprise' }]) {
          const result = await runToolContract(gutenbergGetText, { id: 84, ...args });
          expect(result.isError).toBeFalsy();
          expect(gutenbergGetText.output.parse(result.structuredContent).copyright).toBe(copyright);
          const rendered = contentText(result);
          const expectedMeta = `Text last updated: ${textUpdated ?? 'Not available'} | Copyright: ${label}`;
          expect(rendered).toContain(expectedMeta);
          expect(readBack(rendered).text).toContain(expectedMeta);
        }
      }
    },
  );

  it('reads copyright from the fresh catalog record on text cache hits without re-fetching text', async () => {
    const storage = createInMemoryStorage();
    const realSvc = new GutenbergTextService(appConfig as never, storage, {
      gutenbergTextBaseUrl: 'https://gutenberg.pglaf.org',
      gutendexBaseUrl: 'https://gutendex.com/books/',
      mirrorPath: ':memory:',
    });
    mockTextService.fetchAndCacheText.mockImplementation(
      async (book: Book, id: number, ctx: Context) => {
        await ctx.state.set(`gutenberg/text/v7/${id}`, cachedText);
        return realSvc.fetchAndCacheText(book, id, ctx);
      },
    );

    mockGutendexService.getBook.mockResolvedValue({ ...textBook, id: 5200, copyright: true });
    const copyrighted = await runToolContract(gutenbergGetText, { id: 5200 });
    expect(gutenbergGetText.output.parse(copyrighted.structuredContent).copyright).toBe(true);
    expect(contentText(copyrighted)).toContain('Copyright: Under Copyright');

    mockGutendexService.getBook.mockResolvedValue({ ...textBook, id: 5200, copyright: false });
    const publicDomain = await runToolContract(gutenbergGetText, { id: 5200 });
    expect(gutenbergGetText.output.parse(publicDomain.structuredContent).copyright).toBe(false);
    expect(contentText(publicDomain)).toContain('Copyright: Public Domain (USA)');
  });
});

// ── Text update date (#81) ───────────────────────────────────────────────────

describe('gutenbergGetText — text update date', () => {
  it.each([
    ['2026-09-01', 'Text last updated: 2026-09-01'],
    [null, 'Text last updated: Not available'],
  ])('carries %j to both surfaces on every chunk', async (textUpdated, line) => {
    mockGutendexService.getBook.mockResolvedValue({ ...textBook, release_date: '1998-06-01' });
    mockTextService.fetchAndCacheText.mockResolvedValue({ ...cachedText, textUpdated });
    for (const args of [{}, { offset: 20, limit: 10 }, { find: 'enterprise' }]) {
      const result = await runToolContract(gutenbergGetText, { id: 84, ...args });
      expect(gutenbergGetText.output.parse(result.structuredContent).textUpdated).toBe(textUpdated);
      expect(contentText(result)).toContain(line);
    }
  });
});

// ── Offset/limit chunking ────────────────────────────────────────────────────

describe('gutenbergGetText — offset/limit chunking', () => {
  const LONG_TEXT = `${'AAAA'.repeat(100)}\n\n${'BBBB'.repeat(100)}\n\n${'CCCC'.repeat(100)}`;
  const longCached: CachedText = {
    text: LONG_TEXT,
    sourceFormat: 'text/plain; charset=utf-8',
    title: 'Long Book',
    textUpdated: null,
  };
  const longBook = { ...textBook, title: 'Long Book' };

  beforeEach(() => {
    mockGutendexService.getBook.mockResolvedValue(longBook);
    mockTextService.fetchAndCacheText.mockResolvedValue(longCached);
  });

  it('first chunk: offset=0, length ≤ limit, hasMore=true when text is long', async () => {
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const input = gutenbergGetText.input.parse({ id: 84, offset: 0, limit: 200 });
    const result = await gutenbergGetText.handler(input, ctx);

    expect(result.offset).toBe(0);
    expect(result.length).toBeGreaterThan(0);
    expect(result.length).toBeLessThanOrEqual(200);
    expect(result.totalChars).toBe(LONG_TEXT.length);
    expect(result.hasMore).toBe(true);
    expect(result.remainingChars).toBeGreaterThan(0);
    expect(result.remainingChars).toBe(result.totalChars - result.offset - result.length);
  });

  it('subsequent chunk: offset > 0 returns the next slice', async () => {
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const input1 = gutenbergGetText.input.parse({ id: 84, offset: 0, limit: 200 });
    const result1 = await gutenbergGetText.handler(input1, ctx);

    const ctx2 = createMockContext({ errors: gutenbergGetText.errors });
    const nextOffset = result1.offset + result1.length;
    const input2 = gutenbergGetText.input.parse({ id: 84, offset: nextOffset, limit: 200 });
    const result2 = await gutenbergGetText.handler(input2, ctx2);

    // Second chunk starts at the correct offset
    expect(result2.offset).toBe(nextOffset);
    // offset advances with each chunk
    expect(result2.offset).toBeGreaterThan(result1.offset);
    // Both chunks together cover the right amount of text
    expect(result1.length + result2.length).toBeLessThanOrEqual(400);
  });

  it('last chunk: hasMore=false, remainingChars=0 at end of book', async () => {
    const total = LONG_TEXT.length;
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    // Offset near the end — limit large enough to reach end
    const input = gutenbergGetText.input.parse({ id: 84, offset: total - 50, limit: 100 });
    const result = await gutenbergGetText.handler(input, ctx);

    expect(result.hasMore).toBe(false);
    expect(result.remainingChars).toBe(0);
    expect(result.offset + result.length).toBe(total);
  });

  it('reports "N more remaining" signal correctly: remainingChars = totalChars - offset - length', async () => {
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const input = gutenbergGetText.input.parse({ id: 84, offset: 0, limit: 200 });
    const result = await gutenbergGetText.handler(input, ctx);

    expect(result.remainingChars).toBe(result.totalChars - result.offset - result.length);
    expect(result.length).toBe(result.text.length);
  });

  it('soft paragraph-boundary trim: actual length may be slightly less than limit', async () => {
    // Construct text where a \n\n exists 100 chars before the limit (500-char backtrack zone)
    const para1 = 'A'.repeat(100);
    const para2 = 'B'.repeat(600); // long second paragraph
    const bigText = `${para1}\n\n${para2}`;
    const bigCached: CachedText = {
      text: bigText,
      sourceFormat: 'text/plain; charset=utf-8',
      title: 'Big',
      textUpdated: null,
    };
    mockTextService.fetchAndCacheText.mockResolvedValue(bigCached);

    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    // limit=500 lands inside para2; the \n\n at offset 100 is within the 500-char backtrack
    const input = gutenbergGetText.input.parse({ id: 84, offset: 0, limit: 500 });
    const result = await gutenbergGetText.handler(input, ctx);

    // Result must be ≤ 500 chars
    expect(result.length).toBeLessThanOrEqual(500);
    // And the chunk should end at the paragraph break — text ends with "AA..A\n\n"
    expect(result.text).toContain('\n\n');
  });
});

// ── Locating a passage with find (#35) ───────────────────────────────────────

describe('gutenbergGetText — find', () => {
  const OPENING =
    'Well, Prince, so Genoa and Lucca are now just family estates of the\nBuonapartes.';
  const PASSAGE_BOOK = [
    'CHAPTER I',
    '',
    OPENING,
    '',
    'I’m afraid of it, she said. I’m afraid of everything.',
    '',
    'He thought of the abc of it, and of Catherine.',
    '',
    'I’m afraid.',
  ].join('\n');
  const SENTINEL = 'an absent passage nobody wrote';

  const passageCache: CachedText = {
    text: PASSAGE_BOOK,
    sourceFormat: 'text/plain; charset=utf-8',
    title: 'Frankenstein',
    textUpdated: null,
  };

  const wire = (result: { content?: unknown }) => JSON.stringify(result.content);

  beforeEach(() => {
    mockGutendexService.getBook.mockResolvedValue(textBook);
    mockTextService.fetchAndCacheText.mockResolvedValue(passageCache);
  });

  it('starts the chunk at the first occurrence and reports match on both surfaces', async () => {
    const offset = PASSAGE_BOOK.indexOf(OPENING);
    const find = 'Well, Prince, so Genoa and Lucca are now just family estates of the Buonapartes';

    const result = await runToolContract(gutenbergGetText, { id: 84, find });

    expect(result.structuredContent).toMatchObject({
      match: { offset, length: find.length, laterMatches: 0 },
      offset,
      totalChars: PASSAGE_BOOK.length,
      remainingChars: 0,
      hasMore: false,
      text: PASSAGE_BOOK.slice(offset),
    });
    expect(wire(result)).toContain(`**Match:** offset ${offset} | length ${find.length} | 0 later`);
  });

  it.each(['WELL, PRINCE', '  well,\n\tprince ', 'well,   PRINCE'])(
    'folds case and whitespace in %j',
    async (find) => {
      const result = await runToolContract(gutenbergGetText, { id: 84, find });
      expect(result.structuredContent).toMatchObject({
        match: { offset: PASSAGE_BOOK.indexOf(OPENING), length: 12, laterMatches: 0 },
      });
    },
  );

  it('walks every occurrence with offset = match.offset + match.length', async () => {
    const find = "I'm afraid";
    const seen: { laterMatches: number; offset: number }[] = [];
    let offset = 0;
    for (let call = 0; call < 3; call++) {
      const result = await runToolContract(gutenbergGetText, { id: 84, find, offset });
      const { match } = result.structuredContent as {
        match: { laterMatches: number; length: number; offset: number };
      };
      seen.push({ offset: match.offset, laterMatches: match.laterMatches });
      offset = match.offset + match.length;
    }
    const first = PASSAGE_BOOK.indexOf('I’m afraid');
    const second = PASSAGE_BOOK.indexOf('I’m afraid', first + 1);
    const third = PASSAGE_BOOK.lastIndexOf('I’m afraid');
    expect(seen).toEqual([
      { offset: first, laterMatches: 2 },
      { offset: second, laterMatches: 1 },
      { offset: third, laterMatches: 0 },
    ]);
  });

  it('counts a match in front matter as an ordinary match', async () => {
    const result = await runToolContract(gutenbergGetText, { id: 84, find: 'chapter i' });
    expect(result.structuredContent).toMatchObject({ match: { offset: 0, laterMatches: 0 } });
  });

  it('pages non-overlapping offsets by the final listed match’s stored width', async () => {
    const text = `${'a a|'.repeat(99)}a   a a|a a`;
    mockTextService.fetchAndCacheText.mockResolvedValue({ ...passageCache, text });
    const args = { id: 84, find: 'a a', all_matches: true, limit: 1 };
    const offsets = Array.from({ length: 100 }, (_, index) => index * 4);
    const first = await runToolContract(gutenbergGetText, args);
    const { match } = gutenbergGetText.output.parse(first.structuredContent);
    expect(match).toEqual({
      offset: 0,
      length: 3,
      laterMatches: 100,
      offsets,
      contexts: expect.any(Array),
      offsetsTruncated: true,
      nextOffset: 401,
    });
    expect(match?.contexts).toHaveLength(100);
    expect(first.structuredContent).toMatchObject({ text: 'a', length: 1 });
    expect(contentText(first)).toContain(`Offsets: [${offsets.join(', ')}]`);
    expect(contentText(first)).toContain('Offsets truncated: true | Next offset: 401');
    expect(contentText(first)).toContain('offset=401 for the next match page');
    expect(contentText(first)).toContain('offset=1, and no find to read the next chunk');

    const second = await runToolContract(gutenbergGetText, { ...args, offset: match?.nextOffset });
    expect(gutenbergGetText.output.parse(second.structuredContent).match).toEqual({
      offset: 404,
      length: 3,
      laterMatches: 0,
      offsets: [404],
      contexts: expect.any(Array),
      offsetsTruncated: false,
    });
    expect(contentText(second)).toContain('Offsets: [404] | Offsets truncated: false');
    expect(contentText(second)).not.toContain('next match page');
  });

  it('returns an untruncated list at exactly 100 matches', async () => {
    mockTextService.fetchAndCacheText.mockResolvedValue({ ...passageCache, text: 'a'.repeat(200) });
    const result = await runToolContract(gutenbergGetText, {
      id: 84,
      find: 'aa',
      all_matches: true,
      limit: 1,
    });
    const parsed = gutenbergGetText.output.parse(result.structuredContent).match;
    expect(parsed).toEqual({
      offset: 0,
      length: 2,
      laterMatches: 99,
      offsets: Array.from({ length: 100 }, (_, index) => index * 2),
      contexts: expect.any(Array),
      offsetsTruncated: false,
    });
    expect(parsed?.contexts).toHaveLength(100);
    expect(contentText(result)).not.toContain('next occurrence');
  });

  it('renders match.contexts in a collision-safe fenced block beside offsets (#98)', async () => {
    const text = ' Chapter 1\n Chapter 10\n````\nChapter 1\n';
    mockTextService.fetchAndCacheText.mockResolvedValue({ ...passageCache, text });
    const result = await runToolContract(gutenbergGetText, {
      id: 84,
      find: 'chapter 1',
      all_matches: true,
      limit: 1,
    });
    const parsed = gutenbergGetText.output.parse(result.structuredContent);
    expect(parsed.match?.offsets).toEqual([1, 12, 28]);
    expect(parsed.match?.contexts).toEqual([' Chapter 1', ' Chapter 10', 'Chapter 1']);
    const blocks = readBack(contentText(result)).blocks;
    expect(blocks).toContainEqual({
      container: undefined,
      kind: 'code',
      text: '1:  Chapter 1\n12:  Chapter 10\n28: Chapter 1',
    });

    // Collision-safe fence when a context itself contains backtick runs.
    const fenced = '```chapter 1```';
    mockTextService.fetchAndCacheText.mockResolvedValue({ ...passageCache, text: fenced });
    const fencedRes = await runToolContract(gutenbergGetText, {
      id: 84,
      find: 'chapter 1',
      all_matches: true,
      limit: 1,
    });
    expect(readBack(contentText(fencedRes)).blocks).toContainEqual({
      container: undefined,
      kind: 'code',
      text: `3: ${fenced}`,
    });
  });

  it('leaves ordinary reads and single-match responses intact when paging is inactive', async () => {
    const args = { id: 84, find: 'Prince' };
    const ordinary = await runToolContract(gutenbergGetText, args);
    expect(await runToolContract(gutenbergGetText, { ...args, all_matches: false })).toEqual(
      ordinary,
    );
    const blank = await runToolContract(gutenbergGetText, { id: 84, find: ' ', all_matches: true });
    expect(blank.isError).toBeFalsy();
    expect(blank.structuredContent).not.toHaveProperty('match');
  });

  it.each([
    [{ find: SENTINEL, all_matches: true }, 'passage_not_found'],
    [{ find: 'Prince', all_matches: true, offset: PASSAGE_BOOK.length }, 'offset_out_of_range'],
  ] as const)('keeps the error contract for match paging with %j', async (args, reason) => {
    const result = await runToolContract(gutenbergGetText, { id: 84, ...args });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { data: { reason } } });
    expect(contentText(result)).toContain(reason);
  });

  it('rejects a numeric all_matches value at the input boundary', () => {
    const result = gutenbergGetText.input.safeParse({ id: 84, find: 'Prince', all_matches: 2 });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toMatchObject([{ code: 'invalid_type', path: ['all_matches'] }]);
  });

  it.each(['', '   ', ' \n\t\xa0'])('reads as usual for the blank find %j', async (find) => {
    const ordinary = await runToolContract(gutenbergGetText, { id: 84, offset: 3, limit: 40 });
    const blank = await runToolContract(gutenbergGetText, { id: 84, offset: 3, limit: 40, find });
    expect(blank).toEqual(ordinary);
    expect(blank.structuredContent).not.toHaveProperty('match');
    expect(mockTextService.findPassage).not.toHaveBeenCalled();
  });

  it('applies limit from the match start, below the match length included', async () => {
    const result = await runToolContract(gutenbergGetText, {
      id: 84,
      find: 'Well, Prince',
      limit: 5,
    });
    expect(result.structuredContent).toMatchObject({
      match: { length: 12 },
      text: 'Well,',
      length: 5,
      requestedLimit: 5,
      appliedLimit: 5,
      hasMore: true,
    });
  });

  it('returns a whole match with a paragraph break inside it', async () => {
    const text = `Lead. one\n\ntwo ${'y'.repeat(600)}`;
    mockTextService.fetchAndCacheText.mockResolvedValue({ ...passageCache, text });
    const result = await runToolContract(gutenbergGetText, { id: 84, find: 'one two', limit: 200 });
    expect(result.structuredContent).toMatchObject({
      match: { offset: 6, length: 8, laterMatches: 0 },
      text: text.slice(6, 206),
    });
  });

  it('caps the chunk at 50,000 characters when find matches', async () => {
    const text = `needle${'x'.repeat(60000)}`;
    mockTextService.fetchAndCacheText.mockResolvedValue({ ...passageCache, text });
    const result = await runToolContract(gutenbergGetText, {
      id: 84,
      find: 'needle',
      limit: 60000,
    });
    expect(result.structuredContent).toMatchObject({ length: 50000, appliedLimit: 50000 });
  });

  it('runs offset_out_of_range before the scan, with find and without', async () => {
    const offset = PASSAGE_BOOK.length;
    for (const input of [
      { id: 84, offset },
      { id: 84, offset, find: 'Prince' },
    ]) {
      const result = await runToolContract(gutenbergGetText, input);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'offset_out_of_range' } },
      });
    }
    expect(mockTextService.findPassage).not.toHaveBeenCalled();
  });

  it('reports laterMatches 0 for a match ending the text, and continuing there is out of range', async () => {
    const find = 'afraid.';
    const hit = await runToolContract(gutenbergGetText, { id: 84, find });
    const { match } = hit.structuredContent as { match: { length: number; offset: number } };
    expect(hit.structuredContent).toMatchObject({ match: { laterMatches: 0 }, remainingChars: 0 });
    expect(match.offset + match.length).toBe(PASSAGE_BOOK.length);
    const next = await runToolContract(gutenbergGetText, {
      id: 84,
      find,
      offset: match.offset + match.length,
    });
    expect(next.structuredContent).toMatchObject({
      error: { data: { reason: 'offset_out_of_range' } },
    });
  });

  it('reads on from a match only without find, as its next-chunk line says', async () => {
    const find = 'Well, Prince';
    const hit = await runToolContract(gutenbergGetText, { id: 84, find, limit: 5 });
    const { length, offset } = hit.structuredContent as { length: number; offset: number };
    const next = offset + length;
    expect(wire(hit)).toContain(`offset=${next}, and no find to read the next chunk`);

    const kept = await runToolContract(gutenbergGetText, { id: 84, find, offset: next });
    expect(kept.structuredContent).toMatchObject({
      error: { data: { reason: 'passage_not_found' } },
    });

    const dropped = await runToolContract(gutenbergGetText, { id: 84, offset: next, limit: 7 });
    expect(dropped.structuredContent).toMatchObject({
      offset: next,
      text: PASSAGE_BOOK.slice(next, next + 7),
    });
  });

  it('fails an absent passage as passage_not_found on both surfaces, with no other chunk', async () => {
    const result = await runToolContract(gutenbergGetText, { id: 84, find: SENTINEL });
    const declared = gutenbergGetText.errors?.find((e) => e.reason === 'passage_not_found');
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'passage_not_found', recovery: { hint: declared?.recovery } },
      },
    });
    expect(wire(result)).toContain('Recovery:');
    expect(wire(result)).toContain('whitespace');
    expect(wire(result)).not.toContain('Well, Prince');
    expect(result.structuredContent).not.toHaveProperty('text');
  });

  it('carries the same failure shape as a declared reason raised in the handler', async () => {
    const fails = (input: { find?: string; id: number; offset?: number }) =>
      runToolContract(gutenbergGetText, input).then(
        (r) => (r.structuredContent as { error: { data: object } }).error.data,
      );
    const missing = await fails({ id: 84, find: SENTINEL });
    const pastEnd = await fails({ id: 84, offset: PASSAGE_BOOK.length });
    expect(Object.keys(missing).sort()).toEqual(Object.keys(pastEnd).sort());
  });

  it('treats a dot in find as a literal, though the text holds abc', async () => {
    const result = await runToolContract(gutenbergGetText, { id: 84, find: 'a.c' });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'passage_not_found' } },
    });
  });

  it('finds nothing before offset', async () => {
    const result = await runToolContract(gutenbergGetText, {
      id: 84,
      find: 'Prince',
      offset: PASSAGE_BOOK.indexOf('Prince') + 1,
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'passage_not_found' } },
    });
  });

  it('never echoes find in a result, an error, or a log', async () => {
    const hitContext = createMockContext({ errors: gutenbergGetText.errors });
    const find = 'Well, PRINCE, so GENOA';
    await gutenbergGetText.handler(gutenbergGetText.input.parse({ id: 84, find }), hitContext);
    expect(JSON.stringify((hitContext.log as MockContextLogger).calls)).not.toContain(find);

    const missContext = createMockContext({ errors: gutenbergGetText.errors });
    const failure = await Promise.resolve(
      gutenbergGetText.handler(
        gutenbergGetText.input.parse({ id: 84, find: SENTINEL }),
        missContext,
      ),
    ).catch((e: unknown) => e as McpError);
    expect((failure as McpError).data).toMatchObject({ reason: 'passage_not_found' });
    expect((failure as McpError).message).not.toContain(SENTINEL);
    expect(JSON.stringify((failure as McpError).data)).not.toContain(SENTINEL);
    expect(JSON.stringify((missContext.log as MockContextLogger).calls)).not.toContain(SENTINEL);

    for (const input of [
      { id: 84, find },
      { id: 84, find: SENTINEL },
      { id: 84, find: SENTINEL, offset: PASSAGE_BOOK.length },
      { id: 84, find: SENTINEL, limit: 0 },
    ]) {
      const wholeResult = JSON.stringify(await runToolContract(gutenbergGetText, input));
      expect(wholeResult).not.toContain(input.find);
    }
  });

  it('does not start a scan once the caller has cancelled', async () => {
    const controller = new AbortController();
    mockTextService.fetchAndCacheText.mockImplementation(async () => {
      controller.abort();
      return passageCache;
    });
    const result = await runToolContract(
      gutenbergGetText,
      { id: 84, find: 'Prince' },
      { context: { signal: controller.signal } },
    );
    expect(mockTextService.findPassage).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
  });
});

// ── Whole-word matching (#82) ────────────────────────────────────────────────

describe('gutenbergGetText — whole_words', () => {
  const read = async (text: string, args: object) => {
    mockGutendexService.getBook.mockResolvedValue(textBook);
    mockTextService.fetchAndCacheText.mockResolvedValue({ ...cachedText, text });
    const result = await runToolContract(gutenbergGetText, { id: 84, limit: 1, ...args });
    return { result, content: contentText(result) };
  };

  it('walks whole-word occurrences by the printed next-occurrence line', async () => {
    const text = 'mistaken mist, mists, _mist_ mist2';
    const first = await read(text, { find: 'mist', whole_words: true });
    expect(first.result.structuredContent).toMatchObject({
      offset: 9,
      match: { offset: 9, length: 4, laterMatches: 1, wholeWords: true },
    });
    expect(first.content).toContain('the same find, whole_words=true, and offset=13 for the next');

    const second = await read(text, { find: 'mist', whole_words: true, offset: 13 });
    expect(second.result.structuredContent).toMatchObject({
      match: { offset: 23, length: 4, laterMatches: 0, wholeWords: true },
    });
    expect(second.content).not.toContain('next occurrence');
  });

  it('pages whole-word offsets by the printed next-page line', async () => {
    const text = 'mists mist '.repeat(101);
    const args = { find: 'mist', all_matches: true, whole_words: true };
    const first = await read(text, args);
    const offsets = Array.from({ length: 101 }, (_, index) => index * 11 + 6);
    expect(first.result.structuredContent).toMatchObject({
      match: { offsets: offsets.slice(0, 100), laterMatches: 100, nextOffset: 1099 },
    });
    expect(first.content).toContain(
      'the same find, whole_words=true, all_matches=true, and offset=1099 for the next match page',
    );

    const second = await read(text, { ...args, offset: 1099 });
    expect(second.result.structuredContent).toMatchObject({
      match: { offsets: [1106], laterMatches: 0, offsetsTruncated: false, wholeWords: true },
    });
  });

  it('fails a phrase found only inside longer words, and says why', async () => {
    const { result, content } = await read('mistaken mists', { find: 'mist', whole_words: true });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'passage_not_found' } },
    });
    expect(content).toContain('no whole-word occurrence of the passage');
    expect(content).toContain('With whole_words, a phrase found only inside longer words');
  });

  it('matches inside longer words, with no wholeWords on either surface, when false', async () => {
    const omitted = await read('mistaken mist', { find: 'mist' });
    const off = await read('mistaken mist', { find: 'mist', whole_words: false });
    expect(off).toEqual(omitted);
    expect(gutenbergGetText.output.parse(off.result.structuredContent).match).toEqual({
      offset: 0,
      length: 4,
      laterMatches: 1,
    });
    expect(off.content).not.toMatch(/whole/i);
  });

  it.each([{}, { find: ' ' }])('is ignored on the ordinary read %j', async (args) => {
    const plain = await read('mistaken mist', args);
    expect(await read('mistaken mist', { ...args, whole_words: true })).toEqual(plain);
    expect(plain.result.structuredContent).not.toHaveProperty('match');
  });

  it('rejects a whole_words value that is not a boolean at the input boundary', () => {
    const result = gutenbergGetText.input.safeParse({ id: 84, find: 'mist', whole_words: 'yes' });
    expect(result.error?.issues).toMatchObject([{ code: 'invalid_type', path: ['whole_words'] }]);
  });
});

// ── Whole characters (#78) ───────────────────────────────────────────────────

describe('gutenbergGetText — supplementary characters', () => {
  const read = async (args: object) => {
    mockGutendexService.getBook.mockResolvedValue(textBook);
    mockTextService.fetchAndCacheText.mockResolvedValue({ ...cachedText, text: 'a 𝄐, held' });
    const result = await runToolContract(gutenbergGetText, { id: 84, ...args });
    return {
      ...gutenbergGetText.output.parse(result.structuredContent),
      page: contentText(result),
    };
  };

  it('continues past a character at the chunk edge without splitting it on either surface', async () => {
    const before = await read({ offset: 1, limit: 2 });
    expect(before).toMatchObject({ offset: 1, length: 1, text: ' ', hasMore: true });
    expect(before.page).toContain('offset=2 to read the next chunk');

    const at = await read({ offset: 2, limit: 1 });
    expect(at).toMatchObject({ offset: 2, length: 2, text: '𝄐', appliedLimit: 1 });
    expect(at.page).toContain('```text\n𝄐\n```');
    expect(at.page).toContain('offset=4 to read the next chunk');
  });

  it('reports the character start for an offset inside it', async () => {
    const inside = await read({ offset: 3, limit: 2 });
    expect(inside).toMatchObject({ offset: 2, length: 2, text: '𝄐', totalChars: 10 });
    expect(inside.remainingChars).toBe(6);
    expect(inside.page).toContain('**Characters 2–3 of 10** | Length: 2 UTF-16 code units');
  });
});

// ── Boilerplate stripping via the real pipeline ──────────────────────────────

describe('GutenbergTextService.processRaw — boilerplate stripping', () => {
  /**
   * Access the private processRaw method via the real service instance to verify
   * the BOM + START/END marker extraction pipeline in isolation, without network calls.
   */
  function makeService(): GutenbergTextService {
    return new (
      GutenbergTextService as unknown as new (
        _c: unknown,
        _s: unknown,
        _sc: unknown,
      ) => GutenbergTextService
    )(appConfig, null, {
      gutenbergTextBaseUrl: 'https://gutenberg.pglaf.org',
      gutendexBaseUrl: 'https://gutendex.com/books/',
    });
  }

  // Access private processRaw
  function processRaw(
    service: GutenbergTextService,
    raw: string,
    format: string,
  ): { text: string; sourceFormat: string } {
    return (
      service as unknown as {
        processRaw: (r: string, f: string) => { text: string; sourceFormat: string };
      }
    ).processRaw(raw, format);
  }

  it('strips UTF-8 BOM (\\xEF\\xBB\\xBF) at the start of the file', () => {
    const withBom =
      '﻿*** START OF THE PROJECT GUTENBERG EBOOK FRANKENSTEIN ***\nHello world\n*** END OF THE PROJECT GUTENBERG EBOOK FRANKENSTEIN ***\n';
    const service = makeService();
    const result = processRaw(service, withBom, 'text/plain; charset=utf-8');
    expect(result.text).not.toContain('﻿');
    expect(result.text).toContain('Hello world');
  });

  it('extracts literary content between *** START *** and *** END *** markers', () => {
    const raw =
      'Title: Frankenstein\nAuthor: Mary Shelley\n\n' +
      '*** START OF THE PROJECT GUTENBERG EBOOK FRANKENSTEIN ***\n' +
      'Chapter 1. You will rejoice to hear...\n\n' +
      'More content here.\n' +
      '*** END OF THE PROJECT GUTENBERG EBOOK FRANKENSTEIN ***\n' +
      'Project Gutenberg License text...\nEnd of Project Gutenberg...\n';
    const service = makeService();
    const result = processRaw(service, raw, 'text/plain; charset=utf-8');

    expect(result.text).toContain('Chapter 1. You will rejoice to hear');
    expect(result.text).not.toContain('Project Gutenberg License text');
    expect(result.text).not.toContain('Title: Frankenstein');
  });

  it('strips both the header block and the license footer', () => {
    const raw =
      'Title: Test\r\nAuthor: Someone\r\nRelease date: January 1, 2020 [eBook #99]\r\n' +
      'Language: English\r\n\r\n' +
      '*** START OF THE PROJECT GUTENBERG EBOOK TEST ***\r\n' +
      'Chapter 1.\r\nThe story begins here.\r\n\r\n' +
      'Second paragraph.\r\n' +
      '*** END OF THE PROJECT GUTENBERG EBOOK TEST ***\r\n' +
      '*** END: FULL LICENSE ***\r\n' +
      'This eBook is for the use of anyone...\r\n';
    const service = makeService();
    const result = processRaw(service, raw, 'text/plain; charset=utf-8');

    expect(result.text).toContain('Chapter 1');
    expect(result.text).toContain('Second paragraph');
    expect(result.text).not.toContain('Title: Test');
    expect(result.text).not.toContain('This eBook is for the use of anyone');
  });

  it('normalizes CRLF line endings to LF', () => {
    const raw =
      '*** START OF THE PROJECT GUTENBERG EBOOK TEST ***\r\n' +
      'Line one.\r\nLine two.\r\n' +
      '*** END OF THE PROJECT GUTENBERG EBOOK TEST ***\r\n';
    const service = makeService();
    const result = processRaw(service, raw, 'text/plain; charset=utf-8');

    expect(result.text).not.toContain('\r\n');
    expect(result.text).toContain('Line one.\n');
  });

  it('collapses 3+ consecutive blank lines to 2', () => {
    const raw =
      '*** START OF THE PROJECT GUTENBERG EBOOK TEST ***\n' +
      'Para 1.\n\n\n\n\nPara 2.\n' +
      '*** END OF THE PROJECT GUTENBERG EBOOK TEST ***\n';
    const service = makeService();
    const result = processRaw(service, raw, 'text/plain; charset=utf-8');

    expect(result.text).not.toMatch(/\n{3,}/);
    expect(result.text).toContain('Para 1.');
    expect(result.text).toContain('Para 2.');
  });

  it('handles US-ASCII format (no BOM, START marker at line 1)', () => {
    // Older Gutenberg entries: no header block, marker appears at line 1
    const raw =
      '*** START OF THE PROJECT GUTENBERG EBOOK OLD BOOK ***\r\n' +
      'Chapter I.\r\nOnce upon a time...\r\n' +
      '*** END OF THE PROJECT GUTENBERG EBOOK OLD BOOK ***\r\n';
    const service = makeService();
    const result = processRaw(service, raw, 'text/plain; charset=us-ascii');

    expect(result.text).toContain('Chapter I.');
    expect(result.text).not.toContain('*** START OF');
    expect(result.text).not.toContain('*** END OF');
  });

  it('returns the full processed text when no START/END markers are found', () => {
    // Rare malformed file — no markers
    const raw = 'No markers here.\nJust plain content.\nLine 3.\n';
    const service = makeService();
    const result = processRaw(service, raw, 'text/plain; charset=utf-8');

    // Should fall through to full content (processRaw uses the full text when no markers found)
    expect(result.text).toContain('No markers here.');
    expect(result.text).toContain('Just plain content.');
  });
});

// ── Error paths ──────────────────────────────────────────────────────────────

describe('gutenbergGetText — error paths', () => {
  it('throws ctx.fail("not_found") when the book does not exist', async () => {
    mockGutendexService.getBook.mockRejectedValue(
      new McpError(JsonRpcErrorCode.NotFound, 'Not found'),
    );
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const input = gutenbergGetText.input.parse({ id: 9999999 });

    await expect(gutenbergGetText.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'not_found' },
    });
  });

  it('throws ctx.fail("audio_book") for media_type="Sound" books', async () => {
    mockGutendexService.getBook.mockResolvedValue(audioBook);
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const input = gutenbergGetText.input.parse({ id: 55555 });

    await expect(gutenbergGetText.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'audio_book' },
    });
  });

  it('carries the declared audio_book recovery hint to the wire without a throw-site forward', async () => {
    mockGutendexService.getBook.mockResolvedValue(audioBook);

    const result = await runToolContract(gutenbergGetText, { id: 55555 });
    const structured = result.structuredContent as {
      error: { code: number; data?: Record<string, unknown> };
    };
    const audioEntry = gutenbergGetText.errors?.find((e) => e.reason === 'audio_book');

    expect(result.isError).toBe(true);
    expect(structured.error.data).toMatchObject({
      reason: 'audio_book',
      recovery: { hint: audioEntry?.recovery },
    });
  });

  it('throws ctx.fail("no_text_format") when no readable format exists', async () => {
    const epubOnlyBook = {
      ...textBook,
      formats: { 'application/epub+zip': 'https://www.gutenberg.org/ebooks/84.epub' },
      has_plain_text: false,
    };
    mockGutendexService.getBook.mockResolvedValue(epubOnlyBook);
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const input = gutenbergGetText.input.parse({ id: 84 });

    await expect(gutenbergGetText.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_text_format' },
    });
  });

  it('throws ctx.fail("no_text_format") with a recovery hint for an ascii-only book, without calling the text service', async () => {
    // us-ascii has no compliant mirror path — the tool-level guard must catch this
    // itself (and populate the declared recovery hint via ctx.fail) rather than
    // falling through to GutenbergTextService, whose own no_text_format throw is a
    // bare error factory call with no recovery data.
    const asciiOnlyBook = {
      ...textBook,
      formats: { 'text/plain; charset=us-ascii': 'https://www.gutenberg.org/files/52/52.txt' },
      has_plain_text: false,
    };
    mockGutendexService.getBook.mockResolvedValue(asciiOnlyBook);
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const input = gutenbergGetText.input.parse({ id: 52 });

    await expect(gutenbergGetText.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_text_format', recovery: { hint: expect.any(String) } },
    });
    expect(mockTextService.fetchAndCacheText).not.toHaveBeenCalled();
  });

  it('throws ctx.fail("offset_out_of_range") when offset ≥ totalChars', async () => {
    mockGutendexService.getBook.mockResolvedValue(textBook);
    mockTextService.fetchAndCacheText.mockResolvedValue(cachedText);
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const pastEnd = LITERARY_TEXT.length + 1;
    const input = gutenbergGetText.input.parse({ id: 84, offset: pastEnd });

    await expect(gutenbergGetText.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'offset_out_of_range' },
    });
  });

  it('propagates text_fetch_failed with the declared recovery hint when the mirror fails', async () => {
    // Mirrors what GutenbergTextService raises on a spent mirror ladder: a stable
    // message naming the book, plus the hint resolved from the calling tool's own
    // contract. Asserting the hint is what separates a fixed contract from a bare
    // reason tag — a subset match on the reason alone passes either way.
    mockGutendexService.getBook.mockResolvedValue(textBook);
    mockTextService.fetchAndCacheText.mockImplementation(
      (_book: unknown, id: number, ctx: Context) =>
        Promise.reject(
          serviceUnavailable(
            `Failed to fetch text for book ${id}: the Gutenberg mirror remained temporarily unavailable.`,
            { reason: 'text_fetch_failed', ...ctx.recoveryFor('text_fetch_failed') },
          ),
        ),
    );
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const input = gutenbergGetText.input.parse({ id: 84 });

    await expect(gutenbergGetText.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'text_fetch_failed', recovery: { hint: expect.any(String) } },
    });
  });

  it('propagates catalog_unavailable from the catalog hop, distinct from a mirror failure', async () => {
    // This tool touches two upstreams that fail independently; a catalog outage
    // must not be reported as the file server refusing to serve text.
    mockGutendexService.getBook.mockImplementation((id: number, ctx: Context) =>
      Promise.reject(
        serviceUnavailable(`The Project Gutenberg catalog did not respond for book ${id}.`, {
          reason: 'catalog_unavailable',
          ...ctx.recoveryFor('catalog_unavailable'),
        }),
      ),
    );
    const ctx = createMockContext({ errors: gutenbergGetText.errors });
    const input = gutenbergGetText.input.parse({ id: 84 });

    await expect(gutenbergGetText.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'catalog_unavailable', recovery: { hint: expect.any(String) } },
    });
    expect(mockTextService.fetchAndCacheText).not.toHaveBeenCalled();
  });
});

// ── Upstream outages on both client surfaces (#9, #12) ───────────────────────

describe('gutenbergGetText — upstream outages reach both client surfaces', () => {
  it('carries the text_fetch_failed hint to structuredContent and content[], with no mirror URL', async () => {
    mockGutendexService.getBook.mockResolvedValue(textBook);
    mockTextService.fetchAndCacheText.mockImplementation(
      (_book: unknown, id: number, ctx: Context) =>
        Promise.reject(
          serviceUnavailable(
            `Failed to fetch text for book ${id}: the Gutenberg mirror remained temporarily unavailable.`,
            { reason: 'text_fetch_failed', ...ctx.recoveryFor('text_fetch_failed') },
          ),
        ),
    );

    const result = await runToolContract(gutenbergGetText, { id: 84 });
    const structured = result.structuredContent as {
      error: { code: number; message: string; data?: Record<string, unknown> };
    };
    const [firstBlock] = result.content ?? [];
    const text = (firstBlock as { text: string }).text;

    expect(result.isError).toBe(true);
    expect(structured.error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(structured.error.data).toMatchObject({
      reason: 'text_fetch_failed',
      recovery: { hint: expect.any(String) },
    });
    expect(text).toContain('Recovery:');
    expect(structured.error.message).toContain('84');
    expect(structured.error.message).not.toContain('pglaf');
    expect(structured.error.message).not.toContain('cache/epub');
    expect(structured.error.message).not.toContain('http');
  });

  it('carries the catalog_unavailable hint to structuredContent and content[]', async () => {
    mockGutendexService.getBook.mockImplementation((id: number, ctx: Context) =>
      Promise.reject(
        serviceUnavailable(`The Project Gutenberg catalog did not respond for book ${id}.`, {
          reason: 'catalog_unavailable',
          ...ctx.recoveryFor('catalog_unavailable'),
        }),
      ),
    );

    const result = await runToolContract(gutenbergGetText, { id: 84 });
    const structured = result.structuredContent as {
      error: { code: number; message: string; data?: Record<string, unknown> };
    };
    const [firstBlock] = result.content ?? [];
    const text = (firstBlock as { text: string }).text;

    expect(result.isError).toBe(true);
    expect(structured.error.data).toMatchObject({
      reason: 'catalog_unavailable',
      recovery: { hint: expect.any(String) },
    });
    expect(text).toContain('Recovery:');
    expect(text).not.toContain('gutendex.com');
  });
});

// ── format() ─────────────────────────────────────────────────────────────────

describe('gutenbergGetText — format()', () => {
  const baseOutput = {
    requestedLimit: 20000,
    appliedLimit: 20000,
    id: 84,
    title: 'Frankenstein',
    text: 'Chapter 1. You will rejoice to hear...',
    offset: 0,
    length: 38,
    totalChars: 448000,
    remainingChars: 447962,
    hasMore: true,
    textUpdated: '2026-02-10' as string | null,
    copyright: false as boolean | null,
    provenance:
      'Project Gutenberg eBook #84: Frankenstein — https://www.gutenberg.org/ebooks/84 — License: www.gutenberg.org/license',
    sourceFormat: 'text/plain; charset=utf-8' as const,
  };

  it('renders provenance, position summary, and text content', () => {
    const blocks = gutenbergGetText.format!(baseOutput);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { text: string }).text;

    expect(text).toContain('Project Gutenberg eBook #84');
    expect(text).toContain('Frankenstein');
    expect(text).toContain('Chapter 1. You will rejoice to hear');
  });

  it('includes character position summary with offset, totalChars, and remainingChars', () => {
    const blocks = gutenbergGetText.format!(baseOutput);
    const text = (blocks[0] as { text: string }).text;

    expect(text).toContain('448'); // totalChars (with locale separator)
    expect(text).toContain('remaining');
    expect(text).toContain('hasMore: true');
  });

  it('appends "call again" next-chunk instruction when hasMore=true', () => {
    const blocks = gutenbergGetText.format!(baseOutput);
    const text = (blocks[0] as { text: string }).text;

    expect(text).toContain('gutenberg_get_text');
    expect(text).toContain('offset=38'); // offset + length
  });

  it('shows "End of book" message instead of next-chunk CTA when hasMore=false', () => {
    const lastChunk = { ...baseOutput, hasMore: false, remainingChars: 0 };
    const blocks = gutenbergGetText.format!(lastChunk);
    const text = (blocks[0] as { text: string }).text;

    expect(text).toContain('End of book');
    expect(text).not.toContain('Call');
  });

  const matched = {
    ...baseOutput,
    offset: 6620,
    match: { offset: 6620, length: 79, laterMatches: 3 },
  };
  const render = (
    output: typeof baseOutput & { match?: typeof matched.match & { wholeWords?: boolean } },
  ) => (gutenbergGetText.format!(output)[0] as { text: string }).text;

  it('renders match as a numbers-only line above the text fence', () => {
    const text = render({ ...matched, text: '**Match:** offset 1 | length 2 | 3 later' });
    const line = '**Match:** offset 6,620 | length 79 | 3 later';
    expect(text).toContain(`\n\n${line}\n\n\`\`\`text\n`);
    expect(text.indexOf(line)).toBeLessThan(text.indexOf('```text'));
  });

  it('names the next occurrence while laterMatches > 0, without quoting find', () => {
    const text = render(matched);
    expect(text).toContain('with id=84, the same find, and offset=6699 for the next occurrence');
  });

  it('keeps the next-chunk continuation beside the next-occurrence one', () => {
    expect(render(matched)).toContain('offset=6658, and no find to read the next chunk');
  });

  it('says to drop find on the next-chunk line at laterMatches 0 too', () => {
    const text = render({ ...matched, match: { ...matched.match, laterMatches: 0 } });
    expect(text).toContain('with id=84, offset=6658, and no find to read the next chunk');
  });

  it('never mentions find on the next-chunk line of an ordinary read', () => {
    expect(render(baseOutput)).toContain('with id=84, offset=38 to read the next chunk');
  });

  it('names the next occurrence on the last chunk too', () => {
    const text = render({ ...matched, hasMore: false, remainingChars: 0 });
    expect(text).toContain('End of book');
    expect(text).toContain('offset=6699 for the next occurrence');
  });

  it('drops the next-occurrence continuation at laterMatches 0', () => {
    const text = render({ ...matched, match: { ...matched.match, laterMatches: 0 } });
    expect(text).toContain('**Match:** offset 6,620 | length 79 | 0 later');
    expect(text).not.toContain('next occurrence');
  });

  it('repeats whole_words on the next-occurrence line and names it on the match line', () => {
    const match = { ...matched.match, wholeWords: true };
    const text = render({ ...matched, match });
    expect(text).toContain('**Match:** offset 6,620 | length 79 | 3 later | Whole words: true');
    expect(text).toContain(
      'with id=84, the same find, whole_words=true, and offset=6699 for the next occurrence',
    );
    expect(text).toContain('offset=6658, and no find to read the next chunk');
  });

  it('renders the text update date and copyright status beside each other', () => {
    expect(render(baseOutput)).toContain(
      ' | Text last updated: 2026-02-10 | Copyright: Public Domain (USA)\n',
    );
    expect(render({ ...baseOutput, textUpdated: null, copyright: true })).toContain(
      ' | Text last updated: Not available | Copyright: Under Copyright\n',
    );
    expect(render({ ...baseOutput, textUpdated: null, copyright: null })).toContain(
      ' | Text last updated: Not available | Copyright: Unknown\n',
    );
  });

  it('renders no match line for an ordinary read', () => {
    expect(render(baseOutput)).not.toContain('Match');
  });

  // ── CommonMark read-back (#37) ─────────────────────────────────────────────
  //
  // format-parity's sentinels never reach an escape: these read a real parse.

  const titled = (title: string) => ({
    ...baseOutput,
    hasMore: false,
    remainingChars: 0,
    title,
    provenance: `Project Gutenberg eBook #84: ${title} — https://www.gutenberg.org/ebooks/84 — License: www.gutenberg.org/license`,
  });

  /** The page a reader should get, written from the raw values instead of from format(). */
  const wantPage = (output: ReturnType<typeof titled>) =>
    [
      output.provenance,
      `[84] ${output.title}`,
      'Characters 0–37 of 448,000 | Length: 38 UTF-16 code units | 0 remaining | hasMore: false | Format: text/plain; charset=utf-8',
      '---',
      'Requested limit: 20,000 | Applied limit: 20,000 | Text last updated: 2026-02-10 | Copyright: Public Domain (USA)',
      output.text,
      '---',
      'End of book.',
    ].join('\n\n');

  it('reads a title holding syntax back on its line and in the provenance', () => {
    const output = titled(ACTIVE_MARKDOWN);
    expect(readBack(render(output)).text).toBe(wantPage(output));
  });

  it('reads a provenance holding syntax back inside its emphasis', () => {
    const provenance = 'Project Gutenberg eBook #84: *a* — License: www.gutenberg.org/license';
    expect(readBack(render({ ...baseOutput, provenance })).emphasis[0]).toBe(provenance);
  });

  it('keeps the title line readable for an empty title', () => {
    const output = titled('');
    expect(readBack(render(output)).blocks[1]).toEqual({
      container: undefined,
      kind: 'paragraph',
      text: '[84]',
    });
  });

  it('reads any title back from both lines, with the wrappers intact', async () => {
    await fc.assert(
      fc.property(hostileLine, (title) => {
        const output = titled(title);
        const doc = readBack(render(output));
        expect(doc.text).toBe(wantPage(output));
        expect(doc.emphasis).toEqual([output.provenance, 'End of book.']);
      }),
      PROPERTY_RUNS,
    );
  });

  it('leaves a title with nothing to encode byte-identical', () => {
    const text = render(baseOutput);
    expect(text).toContain('\n**[84]** Frankenstein\n');
    expect(text).toContain(`_${baseOutput.provenance}_`);
  });

  /** Titles from the 2026-10-30 catalog harvest, 30121 abridged. */
  it.each([
    [38430, 'The philosophy of Mr. B*rtr*nd R*ss*ll'],
    [30121, 'The Art of Confectionary: ... Figs, Grapes, &amp;c., Flowers and Herbs; ...'],
  ])('reads %i back through the wire contract, the fence holding its runs', async (id, title) => {
    const literary = 'Editor *note*\n```\n~~~\n```````\n    indented\n<em>end</em>';
    mockGutendexService.getBook.mockResolvedValue({ ...textBook, id, title });
    mockTextService.fetchAndCacheText.mockResolvedValue({ ...cachedText, text: literary });
    const result = await runToolContract(gutenbergGetText, { id, limit: 200 });
    const { provenance, text } = result.structuredContent as { provenance: string; text: string };

    expect(provenance).toContain(`#${id}: ${title} — `);
    expect(text).toBe(literary);
    const doc = readBack(contentText(result));
    expect(doc.blocks[0]).toEqual({ container: undefined, kind: 'paragraph', text: provenance });
    expect(doc.blocks[1]?.text).toBe(`[${id}] ${title}`);
    expect(doc.emphasis).toEqual([provenance, 'End of book.']);
    expect(doc.blocks.filter((block) => block.kind === 'code')).toEqual([
      { container: undefined, kind: 'code', text: literary },
    ]);
  });
});

// ── Mirror sourcing: resolveTextUrl + no-format handling (issue #1) ───────────
//
// Text is sourced from the PG-sanctioned mirror (gutenberg.pglaf.org), never the
// human-only main site. These tests pin that every resolved fetch URL targets the
// mirror even when the Gutendex formats map carries the raw www.gutenberg.org URL,
// and that formats with no compliant mirror path degrade to a clean no_text_format
// error instead of falling back to the main site.

describe('GutenbergTextService.resolveTextUrl — mirror sourcing', () => {
  /** Real service pinned to the default PG mirror, for exercising URL resolution. */
  function makeMirrorService(): GutenbergTextService {
    return new (
      GutenbergTextService as unknown as new (
        _c: unknown,
        _s: unknown,
        _sc: unknown,
      ) => GutenbergTextService
    )(appConfig, null, {
      gutenbergTextBaseUrl: 'https://gutenberg.pglaf.org',
      gutendexBaseUrl: 'https://gutendex.com/books/',
    });
  }

  /** Access the private resolveTextUrl for direct URL-resolution assertions. */
  function resolveTextUrl(
    service: GutenbergTextService,
    book: Book,
    id: number,
  ): { url: string; format: string } | null {
    return (
      service as unknown as {
        resolveTextUrl: (b: Book, i: number) => { url: string; format: string } | null;
      }
    ).resolveTextUrl(book, id);
  }

  it('resolves UTF-8 books to the mirror cache path, ignoring the raw www.gutenberg.org formats URL', () => {
    // The formats map carries the real Gutendex URL (main site); resolution must ignore it.
    const book: Book = {
      ...textBook,
      formats: { 'text/plain; charset=utf-8': 'https://www.gutenberg.org/ebooks/84.txt.utf-8' },
    };
    const resolved = resolveTextUrl(makeMirrorService(), book, 84);

    expect(resolved?.url).toBe('https://gutenberg.pglaf.org/cache/epub/84/pg84.txt');
    expect(resolved?.format).toBe('text/plain; charset=utf-8');
    expect(resolved?.url).not.toContain('www.gutenberg.org');
  });

  it('falls back to the mirror HTML cache path when only HTML is available', () => {
    const book: Book = {
      ...textBook,
      formats: {
        'text/html': 'https://www.gutenberg.org/ebooks/116.html.images',
        'text/plain; charset=us-ascii': 'https://www.gutenberg.org/files/116/116-0.txt',
      },
    };
    const resolved = resolveTextUrl(makeMirrorService(), book, 116);

    expect(resolved?.url).toBe('https://gutenberg.pglaf.org/cache/epub/116/pg116-images.html');
    expect(resolved?.format).toBe('text/html');
    expect(resolved?.url).not.toContain('www.gutenberg.org');
  });

  it('returns null for us-ascii-only books (no compliant mirror path)', () => {
    const book: Book = {
      ...textBook,
      formats: { 'text/plain; charset=us-ascii': 'https://www.gutenberg.org/files/52/52.txt' },
    };
    expect(resolveTextUrl(makeMirrorService(), book, 52)).toBeNull();
  });

  it('fetchAndCacheText throws no_text_format (NotFound) for a us-ascii-only book without fetching', async () => {
    const service = makeMirrorService();
    const ctx = createMockContext({ tenantId: 'test-tenant' });
    const usAsciiOnly: Book = {
      ...textBook,
      formats: { 'text/plain; charset=us-ascii': 'https://www.gutenberg.org/files/52/52.txt' },
    };

    const err = await service.fetchAndCacheText(usAsciiOnly, 52, ctx).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
    expect((err as McpError).data).toMatchObject({ reason: 'no_text_format' });
  });
});

// ── Catalog record lookup through the real services (#58, #59) ───────────────
//
// A book the local mirror cannot answer is resolved from its own RDF record on the
// content mirror before any text is requested. These run the real catalog and text
// services behind a strict fetch fake; the classifier is tabled in the service suite.

describe('gutenbergGetText — catalog record lookup', () => {
  const MIRROR = 'https://mirror.test';
  const recordUrl = (id: number) => `${MIRROR}/cache/epub/${id}/pg${id}.rdf`;
  const textUrl = (id: number) => `${MIRROR}/cache/epub/${id}/pg${id}.txt`;
  const BOOK_TEXT = [
    '*** START OF THE PROJECT GUTENBERG EBOOK MOTHERS STILL ***',
    'The first line of the story.',
    '*** END OF THE PROJECT GUTENBERG EBOOK MOTHERS STILL ***',
  ].join('\n');

  /** The committed RDF record for `id`, optionally rewritten for a case. */
  async function record(id: number, edit = (xml: string) => xml): Promise<string> {
    const { readFileSync } = await import('node:fs');
    const fixture = new URL(`../fixtures/catalog-mirror/rdf/pg${id}.rdf`, import.meta.url);
    return edit(readFileSync(fixture, 'utf8'));
  }

  /** The recovery this tool declares for a reason. */
  function declaredFor(reason: string): string | undefined {
    return (gutenbergGetText.errors as readonly { reason: string; recovery: string }[]).find(
      (entry) => entry.reason === reason,
    )?.recovery;
  }

  /** Put the real catalog and text services behind the module mocks, under a strict fetch fake. */
  async function realServices() {
    const { createFetchMock, createInMemoryStorage } = await import(
      '@cyanheads/mcp-ts-core/testing'
    );
    const { GutendexService } = await vi.importActual<
      typeof import('@/services/gutendex/gutendex-service.js')
    >('@/services/gutendex/gutendex-service.js');
    const config = {
      gutendexBaseUrl: 'https://catalog.test/books/',
      gutenbergTextBaseUrl: MIRROR,
      mirrorPath: ':memory:',
    };
    const storage = createInMemoryStorage();
    const catalog = new GutendexService({} as never, storage, config);
    const text = new GutenbergTextService(appConfig as never, storage, config);
    mockGutendexService.getBook.mockImplementation(
      (id: number, ctx: Context, deadlineAtMs?: number) => catalog.getBook(id, ctx, deadlineAtMs),
    );
    mockTextService.fetchAndCacheText.mockImplementation(
      (book: Book, id: number, ctx: Context, deadlineAtMs?: number) =>
        text.fetchAndCacheText(book, id, ctx, deadlineAtMs),
    );
    const http = createFetchMock();
    http.install();
    return {
      http,
      [Symbol.dispose]() {
        http.restore();
        mockGutendexService.getBook.mockReset();
        mockTextService.fetchAndCacheText.mockReset();
        vi.useRealTimers();
      },
    };
  }

  it('reads a book the local mirror lacks once its RDF record resolves', async () => {
    using services = await realServices();
    const xml = await record(79964);
    services.http.route({ match: recordUrl(79964), respond: () => new Response(xml) });
    services.http.route({ match: textUrl(79964), respond: () => new Response(BOOK_TEXT) });

    const result = await runToolContract(gutenbergGetText, { id: 79964 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      id: 79964,
      title: 'Mothers still',
      text: 'The first line of the story.',
    });
    expect(services.http.calls.map((call) => call.request.url)).toEqual([
      recordUrl(79964),
      textUrl(79964),
    ]);
  });

  it('fails an ID with no RDF record as not_found before any text is requested', async () => {
    using services = await realServices();
    services.http.route({
      match: recordUrl(99999999),
      respond: () => new Response('<html>404 Not Found</html>', { status: 404 }),
    });

    const result = await runToolContract(gutenbergGetText, { id: 99999999 });

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'not_found', recovery: { hint: declaredFor('not_found') } },
      },
    });
    expect(services.http.calls.map((call) => call.request.url)).toEqual([recordUrl(99999999)]);
  });

  it('fails a refused record as catalog_rejected before any text is requested, naming no host', async () => {
    using services = await realServices();
    services.http.route({
      match: recordUrl(79964),
      respond: () => new Response('<html>403 Forbidden</html>', { status: 403 }),
    });

    const result = await runToolContract(gutenbergGetText, { id: 79964 });

    const hint = declaredFor('catalog_rejected');
    expect(hint).toEqual(expect.any(String));
    expect(result.structuredContent).toEqual({
      error: {
        code: JsonRpcErrorCode.Forbidden,
        message: 'The Project Gutenberg catalog rejected the lookup for book 79964.',
        data: { reason: 'catalog_rejected', recovery: { hint } },
      },
    });
    expect(readBack(contentText(result)).text).toBe(
      `Error: The Project Gutenberg catalog rejected the lookup for book 79964.\n\nRecovery: ${hint}\n\n(reason catalog_rejected)`,
    );
    for (const leak of ['mirror.test', '://', '403 Forbidden']) {
      expect(JSON.stringify(result)).not.toContain(leak);
    }
    expect(services.http.calls).toHaveLength(1);
  });

  it('reports an unanswered record lookup as catalog_unavailable, blaming the content mirror', async () => {
    using services = await realServices();
    vi.useFakeTimers();
    services.http.route({
      match: recordUrl(79964),
      respond: () => new Response('busy', { status: 503 }),
    });

    const pending = runToolContract(gutenbergGetText, { id: 79964 });
    await vi.advanceTimersByTimeAsync(16_000);
    const result = await pending;

    const hint = declaredFor('catalog_unavailable');
    expect(result.structuredContent).toEqual({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'The Project Gutenberg catalog did not respond for book 79964.',
        data: { reason: 'catalog_unavailable', recovery: { hint }, retryable: true },
      },
    });
    expect(JSON.stringify(result.content)).toContain('(reason catalog_unavailable · retryable)');
    // The record and the text come from one host, so the hint cannot exonerate it.
    expect(hint).not.toContain('not the file server');
    expect(services.http.calls.every((call) => call.request.url === recordUrl(79964))).toBe(true);
  });

  it('passes a caller cancel during the record lookup through unchanged', async () => {
    using services = await realServices();
    const controller = new AbortController();
    services.http.route({
      match: recordUrl(79964),
      respond: (request) => {
        controller.abort('client gave up');
        return new Promise<Response>((_resolve, reject) => {
          if (request.signal.aborted) reject(request.signal.reason);
          request.signal.addEventListener('abort', () => reject(request.signal.reason), {
            once: true,
          });
        });
      },
    });

    const result = await runToolContract(
      gutenbergGetText,
      { id: 79964 },
      { context: { signal: controller.signal } },
    );

    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(services.http.calls.map((call) => call.request.url)).toEqual([recordUrl(79964)]);
  });

  it.each([
    [
      'audio_book',
      (xml: string) => xml.replace('<rdf:value>Text</rdf:value>', '<rdf:value>Sound</rdf:value>'),
    ],
    [
      'no_text_format',
      (xml: string) =>
        xml
          .replace('>text/plain; charset=utf-8<', '>text/plain; charset=us-ascii<')
          .replace('>text/html<', '>application/epub+zip<'),
    ],
  ])('keeps %s for a record read from the RDF', async (reason, edit) => {
    using services = await realServices();
    const xml = await record(79964, edit);
    services.http.route({ match: recordUrl(79964), respond: () => new Response(xml) });

    const result = await runToolContract(gutenbergGetText, { id: 79964 });

    expect(result.structuredContent).toMatchObject({ error: { data: { reason } } });
    expect(services.http.calls.map((call) => call.request.url)).toEqual([recordUrl(79964)]);
  });

  it.each([
    ['Public domain in the USA.', (xml: string) => xml, false, 'Copyright: Public Domain (USA)'],
    [
      'Copyrighted',
      (xml: string) =>
        xml.replace(
          /<dcterms:rights>[\s\S]*?<\/dcterms:rights>/,
          '<dcterms:rights>Copyrighted. Read the copyright notice inside this book for details.</dcterms:rights>',
        ),
      true,
      'Copyright: Under Copyright',
    ],
    [
      'unknown rights',
      (xml: string) => xml.replace(/<dcterms:rights>[\s\S]*?<\/dcterms:rights>/, ''),
      null,
      'Copyright: Unknown',
    ],
  ] as const)(
    'propagates %s from per-book RDF to both surfaces with zero extra HTTP requests',
    async (_label, edit, expectedCopyright, expectedLine) => {
      using services = await realServices();
      const xml = await record(79964, edit);
      services.http.route({ match: recordUrl(79964), respond: () => new Response(xml) });
      services.http.route({ match: textUrl(79964), respond: () => new Response(BOOK_TEXT) });

      const result = await runToolContract(gutenbergGetText, { id: 79964 });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ copyright: expectedCopyright });
      expect(contentText(result)).toContain(expectedLine);
      expect(services.http.calls.map((call) => call.request.url)).toEqual([
        recordUrl(79964),
        textUrl(79964),
      ]);
    },
  );
});
