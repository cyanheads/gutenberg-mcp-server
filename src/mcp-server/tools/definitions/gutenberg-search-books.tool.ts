/**
 * @fileoverview Tool for searching the Project Gutenberg catalog by title, author,
 * topic, language, translator, author lifespan, or a specific list of IDs.
 * @module mcp-server/tools/definitions/gutenberg-search-books
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import { getGutendexService } from '@/services/gutendex/gutendex-service.js';
import { discoveryWindow, normalizeSearchParams } from '@/services/gutendex/types.js';
import {
  catalogAsOfSchema,
  catalogProvenanceTrailer,
  discoveryAuthors,
  discoveryPersonSchema,
  lccSchema,
  renderCatalogList,
  renderNullablePeople,
  renderPeople,
} from '../catalog-output.js';
import {
  discoveryCriteria,
  discoveryFilters,
  discoveryLimit,
  discoveryNotice,
  LANGUAGE_CODE_MESSAGE,
  mirrorSearchFilters,
  unsearchableFilter,
} from '../discovery-criteria.js';

export const gutenbergSearchBooks = tool('gutenberg_search_books', {
  title: 'Search Gutenberg Books',
  description:
    'Search the Project Gutenberg catalog by title or author. The local mirror also searches alternative titles. Filter by author, translator, editor, contributor, table of contents, topic, language, author lifespan, IDs, media type, Library of Congress Classification, MIME prefix or copyright status. Check each filter’s local mirror requirements. Results include authors, translators, editors, media type, classification, download counts and readability. Use gutenberg_get_book for full metadata.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  inputAliases: { language: 'languages' },

  input: z.object({
    ...mirrorSearchFilters,
    media_type: discoveryFilters.media_type,
    lcc: discoveryFilters.lcc,
    mime_type: discoveryFilters.mime_type,
    copyright: discoveryFilters.copyright,
    query: z
      .string()
      .optional()
      .describe(
        'Every word must match the title or an author name as a literal substring. The local mirror also searches alternative titles and ignores case, accents, curly quotes, initial spacing, dashes, and surrounding , ; : " ( ) [ ] (plus ?, !, \' on an empty retry). The live catalog may require accents and accepts at most four words. Example: "dickens expectations".',
      ),
    topic: z
      .string()
      .optional()
      .describe(
        'Phrase to match against subjects and bookshelves, ignoring case and, on the local mirror, accents, curly quotes, initial spacing, and dashes. Example: "detective" matches the "Detective Fiction" bookshelf and "Detective and mystery stories" subject. Separate from query — topic searches categorization metadata, not title/author.',
      ),
    translator: z
      .string()
      .optional()
      .describe(
        'Every nonblank whitespace-separated word must match a translator name as a literal substring, ignoring case, accents, curly quotes, initial spacing, dashes, and surrounding , ; : " ( ) [ ] (plus ?, !, \' on an empty retry); words can land on different translators of one book. Requires the local mirror. Example: "maude" finds the Aylmer and Louise Maude translations.',
      ),
    languages: z
      .array(z.string().min(2).max(3, LANGUAGE_CODE_MESSAGE))
      .optional()
      .describe(
        'Filter to books in any of these catalog language codes, exactly as results report them ("en", not "eng"). Example: ["en"] for English, ["fr", "de"] for French or German, ["enm"] for Middle English.',
      ),
    author_year_start: z
      .number()
      .int()
      .optional()
      .describe(
        'Include only books with an author who has a known birth or death year on or after this year (positive = CE, negative = BCE). With author_year_end, this is the earlier year, or the same one, and one author must meet both bounds.',
      ),
    author_year_end: z
      .number()
      .int()
      .optional()
      .describe(
        'Include only books with an author who has a known birth or death year on or before this year (positive = CE, negative = BCE). With author_year_start, this is the later year, or the same one, and one author must meet both bounds. Example: author_year_start=1800 with author_year_end=1899 returns books with 19th-century authors.',
      ),
    sort: z
      .enum(['popular', 'ascending', 'descending'])
      .default('popular')
      .describe(
        'Result ordering. "popular" (default) sorts by downloads in the last 30 days at the source snapshot, descending. "ascending" and "descending" sort by Gutenberg ID number.',
      ),
    ids: z
      .array(z.number().int().positive())
      .optional()
      .describe(
        'Narrow results to these Gutenberg IDs, intersected with other filters. An empty list selects nothing; omit for unrestricted IDs. Use gutenberg_get_book for full single-ID metadata.',
      ),
    page: z
      .number()
      .int()
      .positive()
      .default(1)
      .describe(
        'One-indexed page at the applied limit. Keep the filters and limit fixed between pages.',
      ),
    limit: discoveryLimit,
  }),

  output: z.object({
    requestedLimit: z.number().describe('Positive integral book limit requested before capping.'),
    appliedLimit: z.number().describe('Book limit applied locally, at most 32.'),
    books: z
      .array(
        z
          .object({
            id: z
              .number()
              .describe(
                'Gutenberg ID — pass to gutenberg_get_book for the full record or gutenberg_get_text to read the book.',
              ),
            title: z.string().describe('Book title.'),
            authors: z
              .array(
                z
                  .object({
                    name: z.string().describe('Author name in "Last, First" format.'),
                    birth_year: z
                      .number()
                      .nullable()
                      .describe('Author birth year, or null if unknown.'),
                    death_year: z
                      .number()
                      .nullable()
                      .describe('Author death year, or null if unknown or still living.'),
                  })
                  .describe('Author entry.'),
              )
              .describe('Author(s) of the work.'),
            translators: z
              .array(discoveryPersonSchema)
              .describe('Translator(s) of the work. Empty when none are credited.'),
            editors: z
              .array(discoveryPersonSchema)
              .nullable()
              .describe(
                'Editor(s) of the work. [] means none are credited; null means unavailable from an older live catalog.',
              ),
            languages: z.array(z.string()).describe('Catalog language codes for this edition.'),
            subjects: z.array(z.string()).describe('Library of Congress subject headings.'),
            media_type: z.string().describe('Catalog media type, such as "Text" or "Sound".'),
            lcc: lccSchema,
            download_count: z
              .number()
              .describe('Downloads in the last 30 days at the source snapshot.'),
            has_plain_text: z
              .boolean()
              .describe(
                'True for Text records with UTF-8 plain text; HTML-only editions can still have is_readable=true.',
              ),
            is_readable: z
              .boolean()
              .describe(
                'Eligible Text record with UTF-8 plain text, or HTML without audio formats. Does not guarantee the mirror file exists.',
              ),
          })
          .describe('Book entry.'),
      )
      .describe('Matching books, ordered by the sort parameter.'),
    totalCount: z
      .number()
      .describe(
        'Number of known matches across all pages. Check the notice for partial RDF coverage.',
      ),
    page: z.number().describe('Current page number.'),
    hasMore: z.boolean().describe('True if there are additional pages of results.'),
  }),

  enrichment: {
    catalogSource: z
      .enum(['mirror', 'live'])
      .optional()
      .describe('Catalog that answered. Omitted when an empty ID list selects nothing.'),
    catalogAsOf: catalogAsOfSchema.optional(),
    effectiveCriteria: discoveryCriteria.describe(
      'Normalized search criteria, including sort and page defaults.',
    ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance for empty selections, partial RDF coverage, or live catalog limitations.',
      ),
  },
  enrichmentTrailer: {
    ...catalogProvenanceTrailer,
    effectiveCriteria: {
      render: (value) =>
        markdown().text('Search criteria: ').inlineCode(JSON.stringify(value)).build(),
    },
  },

  errors: [
    {
      reason: 'unsearchable_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A query, author, contributor, editor, contents, topic or translator value holds only accents, marks, or dashes, which catalog matching ignores.',
      recovery:
        'Supply searchable text in the field named in the error, or omit that field to search without it.',
    },
    {
      reason: 'reversed_year_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'author_year_start is later than author_year_end.',
      recovery:
        'Put the earlier year in author_year_start and the later year in author_year_end. Write BCE years as negative numbers, so 500 to 400 BCE is -500 to -400.',
    },
    {
      reason: 'filter_requires_mirror',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An author, contributor, editor, contents, media type or LCC filter was supplied while the local mirror could not answer.',
      recovery:
        'Remove the filter named in the error, or ask the server operator to initialize or repair the local catalog mirror.',
      thrownBy: 'service',
    },
    {
      reason: 'translator_requires_mirror',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A translator filter was supplied while the local mirror could not answer.',
      recovery:
        'Remove the translator filter and read translators from gutenberg_get_book, or ask the server operator to initialize or repair the local catalog mirror.',
      thrownBy: 'service',
    },
    {
      reason: 'query_requires_mirror',
      code: JsonRpcErrorCode.ValidationError,
      when: 'More than four query words were supplied while the local mirror could not answer.',
      recovery:
        'Shorten the query to at most four words, or ask the server operator to initialize or repair the local catalog mirror.',
      thrownBy: 'service',
    },
    {
      reason: 'page_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The requested page number is past the last page of results for this query.',
      recovery:
        'Repeat the same search at page 1. Divide totalCount by appliedLimit and round up to find the last page. Keep the same limit and filters.',
    },
    {
      reason: 'catalog_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The Project Gutenberg catalog did not answer within the search deadline, returned an unreadable or incomplete page, or changed while the search was paging.',
      recovery:
        'Retry the same search. If it keeps failing, ask the server operator to check the catalog or initialize the local mirror.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'catalog_rejected',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The live Project Gutenberg catalog refused the search outright rather than failing temporarily.',
      recovery:
        'Repeating the search will not help, and another query is refused the same way. Ask the server operator to check the configured catalog address or initialize the local catalog mirror.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    ctx.signal.throwIfAborted();
    const selectsNothing = input.ids?.length === 0;
    const filter = selectsNothing ? undefined : unsearchableFilter(input);
    if (filter) {
      throw ctx.fail(
        'unsearchable_filter',
        `The ${filter} value holds no searchable text, only accents, marks, or dashes that catalog matching ignores.`,
        { filter },
      );
    }
    const { author_year_start: start, author_year_end: end } = input;
    if (!selectsNothing && start !== undefined && end !== undefined && start > end) {
      throw ctx.fail(
        'reversed_year_range',
        `author_year_start (${start}) is later than author_year_end (${end}).`,
      );
    }
    const criteria = normalizeSearchParams(input);
    ctx.enrich({ effectiveCriteria: discoveryCriteria.parse(criteria) });
    ctx.log.info('Searching Gutenberg catalog', {
      query: input.query,
      topic: input.topic,
      translator: input.translator,
      editor: input.editor,
      languages: input.languages,
      page: input.page,
    });

    const result = await (selectsNothing
      ? Promise.resolve({
          books: [],
          totalCount: 0,
          hasMore: false,
          page: input.page,
          source: 'none' as const,
        })
      : getGutendexService().searchBooks(criteria, ctx)
    ).catch((err: unknown) => {
      // The service tags a page-beyond-range 404 with reason 'page_out_of_range';
      // surface it as a tool-level failure with recovery instead of the raw
      // upstream fetch error. Any other error bubbles unchanged.
      if (
        err instanceof McpError &&
        typeof err.data === 'object' &&
        err.data !== null &&
        (err.data as { reason?: unknown }).reason === 'page_out_of_range'
      ) {
        throw ctx.fail(
          'page_out_of_range',
          `Page ${input.page} is beyond the available results for this search.`,
          { ...ctx.recoveryFor('page_out_of_range') },
        );
      }
      throw err;
    });

    const effectiveCriteria =
      result.source === 'mirror' && result.effectiveParams ? result.effectiveParams : criteria;
    if (effectiveCriteria !== criteria) {
      ctx.enrich({ effectiveCriteria: discoveryCriteria.parse(effectiveCriteria) });
    }
    const notice = await discoveryNotice(effectiveCriteria, result, ctx);
    if (notice) ctx.enrich.notice(notice);
    if (result.source === 'mirror' || result.source === 'live')
      ctx.enrich({ catalogSource: result.source, catalogAsOf: result.catalogAsOf });

    const { requestedLimit, appliedLimit } = discoveryWindow(effectiveCriteria);
    return {
      requestedLimit,
      appliedLimit,
      books: result.books.map((b) => ({
        id: b.id,
        title: b.title,
        authors: discoveryAuthors(b.authors),
        translators: discoveryAuthors(b.translators),
        editors: b.editors === null ? null : discoveryAuthors(b.editors),
        languages: b.languages,
        subjects: b.subjects,
        media_type: b.media_type,
        lcc: b.lcc,
        download_count: b.download_count,
        has_plain_text: b.has_plain_text,
        is_readable: b.is_readable,
      })),
      totalCount: result.totalCount,
      page: result.page,
      hasMore: result.hasMore,
    };
  },

  format: (result) => {
    const lines: string[] = [];
    lines.push(
      `**${result.totalCount.toLocaleString()} books found** (page ${result.page}${result.hasMore ? ', more available' : ''})`,
    );
    lines.push('');
    lines.push(
      `Requested limit: ${result.requestedLimit.toLocaleString()} | Applied limit: ${result.appliedLimit.toLocaleString()}`,
    );
    for (const book of result.books) {
      const authorStr =
        book.authors.length > 0
          ? book.authors
              .map((a) => {
                const years =
                  a.birth_year != null || a.death_year != null
                    ? ` (${a.birth_year ?? '?'}–${a.death_year ?? '?'})`
                    : '';
                return `${escapeMarkdownInline(a.name)}${years}`;
              })
              .join(', ')
          : 'Unknown';
      lines.push(`**[${book.id}]** ${escapeMarkdownInline(book.title)}`);
      lines.push(
        `  Authors: ${authorStr} | Lang: ${book.languages.map(escapeMarkdownInline).join(', ')} | Downloads in the last 30 days (source snapshot): ${book.download_count.toLocaleString()} | Plain text: ${book.has_plain_text ? 'Yes' : 'No'} | Readable: ${book.is_readable ? 'Yes' : 'No'}`,
      );
      lines.push(
        `  Translators: ${renderPeople(book.translators)} | Editors: ${renderNullablePeople(book.editors)}`,
      );
      // Unconditional: structuredContent carries `subjects: []` verbatim, so a
      // content[]-only client needs the empty case stated, not the line dropped.
      lines.push(
        `  Subjects: ${book.subjects.length > 0 ? escapeMarkdownInline(book.subjects.join('; ')) : 'None'}`,
      );
      lines.push(
        `  Media: ${escapeMarkdownInline(book.media_type)} | LCC: ${renderCatalogList(book.lcc)}`,
      );
    }
    if (result.hasMore) {
      lines.push('');
      lines.push(
        `_More results available. Use page=${result.page + 1} with the same limit and filters._`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
