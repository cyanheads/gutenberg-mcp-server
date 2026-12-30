/**
 * @fileoverview Tests for the gutenberg_get_book tool.
 * @module tests/tools/gutenberg-get-book.tool.test
 */

import { readFileSync } from 'node:fs';
import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockHarness,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gutenbergGetBook } from '@/mcp-server/tools/definitions/gutenberg-get-book.tool.js';
import type { Book } from '@/services/gutendex/types.js';
import {
  ACTIVE_MARKDOWN,
  contentText,
  hostileLine,
  hostileText,
  lf,
  PROPERTY_RUNS,
  readBack,
} from './markdown-read-back.js';

vi.mock('@/services/gutendex/gutendex-service.js', () => ({
  getGutendexService: vi.fn(() => mockGutendexService),
}));

const mockGutendexService = {
  searchBooks: vi.fn(),
  getBook: vi.fn(),
  getBookWithProvenance: vi.fn(
    async (
      id: number,
      ctx: Context,
    ): Promise<{ book: Book; source: 'mirror' | 'rdf'; catalogAsOf: string | null }> => ({
      book: await mockGutendexService.getBook(id, ctx),
      source: 'mirror',
      catalogAsOf: null,
    }),
  ),
};

const authorExtras = { aliases: null, webpage: null };
const extraMetadata = {
  alternative_titles: null,
  contributors: null,
  contents: null,
  edition: null,
  files: null,
  release_date: null,
  series: null,
  source_imprint: null,
  reading_ease: null,
  lcc: null,
};
const mockBook = {
  ...extraMetadata,
  id: 1342,
  title: 'Pride and Prejudice',
  authors: [{ name: 'Austen, Jane', birth_year: 1775, death_year: 1817, ...authorExtras }],
  translators: [],
  editors: [],
  subjects: ['England -- Social life and customs -- 19th century -- Fiction'],
  bookshelves: ['Best Books Ever Listings'],
  languages: ['en'],
  copyright: false,
  media_type: 'Text',
  download_count: 75000,
  summary: null,
  summaries: [],
  formats: {
    'text/plain; charset=utf-8': 'https://www.gutenberg.org/ebooks/1342.txt.utf-8',
    'text/html': 'https://www.gutenberg.org/ebooks/1342.html',
    'application/epub+zip': 'https://www.gutenberg.org/ebooks/1342.epub.noimages',
  },
  has_plain_text: true,
  is_readable: true,
  source_notes: null,
};

const extraOutputMetadata = {
  files_total: null as number | null,
  files_offset: 0,
  files_next_offset: null as number | null,
};
const mockOutput = {
  ...mockBook,
  ...extraOutputMetadata,
};
beforeEach(() => {
  vi.clearAllMocks();
});

describe('gutenbergGetBook', () => {
  it('reads new edition metadata and credited creators back through both surfaces', async () => {
    const contents = '  First item\r\n```\r\n  Last item  \r';
    const webpage = 'https://en.wikipedia.org/wiki/Author_(example)';
    const values = {
      authors: [
        { ...mockBook.authors[0]!, aliases: [ACTIVE_MARKDOWN, 'Second alias'], webpage },
        { name: 'Second creator', birth_year: null, death_year: 1800, aliases: [], webpage: null },
      ],
      alternative_titles: [ACTIVE_MARKDOWN, 'Variant title'],
      contributors: [
        { name: ACTIVE_MARKDOWN, role: 'Illustrator', birth_year: 1800, death_year: null },
        { name: 'Second credit', role: 'Unknown_role', birth_year: null, death_year: 1870 },
      ],
      release_date: '1993-10-01',
      edition: `(See also #1323) ${ACTIVE_MARKDOWN}`,
      series: [ACTIVE_MARKDOWN, 'Produced from Astounding Science Fiction April 1960.'],
      source_imprint: `London: Publisher, 1818. ${ACTIVE_MARKDOWN}`,
      reading_ease: 'Reading ease score: 65.0 (8th & 9th grade).',
      lcc: ['PR', 'PS'],
      contents,
    };
    mockGutendexService.getBookWithProvenance.mockResolvedValueOnce({
      book: { ...mockBook, ...values },
      source: 'mirror',
      catalogAsOf: '2026-11-15T15:40:13.000Z',
    });

    const result = await runToolContract(gutenbergGetBook, { id: 84 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      ...values,
      catalogSource: 'mirror',
      catalogAsOf: '2026-11-15T15:40:13.000Z',
    });
    const read = readBack(contentText(result));
    expect(read.links).toContainEqual({ href: webpage, label: webpage });
    expect(read.blocks).toContainEqual({ container: undefined, kind: 'code', text: lf(contents) });
    for (const value of [
      `Author 1 aliases: ${ACTIVE_MARKDOWN}; Second alias | Webpage: ${webpage}`,
      'Author 2 aliases: None | Webpage: Not available',
      `Alternative titles: ${ACTIVE_MARKDOWN}; Variant title`,
      `${ACTIVE_MARKDOWN} (1800–?) | Role: Illustrator`,
      'Second credit (?–1870) | Role: Unknown_role',
      'Release date: 1993-10-01',
      `Edition: ${values.edition}`,
      `Series: ${ACTIVE_MARKDOWN}; Produced from Astounding Science Fiction April 1960.`,
      `Source imprint: ${values.source_imprint}`,
      `Reading ease: ${values.reading_ease}`,
      'LCC: PR; PS',
      'Catalog source: mirror\nCatalog as of: 2026-11-15T15:40:13.000Z',
    ])
      expect(read.text).toContain(value);
  });

  it.each([null, []])('preserves missing or empty edition lists (%j)', async (list) => {
    mockGutendexService.getBook.mockResolvedValue({
      ...mockBook,
      lcc: list,
      alternative_titles: list,
      contributors: list,
      series: list,
      files: list,
      authors: [{ ...mockBook.authors[0]!, aliases: list }],
    });
    const result = await runToolContract(gutenbergGetBook, { id: 84 });
    expect(result.structuredContent).toMatchObject({
      lcc: list,
      alternative_titles: list,
      contributors: list,
      series: list,
      files: list,
      files_total: list === null ? null : 0,
      files_offset: 0,
      files_next_offset: null,
      edition: null,
      authors: [{ aliases: list, webpage: null }],
      release_date: null,
      source_imprint: null,
      reading_ease: null,
      contents: null,
    });
    const text = readBack(contentText(result)).text;
    for (const label of [
      'LCC',
      'Alternative titles',
      'Contributors',
      'Series',
      'Author 1 aliases',
      'Files',
    ])
      expect(text).toContain(`${label}: ${list === null ? 'Not available' : 'None'}`);
    for (const label of ['Release date', 'Source imprint', 'Reading ease', 'Contents'])
      expect(text).toContain(`${label}: Not available`);
  });

  it.each([null, [], ['See #41445 (1818 ed.) and #42324 (1831 ed.).']])(
    'preserves source notes %j on both surfaces',
    async (source_notes) => {
      mockGutendexService.getBook.mockResolvedValue({
        ...mockBook,
        source_notes,
        is_readable: true,
        has_plain_text: false,
        formats: { 'text/html': 'https://example/book.html' },
      });
      const result = await runToolContract(gutenbergGetBook, { id: 84 });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        source_notes,
        is_readable: true,
        has_plain_text: false,
        download_count: 75000,
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain('Readable:');
      expect(text).toContain('last 30 days');
      expect(text).toContain('source snapshot');
      expect(text).toContain(
        source_notes === null
          ? 'Source notes:** Not available'
          : source_notes.length === 0
            ? 'Source notes:** None'
            : source_notes[0],
      );
    },
  );
  it('returns the full book record for a valid ID', async () => {
    mockGutendexService.getBook.mockResolvedValue(mockBook);
    const ctx = createMockContext({ errors: gutenbergGetBook.errors });
    const input = gutenbergGetBook.input.parse({ id: 1342 });
    const result = await gutenbergGetBook.handler(input, ctx);

    expect(result.id).toBe(1342);
    expect(result.title).toBe('Pride and Prejudice');
    expect(result.authors).toHaveLength(1);
    expect(result.authors[0]?.name).toBe('Austen, Jane');
    expect(result.translators).toEqual([]);
    expect(result.editors).toEqual([]);
    expect(result.languages).toEqual(['en']);
    expect(result.copyright).toBe(false);
    expect(result.media_type).toBe('Text');
    expect(result.has_plain_text).toBe(true);
    expect(result.summary).toBeNull();
    expect(Object.keys(result.formats)).toHaveLength(3);
  });

  it('returns a book with a summary when available', async () => {
    const bookWithSummary = {
      ...mockBook,
      summary: 'A novel about love and society in Regency England.',
    };
    mockGutendexService.getBook.mockResolvedValue(bookWithSummary);
    const ctx = createMockContext({ errors: gutenbergGetBook.errors });
    const input = gutenbergGetBook.input.parse({ id: 1342 });
    const result = await gutenbergGetBook.handler(input, ctx);

    expect(result.summary).toBe('A novel about love and society in Regency England.');
  });

  it('returns has_plain_text=false for audio books (sparse: no text format)', async () => {
    const audioBook = {
      ...mockBook,
      id: 99999,
      title: 'An Audio Book',
      media_type: 'Sound',
      formats: { 'audio/mpeg': 'https://www.gutenberg.org/ebooks/99999.mp3' },
      has_plain_text: false,
    };
    mockGutendexService.getBook.mockResolvedValue(audioBook);
    const ctx = createMockContext({ errors: gutenbergGetBook.errors });
    const input = gutenbergGetBook.input.parse({ id: 99999 });
    const result = await gutenbergGetBook.handler(input, ctx);

    expect(result.has_plain_text).toBe(false);
    expect(result.media_type).toBe('Sound');
  });

  it('translates a service NotFound into ctx.fail("not_found") with recovery guidance', async () => {
    mockGutendexService.getBook.mockRejectedValue(
      new McpError(JsonRpcErrorCode.NotFound, 'No book found with Gutenberg ID 9999999.'),
    );
    const ctx = createMockContext({ errors: gutenbergGetBook.errors });
    const input = gutenbergGetBook.input.parse({ id: 9999999 });

    // The service raises a bare NotFound; the handler must re-throw through
    // ctx.fail so both data.reason and the declared recovery hint reach the client.
    await expect(gutenbergGetBook.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'not_found',
        recovery: { hint: expect.stringContaining('gutenberg_search_books') },
      },
    });
  });

  it('propagates non-NotFound service errors unchanged', async () => {
    mockGutendexService.getBook.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Gutendex is unavailable'),
    );
    const ctx = createMockContext({ errors: gutenbergGetBook.errors });
    const input = gutenbergGetBook.input.parse({ id: 1342 });

    const err = await Promise.resolve(gutenbergGetBook.handler(input, ctx)).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err as McpError).data?.reason).toBeUndefined();
  });

  it('handles a translated work (translators populated)', async () => {
    const translatedBook = {
      ...mockBook,
      id: 2600,
      title: 'War and Peace',
      authors: [{ name: 'Tolstoy, Leo', birth_year: 1828, death_year: 1910, ...authorExtras }],
      translators: [{ name: 'Maude, Aylmer', birth_year: 1858, death_year: 1938 }],
    };
    mockGutendexService.getBook.mockResolvedValue(translatedBook);
    const ctx = createMockContext({ errors: gutenbergGetBook.errors });
    const input = gutenbergGetBook.input.parse({ id: 2600 });
    const result = await gutenbergGetBook.handler(input, ctx);

    expect(result.translators).toHaveLength(1);
    expect(result.translators[0]?.name).toBe('Maude, Aylmer');
  });

  it('handles a book with unknown copyright (null)', async () => {
    const unknownCopyright = { ...mockBook, copyright: null };
    mockGutendexService.getBook.mockResolvedValue(unknownCopyright);
    const ctx = createMockContext({ errors: gutenbergGetBook.errors });
    const input = gutenbergGetBook.input.parse({ id: 1342 });
    const result = await gutenbergGetBook.handler(input, ctx);

    expect(result.copyright).toBeNull();
  });

  describe('files paging (#103)', () => {
    const makeFiles = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        url: `https://www.gutenberg.org/files/19466/track-${String(i).padStart(3, '0')}.mp3`,
        mime_type: 'audio/mpeg',
        size_bytes: i === 0 ? 0 : i === 1 ? null : i * 1024,
      }));

    it('pages a 250-file record across first, second, last, exact-cap, and past-end offsets', async () => {
      const files = makeFiles(250);
      mockGutendexService.getBook.mockResolvedValue({ ...mockBook, files });

      const page1 = await runToolContract(gutenbergGetBook, { id: 19466 });
      expect(page1.isError).toBeFalsy();
      expect(page1.structuredContent).toMatchObject({
        files: files.slice(0, 100),
        files_total: 250,
        files_offset: 0,
        files_next_offset: 100,
      });
      const text1 = readBack(contentText(page1)).text;
      expect(text1).toContain('Files (showing 100 of 250, offset 0):');
      expect(text1).toContain('audio/mpeg | 0 bytes');
      expect(text1).toContain('audio/mpeg | Size: Not available');
      expect(text1).toContain('audio/mpeg | 2048 bytes');
      expect(text1).toContain('files_offset: 100');

      const page2 = await runToolContract(gutenbergGetBook, { id: 19466, files_offset: 100 });
      expect(page2.structuredContent).toMatchObject({
        files: files.slice(100, 200),
        files_total: 250,
        files_offset: 100,
        files_next_offset: 200,
      });
      expect(readBack(contentText(page2)).text).toContain('files_offset: 200');

      const page3 = await runToolContract(gutenbergGetBook, { id: 19466, files_offset: 200 });
      expect(page3.structuredContent).toMatchObject({
        files: files.slice(200),
        files_total: 250,
        files_offset: 200,
        files_next_offset: null,
      });
      const text3 = readBack(contentText(page3)).text;
      expect(text3).toContain('Files (showing 50 of 250, offset 200):');
      expect(text3).not.toContain('More files available');

      const pastEnd = await runToolContract(gutenbergGetBook, { id: 19466, files_offset: 300 });
      expect(pastEnd.structuredContent).toMatchObject({
        files: [],
        files_total: 250,
        files_offset: 300,
        files_next_offset: null,
      });
      expect(readBack(contentText(pastEnd)).text).toContain(
        'Files (showing 0 of 250, offset 300): None',
      );
    });

    it('sets files_next_offset to null when the last page ends exactly on the 100-file cap', async () => {
      const files = makeFiles(200);
      mockGutendexService.getBook.mockResolvedValue({ ...mockBook, files });

      const last = await runToolContract(gutenbergGetBook, { id: 19466, files_offset: 100 });
      expect(last.structuredContent).toMatchObject({
        files: files.slice(100, 200),
        files_total: 200,
        files_offset: 100,
        files_next_offset: null,
      });
      expect(readBack(contentText(last)).text).not.toContain('More files available');

      const atEnd = await runToolContract(gutenbergGetBook, { id: 19466, files_offset: 200 });
      expect(atEnd.structuredContent).toMatchObject({
        files: [],
        files_total: 200,
        files_offset: 200,
        files_next_offset: null,
      });
    });

    it('preserves files: null without inventing 0 and echoes a non-zero offset', async () => {
      mockGutendexService.getBook.mockResolvedValue({ ...mockBook, files: null });

      const result = await runToolContract(gutenbergGetBook, { id: 1342, files_offset: 50 });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        files: null,
        files_total: null,
        files_offset: 50,
        files_next_offset: null,
      });
      const text = readBack(contentText(result)).text;
      expect(text).toContain('Files (offset 50): Not available');
      expect(text).not.toContain('of 0');
    });

    it('rejects negative or non-integer files_offset with InvalidParams', async () => {
      for (const bad of [-1, 1.5]) {
        const result = await runToolContract(gutenbergGetBook, { id: 1342, files_offset: bad });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams },
        });
      }
    });
  });

  describe('format()', () => {
    const fullOutput = {
      ...extraMetadata,
      ...extraOutputMetadata,
      id: 1342,
      title: 'Pride and Prejudice',
      authors: mockBook.authors,
      translators: [],
      editors: [],
      subjects: ['English fiction'],
      bookshelves: ['Best Books Ever Listings'],
      languages: ['en'],
      copyright: false,
      media_type: 'Text',
      download_count: 75000,
      summary: null,
      summaries: [],
      formats: {
        'text/plain; charset=utf-8': 'https://www.gutenberg.org/cache/epub/1342/pg1342.txt',
        'text/html': 'https://www.gutenberg.org/ebooks/1342.html',
      },
      has_plain_text: true,
      is_readable: true,
      source_notes: null,
    };

    it('renders title, ID, authors, subjects, and formats', () => {
      const blocks = gutenbergGetBook.format!(fullOutput);
      expect(blocks[0]?.type).toBe('text');
      const text = (blocks[0] as { text: string }).text;

      expect(text).toContain('Pride and Prejudice');
      expect(text).toContain('1342');
      expect(text).toContain('Austen, Jane');
      expect(text).toContain('1775');
      expect(text).toContain('English fiction');
      expect(text).toContain('text/plain; charset=utf-8');
      expect(text).toContain('Yes');
    });

    it('renders copyright=false as "Public Domain (USA)"', () => {
      const blocks = gutenbergGetBook.format!(fullOutput);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Public Domain');
    });

    it('renders copyright=null as "Unknown"', () => {
      const nullCopyright = { ...fullOutput, copyright: null };
      const blocks = gutenbergGetBook.format!(nullCopyright);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Unknown');
    });

    it('renders summary when present', () => {
      const withSummary = { ...fullOutput, summary: 'A classic novel.' };
      const blocks = gutenbergGetBook.format!(withSummary);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('A classic novel.');
    });

    it('renders translators when present', () => {
      const withTranslator = {
        ...fullOutput,
        translators: [{ name: 'Maude, Aylmer', birth_year: null, death_year: null }],
      };
      const blocks = gutenbergGetBook.format!(withTranslator);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Maude, Aylmer');
    });

    it('renders editors when present', () => {
      const withEditor = {
        ...fullOutput,
        editors: [{ name: 'Dods, Marcus', birth_year: 1834, death_year: 1909 }],
      };
      const blocks = gutenbergGetBook.format!(withEditor);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Dods, Marcus');
      expect(text).toContain('1834');
    });

    // ── Explicit empty/null states (#10) ─────────────────────────────────────
    //
    // structuredContent carries `[]` and `null` verbatim; a content[]-only client
    // that sees no line cannot tell "known empty" from "not reported".

    it('renders an explicit line for every empty collection', () => {
      const empty = {
        ...fullOutput,
        authors: [],
        translators: [],
        editors: [],
        subjects: [],
        bookshelves: [],
      };
      const blocks = gutenbergGetBook.format!(empty);
      const text = (blocks[0] as { text: string }).text;

      expect(text).toContain('**Authors:** None');
      expect(text).toContain('**Translators:** None');
      expect(text).toContain('**Editors:** None');
      expect(text).toContain('**Subjects:** None');
      expect(text).toContain('**Bookshelves:** None');
    });

    it('renders a null summary as explicitly unavailable rather than omitting it', () => {
      const blocks = gutenbergGetBook.format!({ ...fullOutput, summary: null });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('**Summary:** Not available');
    });

    // ── Full summary set (#11) ───────────────────────────────────────────────

    it('renders every summary beyond the first, not only the singular summary', () => {
      const twoSummaries = {
        ...fullOutput,
        summary: 'The first English translation.',
        summaries: ['The first English translation.', 'A shorter blurb.'],
      };
      const blocks = gutenbergGetBook.format!(twoSummaries);
      const text = (blocks[0] as { text: string }).text;

      expect(text).toContain('The first English translation.');
      expect(text).toContain('A shorter blurb.');
    });

    it('does not repeat the singular summary in the additional-summaries list', () => {
      const oneSummary = {
        ...fullOutput,
        summary: 'Only summary.',
        summaries: ['Only summary.'],
      };
      const text = (gutenbergGetBook.format!(oneSummary)[0] as { text: string }).text;
      expect(text.match(/Only summary\./g)).toHaveLength(1);
    });

    it('renders the summaries field explicitly when the array is empty', () => {
      const blocks = gutenbergGetBook.format!({ ...fullOutput, summary: null, summaries: [] });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('**Additional summaries:** None');
    });
  });
});

// ── Editors and full summary set on both surfaces (#10, #11) ─────────────────

describe('gutenbergGetBook — sparse and multi-summary records end to end', () => {
  it('carries editors and every summary on structuredContent and content[]', async () => {
    mockGutendexService.getBook.mockResolvedValue({
      ...mockBook,
      id: 45304,
      title: 'The City of God, Volume I',
      editors: [{ name: 'Dods, Marcus', birth_year: 1834, death_year: 1909 }],
      summary: 'A work of Christian philosophy.',
      summaries: ['A work of Christian philosophy.', 'A shorter blurb.'],
    });

    const result = await runToolContract(gutenbergGetBook, { id: 45304 });
    const structured = result.structuredContent as {
      editors: { name: string }[];
      summaries: string[];
      summary: string;
    };
    const [firstBlock] = result.content ?? [];
    const text = (firstBlock as { text: string }).text;

    expect(result.isError).toBeFalsy();
    expect(structured.editors).toHaveLength(1);
    expect(structured.summaries).toHaveLength(2);
    expect(structured.summary).toBe('A work of Christian philosophy.');
    expect(text).toContain('Dods, Marcus');
    expect(text).toContain('A shorter blurb.');
  });

  it('states every absent field explicitly on content[] for a bare record', async () => {
    mockGutendexService.getBook.mockResolvedValue({
      ...mockBook,
      authors: [],
      translators: [],
      editors: [],
      subjects: [],
      bookshelves: [],
      summary: null,
      summaries: [],
    });

    const result = await runToolContract(gutenbergGetBook, { id: 1342 });
    const [firstBlock] = result.content ?? [];
    const text = (firstBlock as { text: string }).text;

    expect(result.isError).toBeFalsy();
    for (const line of [
      '**Authors:** None',
      '**Translators:** None',
      '**Editors:** None',
      '**Subjects:** None',
      '**Bookshelves:** None',
      '**Summary:** Not available',
      '**Additional summaries:** None',
    ]) {
      expect(text).toContain(line);
    }
  });
});

// ── CommonMark read-back (#37) ───────────────────────────────────────────────
//
// Every assertion here reads a real parse of content[] against the raw catalog
// string. format-parity's sentinels are alphanumeric, so the lint is clean with or
// without an escape; these are the tests that notice a missing one.

describe('gutenbergGetBook — content[] reads back as structuredContent', () => {
  type BookOutput = Parameters<NonNullable<typeof gutenbergGetBook.format>>[0];
  type Person = BookOutput['authors'][number];

  const render = (book: BookOutput) => (gutenbergGetBook.format!(book)[0] as { text: string }).text;
  const read = (book: BookOutput) => readBack(render(book));

  const person = (p: BookOutput['translators'][number]) =>
    p.birth_year != null || p.death_year != null
      ? `${p.name} (${p.birth_year ?? '?'}–${p.death_year ?? '?'})`
      : p.name;
  const people = (list: BookOutput['translators']) =>
    list.length > 0 ? list.map(person).join(', ') : 'None';

  /** The page a reader should get, written from the raw values instead of from format(). */
  function wantPage(book: BookOutput): string {
    const list = (values: string[]) => (values.length > 0 ? values.join('; ') : 'None');
    const summary = `Summary: ${book.summary ?? 'Not available'}`;
    const additional = book.summaries.filter((s) => s !== book.summary);
    const additionalLine =
      additional.length > 0
        ? `Additional summaries (${additional.length}):`
        : 'Additional summaries: None';
    const notes = book.source_notes;
    const mimes = Object.keys(book.formats);
    const filesSection = (() => {
      if (book.files === null) {
        return [
          book.files_offset > 0
            ? `Files (offset ${book.files_offset}): Not available`
            : 'Files: Not available',
        ];
      }
      if (book.files.length === 0 && book.files_total === 0) {
        return [
          book.files_offset > 0
            ? `Files (0 total, offset ${book.files_offset}): None`
            : 'Files: None',
        ];
      }
      if (book.files.length === 0) {
        return [
          `Files (showing 0 of ${book.files_total ?? 'unknown'}, offset ${book.files_offset}): None`,
        ];
      }
      const items = book.files.map((file) => {
        const protocol = URL.parse(file.url)?.protocol;
        const isWeb = !/[\r\n]/.test(file.url) && (protocol === 'http:' || protocol === 'https:');
        const target = isWeb
          ? file.mime_type
          : file.mime_type === ''
            ? file.url
            : `${file.mime_type} (${file.url})`;
        const size =
          file.size_bytes === null
            ? 'Size: Not available'
            : `${file.size_bytes} ${file.size_bytes === 1 ? 'byte' : 'bytes'}`;
        return `${target} | ${size}`;
      });
      return [
        `Files (showing ${book.files.length} of ${book.files_total ?? 'unknown'}, offset ${book.files_offset}):`,
        items.join('\n'),
        ...(book.files_next_offset !== null
          ? [
              `More files available; call gutenberg_get_book with files_offset: ${book.files_next_offset}.`,
            ]
          : []),
      ];
    })();
    return [
      book.title,
      [
        `ID: ${book.id} | Media: ${book.media_type} | Downloads in the last 30 days (source snapshot): ${book.download_count.toLocaleString()}`,
        `Authors: ${people(book.authors)}`,
        ...book.authors.map(
          (_, index) => `Author ${index + 1} aliases: Not available | Webpage: Not available`,
        ),
        `Translators: ${people(book.translators)}`,
        `Editors: ${people(book.editors)}`,
        'Contributors: Not available',
        'Alternative titles: Not available',
        `Languages: ${book.languages.join(', ')} | Copyright: Public Domain (USA)`,
        `Subjects: ${list(book.subjects)}`,
        'LCC: Not available',
        `Bookshelves: ${list(book.bookshelves)}`,
        'Release date: Not available',
        `Edition: ${book.edition ?? 'Not available'}`,
        `Series: ${book.series === null ? 'Not available' : book.series.length > 0 ? book.series.join('; ') : 'None'}`,
        'Source imprint: Not available',
        'Reading ease: Not available',
      ].join('\n'),
      ...(notes?.length
        ? [`${summary}\nSource notes:`, lf(notes.join('\n')), additionalLine]
        : [`${summary}\nSource notes: ${notes ? 'None' : 'Not available'}\n${additionalLine}`]),
      ...(additional.length > 0 ? [additional.join('\n')] : []),
      'Contents: Not available',
      'Plain text available: Yes | Readable: Yes — use gutenberg_get_text',
      ...(mimes.length > 0 ? ['Formats:', mimes.join('\n')] : ['Formats: None']),
      ...filesSection,
    ].join('\n\n');
  }

  const austen = mockBook.authors[0]!;
  const active: Person = {
    name: ACTIVE_MARKDOWN,
    birth_year: 1775,
    death_year: 1817,
    ...authorExtras,
  };

  /** Each case holds syntax in one slot only, so a failure names that slot's missing escape. */
  it.each<[string, Partial<BookOutput>]>([
    ['the title', { title: ACTIVE_MARKDOWN }],
    ['the media type', { media_type: ACTIVE_MARKDOWN }],
    ['an author name', { authors: [austen, active] }],
    ['a translator name', { translators: [austen, active] }],
    ['an editor name', { editors: [austen, active] }],
    ['a language', { languages: ['en', ACTIVE_MARKDOWN] }],
    ['a subject', { subjects: ['Fiction', ACTIVE_MARKDOWN] }],
    ['a bookshelf', { bookshelves: ['Fiction', ACTIVE_MARKDOWN] }],
    ['the summary', { summary: ACTIVE_MARKDOWN, summaries: [ACTIVE_MARKDOWN] }],
    ['an additional summary', { summary: 'First.', summaries: ['First.', ACTIVE_MARKDOWN] }],
  ])('reads %s back unchanged', (_slot, change) => {
    const book = { ...mockOutput, ...change };
    expect(read(book).text).toBe(wantPage(book));
  });

  /** Catalog strings from the 2026-10-30 harvest, each a value Markdown used to rewrite. */
  it.each<[number, string, Partial<BookOutput>]>([
    [38430, 'the title', { title: 'The philosophy of Mr. B*rtr*nd R*ss*ll' }],
    [
      30121,
      'the title',
      { title: 'The Art of Confectionary: ... Figs, Grapes, &amp;c., Flowers and Herbs; ...' },
    ],
    [
      117,
      'the source notes',
      {
        source_notes: [
          'Wikipedia page about this book: https://en.wikipedia.org/wiki/Symphony_No._5_(Beethoven)',
          'Music file',
        ],
      },
    ],
    [
      9204,
      'the summary',
      {
        summary: "... part of Hawthorne's collection *Twice-Told Tales*. The collection ...",
        summaries: ["... part of Hawthorne's collection *Twice-Told Tales*. The collection ..."],
      },
    ],
  ])('book %i: %s reads back through the wire contract', async (id, _slot, change) => {
    const book = { ...mockBook, id, ...change };
    mockGutendexService.getBook.mockResolvedValue(book);
    const result = await runToolContract(gutenbergGetBook, { id });
    expect(result.structuredContent).toMatchObject(change);
    const text = readBack(contentText(result)).text;
    expect(text).toContain(wantPage({ ...mockOutput, ...book }));
    expect(text).toContain('Catalog source: mirror\nCatalog as of: null');
  });

  it('leaves a value with nothing to encode byte-identical', () => {
    const text = render({
      ...mockOutput,
      authors: [austen],
      subjects: ['Love stories -- Fiction'],
      bookshelves: [],
      summary: null,
      summaries: [],
    });
    expect(text).toContain('**Authors:** Austen, Jane (1775–1817)');
    expect(text).toContain('**Subjects:** Love stories -- Fiction');
    expect(text).toContain('**Bookshelves:** None');
    expect(text).toContain('**Source notes:** Not available');
    expect(text).toContain('**Summary:** Not available');
  });

  describe('source_notes', () => {
    const wikipedia =
      'Wikipedia page about this book: https://en.wikipedia.org/wiki/Symphony_No._5_(Beethoven)';

    it('keeps a note URL verbatim in the raw text (117)', () => {
      expect(render({ ...mockOutput, source_notes: [wikipedia] })).toContain(
        'https://en.wikipedia.org/wiki/Symphony_No._5_(Beethoven)',
      );
    });

    it('renders every note as one code block, with CRLF read back as LF (1)', () => {
      const declaration =
        "Project Gutenberg has three editions of this work:\r\n\r\n#1 is the original Project Gutenberg edition, and the world's first eBook.\r\n\r\nSee also #300, which is substantially the same.";
      const notes = [
        'Wikipedia page about this book: https://en.wikipedia.org/wiki/United_States_Declaration_of_Independence',
        declaration,
      ];
      const code = read({ ...mockOutput, source_notes: notes }).blocks.filter(
        (block) => block.kind === 'code',
      );
      expect(code).toEqual([
        {
          container: undefined,
          kind: 'code',
          text: `${notes[0]}\n${declaration.replaceAll('\r\n', '\n')}`,
        },
      ]);
    });

    it('holds a backtick run and a tilde fence inside the block', () => {
      const notes = ['```\ninside\n```', '~~~', '````` *five*'];
      const doc = read({ ...mockOutput, source_notes: notes });
      expect(doc.blocks.filter((block) => block.kind === 'code').map((b) => b.text)).toEqual([
        notes.join('\n'),
      ]);
      expect(doc.emphasis).toEqual([]);
    });
  });

  describe('multi-line summaries', () => {
    /** Book 503 carries this as its only summary; a blank line used to split the paragraph. */
    const withBlankLine =
      '"The Blue Fairy Book" by Andrew Lang is a collection of fairy tales published in 1889.\n\nThis groundbreaking volume launched a revolutionary series.';

    it('holds a blank line in one paragraph (503)', () => {
      const doc = read({ ...mockOutput, summary: withBlankLine, summaries: [withBlankLine] });
      expect(doc.blocks).toContainEqual({
        container: undefined,
        kind: 'paragraph',
        text: `Summary: ${withBlankLine}\nSource notes: Not available\nAdditional summaries: None`,
      });
    });

    it('keeps a blank line inside its list item as an additional summary', () => {
      const doc = read({
        ...mockOutput,
        summary: 'First.',
        summaries: ['First.', withBlankLine, 'Last.'],
        formats: {},
      });
      expect(doc.blocks.filter((block) => block.container === 'list')).toEqual([
        { container: 'list', kind: 'paragraph', text: withBlankLine },
        { container: 'list', kind: 'paragraph', text: 'Last.' },
      ]);
    });

    it('keeps lines that read as block syntax inside the list item past the first break', () => {
      const blocky = 'one\n\n2. two\n- three\n> four\n# five\n    six\n```\n---\n\n\nseven';
      const doc = read({
        ...mockOutput,
        summary: 'First.',
        summaries: ['First.', blocky, 'Last.'],
        formats: {},
      });
      expect(doc.blocks.filter((block) => block.container === 'list')).toEqual([
        { container: 'list', kind: 'paragraph', text: blocky },
        { container: 'list', kind: 'paragraph', text: 'Last.' },
      ]);
      expect(doc.blocks.filter((block) => block.kind === 'code')).toEqual([]);
    });
  });

  describe('formats', () => {
    it('parses each entry to a link: the MIME key as text, the URL as destination', () => {
      expect(read(mockOutput).links).toEqual([
        {
          href: 'https://www.gutenberg.org/ebooks/1342.txt.utf-8',
          label: 'text/plain; charset=utf-8',
        },
        { href: 'https://www.gutenberg.org/ebooks/1342.html', label: 'text/html' },
        {
          href: 'https://www.gutenberg.org/ebooks/1342.epub.noimages',
          label: 'application/epub+zip',
        },
      ]);
    });

    it('keeps a URL holding spaces and parentheses as one destination', () => {
      const url = 'https://www.gutenberg.org/files/1/a b (c).pdf';
      expect(read({ ...mockOutput, formats: { 'application/pdf': url } }).links).toEqual([
        { href: url, label: 'application/pdf' },
      ]);
    });

    it.each(['javascript:alert(1)', 'data:text/html,x', '/files/1.txt', 'not a url'])(
      'renders %s as literal text with no link',
      (url) => {
        const doc = read({ ...mockOutput, formats: { 'text/html': url } });
        expect(doc.links).toEqual([]);
        expect(doc.blocks).toContainEqual({
          container: 'list',
          kind: 'paragraph',
          text: `text/html (${url})`,
        });
      },
    );

    it('states an empty map like every other empty collection (69279)', () => {
      const text = render({
        ...mockOutput,
        formats: {},
        files: [],
        files_total: 0,
        files_offset: 0,
        files_next_offset: null,
      });
      expect(text).toContain('**Formats:** None');
      expect(text).toContain('**Files:** None');
      expect(text.trimEnd().endsWith('**Files:** None')).toBe(true);
    });
  });

  describe('files read-back (#103)', () => {
    it('renders links with spaces/parentheses, byte sizes, null size, and non-http(s) URLs cleanly', () => {
      const spaced = 'https://www.gutenberg.org/files/1/a b (c).mp3';
      const book: BookOutput = {
        ...mockOutput,
        formats: {},
        files: [
          { mime_type: 'audio/mpeg', url: spaced, size_bytes: 0 },
          { mime_type: 'text/plain', url: 'https://x.test/one.txt', size_bytes: 1 },
          { mime_type: ACTIVE_MARKDOWN, url: 'https://x.test/track.ogg', size_bytes: null },
          { mime_type: 'text/html', url: 'javascript:alert(1)', size_bytes: 42 },
          { mime_type: 'text/plain', url: '/files/1.txt', size_bytes: 99 },
        ],
        files_total: 108,
        files_offset: 0,
        files_next_offset: 100,
      };
      const doc = read(book);
      expect(doc.links).toEqual([
        { href: spaced, label: 'audio/mpeg' },
        { href: 'https://x.test/one.txt', label: 'text/plain' },
        { href: 'https://x.test/track.ogg', label: ACTIVE_MARKDOWN },
      ]);
      expect(doc.text).toBe(wantPage(book));
      expect(doc.text).toContain('text/plain | 1 byte\n');
      expect(doc.blocks.at(-1)).toEqual({
        container: undefined,
        kind: 'paragraph',
        text: 'More files available; call gutenberg_get_book with files_offset: 100.',
      });
    });

    it('reads any hostile file list, size_bytes, and paging state back cleanly', async () => {
      const fileEntry = fc.record({
        mime_type: hostileLine,
        url: fc.oneof(
          hostileLine.map((path) => `https://x.test/${path}`),
          fc.constantFrom('javascript:alert(1)', 'data:text/html,x', '/files/1.txt', 'not a url'),
        ),
        size_bytes: fc.constantFrom(null, 0, 1, 12345, 9007199254740991),
      });
      const filesState = fc.oneof(
        fc.record({
          files: fc.constant(null),
          files_total: fc.constant(null),
          files_offset: fc.constantFrom(0, 100),
          files_next_offset: fc.constant(null),
        }),
        fc.record({
          files: fc.constant<NonNullable<BookOutput['files']>>([]),
          files_total: fc.constantFrom(0, 108),
          files_offset: fc.constantFrom(0, 200),
          files_next_offset: fc.constant(null),
        }),
        fc
          .tuple(
            fc.array(fileEntry, { minLength: 1, maxLength: 4 }),
            fc.constantFrom(0, 100),
            fc.boolean(),
          )
          .map(([files, offset, hasMore]) => ({
            files,
            files_total: offset + files.length + (hasMore ? 50 : 0),
            files_offset: offset,
            files_next_offset: hasMore ? offset + files.length : null,
          })),
      );
      await fc.assert(
        fc.property(filesState, (state) => {
          const generated: BookOutput = { ...mockOutput, formats: {}, ...state };
          const doc = read(generated);
          expect(doc.text).toBe(wantPage(generated));
          const expectedLinks = (state.files ?? [])
            .filter((f) => f.url.startsWith('https://'))
            .map((f) => ({ href: f.url, label: f.mime_type }));
          expect(doc.links).toEqual(expectedLinks);
        }),
        PROPERTY_RUNS,
      );
    });
  });

  it('reads any metadata back through the assembled page, joins included', async () => {
    const name = fc.record({
      name: hostileLine,
      birth_year: fc.constantFrom(null, 1775),
      death_year: fc.constantFrom(null, 1817),
    });
    /** A final lone CR joins the LF the fence adds into one CRLF, so it reads back as nothing. */
    const note = hostileText.filter((text) => !text.endsWith('\r'));
    const book = fc
      .record({
        title: hostileLine,
        media_type: hostileLine,
        authors: fc.array(
          name.map((person) => ({ ...person, ...authorExtras })),
          { maxLength: 2 },
        ),
        translators: fc.array(name, { maxLength: 2 }),
        editors: fc.array(name, { maxLength: 2 }),
        languages: fc.array(hostileLine, { maxLength: 2 }),
        subjects: fc.array(hostileLine, { maxLength: 3 }),
        bookshelves: fc.array(hostileLine, { maxLength: 3 }),
        summaries: fc.array(hostileText, { maxLength: 3 }),
        source_notes: fc.option(fc.array(note, { maxLength: 3 }), { nil: null }),
      })
      .map((fields) => ({ ...mockOutput, ...fields, summary: fields.summaries[0] ?? null }));
    await fc.assert(
      fc.property(book, (generated) => {
        expect(read(generated).text).toBe(wantPage(generated));
      }),
      PROPERTY_RUNS,
    );
  });

  it('reads any MIME key and http(s) URL back as a link', async () => {
    await fc.assert(
      fc.property(hostileLine, hostileLine, (mime, path) => {
        const url = `https://x.test/${path}`;
        expect(read({ ...mockOutput, formats: { [mime]: url } }).links).toEqual([
          { href: url, label: mime },
        ]);
      }),
      PROPERTY_RUNS,
    );
  });

  it('leaves a multi-value list with nothing to encode byte-identical', () => {
    const text = render({
      ...mockOutput,
      subjects: ['Love stories -- Fiction', 'England -- Fiction'],
    });
    expect(text).toContain('**Subjects:** Love stories -- Fiction; England -- Fiction');
  });

  /** The `; ` separator is escaped with its values, so an unterminated entity cannot complete there. */
  it.each<[string, string[]]>([
    ['a named entity', ['AT&amp', 'b']],
    ['a decimal reference', ['&#35', 'b']],
    ['a hexadecimal reference', ['&#x23', 'b']],
    ['consecutive entities', ['&lt', '&gt', '&amp']],
    ['entities among plain values', ['AT&amp', '&#35', 'tail']],
    ['an ampersand before the separator', ['a&', 'b']],
    ['a value that already holds a reference', ['&amp;&amp', 'b']],
    ['a trailing backslash', ['a\\', 'b']],
    ['a trailing space', ['a ', 'b']],
    ['a trailing hash', ['a #', 'b']],
    ['a trailing line break', ['a\n', 'b']],
    ['syntax only the separator closes', ['*a', 'b*']],
    ['a value of whitespace', [' ', 'b']],
    ['edge whitespace on the last value', ['a', 'b  ']],
  ])('reads %s back through the subject and bookshelf separator', (_case, values) => {
    const book = { ...mockOutput, subjects: values, bookshelves: values };
    expect(read(book).text).toBe(wantPage(book));
  });
});

// ── Catalog outage contract (#12) ────────────────────────────────────────────

describe('gutenbergGetBook — catalog_unavailable', () => {
  it('surfaces the declared reason and recovery hint on both client surfaces', async () => {
    mockGutendexService.getBook.mockImplementation((_id: number, ctx: Context) =>
      Promise.reject(
        serviceUnavailable('The Project Gutenberg catalog did not respond for book 1342.', {
          reason: 'catalog_unavailable',
          ...ctx.recoveryFor('catalog_unavailable'),
        }),
      ),
    );

    const result = await runToolContract(gutenbergGetBook, { id: 1342 });
    const structured = result.structuredContent as {
      error: { code: number; message: string; data?: Record<string, unknown> };
    };
    const [firstBlock] = result.content ?? [];
    const text = (firstBlock as { text: string }).text;

    expect(result.isError).toBe(true);
    expect(structured.error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(structured.error.data).toMatchObject({
      reason: 'catalog_unavailable',
      recovery: { hint: expect.any(String) },
    });
    expect(text).toContain('Recovery:');
    expect(text).not.toContain('gutendex.com');
  });
});

// ── Per-book RDF lookup through the real service (#58, #59) ──────────────────
//
// The classifier is tabled at its own seam in the service suite; these prove the
// tool's wiring end to end, one case per outcome, with the real service behind a
// fetch fake. No catalog mirror is initialized here, so every lookup is a miss.

const MIRROR_HOST = 'https://mirror.test';
const rdfUrl = (id: number) => `${MIRROR_HOST}/cache/epub/${id}/pg${id}.rdf`;
const readRdf = (id: number) =>
  readFileSync(new URL(`../fixtures/catalog-mirror/rdf/pg${id}.rdf`, import.meta.url), 'utf8');

/** The recovery this tool declares for a reason. */
function declared(reason: string): string | undefined {
  return (gutenbergGetBook.errors as readonly { reason: string; recovery: string }[]).find(
    (entry) => entry.reason === reason,
  )?.recovery;
}

/** Text a client reads from a result's `content[]`. */
function clientText(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return readBack(contentText(result)).text;
}

describe('gutenbergGetBook — per-book RDF lookup', () => {
  let http: FetchMockHarness;

  beforeEach(async () => {
    const { GutendexService } = await vi.importActual<
      typeof import('@/services/gutendex/gutendex-service.js')
    >('@/services/gutendex/gutendex-service.js');
    const service = new GutendexService({} as AppConfig, createInMemoryStorage(), {
      gutendexBaseUrl: 'https://catalog.test/books/',
      gutenbergTextBaseUrl: MIRROR_HOST,
      mirrorPath: ':memory:',
    });
    mockGutendexService.getBookWithProvenance.mockImplementation((id: number, ctx: Context) =>
      service.getBookWithProvenance(id, ctx),
    );
    http = createFetchMock();
    http.install();
  });

  afterEach(() => {
    http.restore();
    mockGutendexService.getBookWithProvenance.mockReset();
    vi.useRealTimers();
  });

  it('returns a book the mirror lacks from its RDF record, source notes included', async () => {
    /** The published record carries no note, so the case adds one to the copy it serves. */
    const note = 'A bibliographic note on this edition.';
    const rdf = readRdf(79964).replace(
      '</pgterms:ebook>',
      `<dcterms:description>${note}</dcterms:description></pgterms:ebook>`,
    );
    http.route({ match: rdfUrl(79964), respond: () => new Response(rdf) });

    const result = await runToolContract(gutenbergGetBook, { id: 79964 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      id: 79964,
      title: 'Mothers still',
      source_notes: [note],
      is_readable: true,
      catalogSource: 'rdf',
      catalogAsOf: null,
    });
    expect(clientText(result)).toContain(note);
    expect(clientText(result)).toContain('Catalog source: rdf\nCatalog as of: null');
    expect(http.calls.map((call) => call.request.url)).toEqual([rdfUrl(79964)]);
  });

  it('pages all 108 files of audiobook 19466 across calls with one upstream RDF fetch (#103)', async () => {
    http.route({ match: rdfUrl(19466), respond: () => new Response(readRdf(19466)) });
    /** Share one tenant state across all three pages, as a running server shares core.storage. */
    const ctx = createMockContext({ errors: gutenbergGetBook.errors });

    const page1 = gutenbergGetBook.output.parse(
      await gutenbergGetBook.handler(gutenbergGetBook.input.parse({ id: 19466 }), ctx),
    );
    expect(page1.files).toHaveLength(100);
    expect(page1.files_total).toBe(108);
    expect(page1.files_offset).toBe(0);
    expect(page1.files_next_offset).toBe(100);
    expect(page1.formats['audio/mpeg']).toBe(
      'https://www.gutenberg.org/files/19466/19466-mp3/19466-mp3-00.mp3',
    );
    const text1 = readBack((gutenbergGetBook.format!(page1)[0] as { text: string }).text).text;
    expect(text1).toContain('Files (showing 100 of 108, offset 0):');
    expect(text1).toContain(
      'More files available; call gutenberg_get_book with files_offset: 100.',
    );

    const page2 = gutenbergGetBook.output.parse(
      await gutenbergGetBook.handler(
        gutenbergGetBook.input.parse({ id: 19466, files_offset: 100 }),
        ctx,
      ),
    );
    expect(page2.files).toHaveLength(8);
    expect(page2.files_total).toBe(108);
    expect(page2.files_offset).toBe(100);
    expect(page2.files_next_offset).toBeNull();
    expect(page2.files?.filter((f) => f.mime_type === 'application/zip')).toHaveLength(4);
    const text2 = readBack((gutenbergGetBook.format!(page2)[0] as { text: string }).text).text;
    expect(text2).toContain('Files (showing 8 of 108, offset 100):');
    expect(text2).not.toContain('More files available');

    const pastEnd = gutenbergGetBook.output.parse(
      await gutenbergGetBook.handler(
        gutenbergGetBook.input.parse({ id: 19466, files_offset: 200 }),
        ctx,
      ),
    );
    expect(pastEnd).toMatchObject({
      files: [],
      files_total: 108,
      files_offset: 200,
      files_next_offset: null,
    });
    const text3 = readBack((gutenbergGetBook.format!(pastEnd)[0] as { text: string }).text).text;
    expect(text3).toContain('Files (showing 0 of 108, offset 200): None');

    /** All three pages share the single cached v4 record — zero extra upstream requests. */
    expect(http.calls.map((call) => call.request.url)).toEqual([rdfUrl(19466)]);
    expect(await ctx.state.get('gutenberg/book/v4/19466')).not.toBeNull();
  });

  it('returns files: [] and files_total: 0 on a 0-file RDF record (69279) (#103)', async () => {
    http.route({ match: rdfUrl(69279), respond: () => new Response(readRdf(69279)) });

    const result = await runToolContract(gutenbergGetBook, { id: 69279 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      id: 69279,
      formats: {},
      files: [],
      files_total: 0,
      files_offset: 0,
      files_next_offset: null,
    });
    expect(clientText(result)).toContain('Formats: None\n\nFiles: None');
    expect(http.calls).toHaveLength(1);
  });

  it('fails an ID with no RDF record as not_found after one request', async () => {
    http.route({
      match: rdfUrl(99999999),
      respond: () => new Response('<html>404 Not Found</html>', { status: 404 }),
    });

    const result = await runToolContract(gutenbergGetBook, { id: 99999999 });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        message: 'No book found with Gutenberg ID 99999999.',
        data: { reason: 'not_found', recovery: { hint: declared('not_found') } },
      },
    });
    expect(clientText(result)).toContain(`Recovery: ${declared('not_found')}`);
    expect(http.calls).toHaveLength(1);
  });

  it('fails a refused lookup as catalog_rejected after one request, naming no host on either surface', async () => {
    http.route({
      match: rdfUrl(99999999),
      respond: () => new Response('<html>403 Forbidden</html>', { status: 403 }),
    });

    const result = await runToolContract(gutenbergGetBook, { id: 99999999 });

    expect(result.isError).toBe(true);
    const hint = declared('catalog_rejected');
    expect(hint).toEqual(expect.any(String));
    expect(result.structuredContent).toEqual({
      error: {
        code: JsonRpcErrorCode.Forbidden,
        message: 'The Project Gutenberg catalog rejected the lookup for book 99999999.',
        data: { reason: 'catalog_rejected', recovery: { hint } },
      },
    });
    expect(clientText(result)).toBe(
      `Error: The Project Gutenberg catalog rejected the lookup for book 99999999.\n\nRecovery: ${hint}\n\n(reason catalog_rejected)`,
    );
    for (const leak of ['mirror.test', '://', '403 Forbidden']) {
      expect(JSON.stringify(result)).not.toContain(leak);
    }
    expect(http.calls).toHaveLength(1);
  });

  it('fails an unreadable record as catalog_unavailable with no parser text on either surface', async () => {
    vi.useFakeTimers();
    http.route({ match: rdfUrl(84), respond: () => new Response(readRdf(84).slice(0, 2971)) });

    const pending = runToolContract(gutenbergGetBook, { id: 84 });
    await vi.advanceTimersByTimeAsync(16_000);
    const result = await pending;

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'The Project Gutenberg catalog did not respond for book 84.',
        data: {
          reason: 'catalog_unavailable',
          recovery: { hint: declared('catalog_unavailable') },
          retryable: true,
        },
      },
    });
    expect(JSON.stringify(result.content)).toContain('(reason catalog_unavailable · retryable)');
    for (const leak of ['mirror.test', '://', 'readTagExp', 'dcterms']) {
      expect(JSON.stringify(result)).not.toContain(leak);
    }
    expect(http.calls.length).toBeGreaterThan(0);
    expect(http.calls.every((call) => call.request.url === rdfUrl(84))).toBe(true);
  });
});
