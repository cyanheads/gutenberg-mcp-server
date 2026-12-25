/**
 * @fileoverview Tool for retrieving the plain-text content of a Project Gutenberg book,
 * stripped of license boilerplate, with offset/limit chunking for context-budget management.
 * @module mcp-server/tools/definitions/gutenberg-get-text
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  getGutenbergTextService,
  MATCH_PAGE_SIZE,
  READING_UPSTREAM_BUDGET_MS,
} from '@/services/gutenberg-text/gutenberg-text-service.js';
import type { PassageMatch } from '@/services/gutenberg-text/types.js';
import { getGutendexService } from '@/services/gutendex/gutendex-service.js';

export const gutenbergGetText = tool('gutenberg_get_text', {
  title: 'Get Gutenberg Book Text',
  description:
    'Retrieve the plain-text content of a Project Gutenberg book, stripped of the standard license header and footer. Front matter such as producer credits, the title page, contents, and prefaces stays in the text. For long works — novels routinely run 500KB–2MB — use offset and limit to read in chunks rather than fetching the whole book at once, or pass find to jump to a known passage without paging. The response reports totalChars and remainingChars for reliable pagination, textUpdated for the revision those offsets belong to, and copyright for the edition\'s catalog copyright status. Prefers UTF-8 plain text; falls back to an HTML edition converted to text; refuses audio books (media_type "Sound") with a clear error.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  inputAliases: { book_id: 'id' },

  input: z.object({
    id: z
      .number()
      .int()
      .positive()
      .describe(
        'Project Gutenberg book ID. Use gutenberg_search_books or gutenberg_get_book to find IDs. Example: 1342 for Pride and Prejudice, 2600 for War and Peace, 84 for Frankenstein.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Offset into the stripped literary text at which to start reading, in UTF-16 code units: most characters count as one, and one outside the Basic Multilingual Plane, such as an emoji, as two. 0 returns the beginning of the work. To read subsequent chunks, use offset = prior_offset + prior_length (the length field from the previous response — NOT offset + limit, because the actual returned length may be slightly less than limit due to paragraph-boundary trimming). An offset inside a two-unit character starts at that character. With find, the search starts here and the returned chunk starts at the match.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(20000)
      .describe(
        'Requested maximum length in UTF-16 code units. Default 20,000; requests above 50,000 are capped locally at 50,000. Paragraph-boundary trimming may return less than the applied limit — use length for continuation. Trimming never cuts before a find match ends. A chunk never splits a character, so length can be one less than limit, or 2 when limit is 1.',
      ),
    find: z
      .string()
      .trim()
      .optional()
      .describe(
        'A passage to locate instead of paging to it: the response starts at the first occurrence at or after offset and adds match, and an absent passage fails with passage_not_found rather than returning other text. Matching ignores letter case and whitespace around find. Any run of spaces, tabs, or line breaks matches any other such run, so a hard-wrapped line still matches. Straight and curly quotes match each other. Accents count: "cafe" does not match "café". Everything else is literal, with no wildcards or patterns, so an italic word stored as _word_ needs its underscores. A match can sit inside a longer word unless whole_words is true. A blank find is an ordinary read.',
      ),
    all_matches: z
      .boolean()
      .optional()
      .describe(
        `With a nonblank find, return up to ${MATCH_PAGE_SIZE} non-overlapping match offsets in match.offsets and the surrounding stored line for each in match.contexts (cut to at most 80 UTF-16 code units per side). When offsetsTruncated is true, repeat the same find and whole_words with all_matches: true and offset = match.nextOffset. laterMatches still counts every occurrence after the first match in this search. Ignored on an ordinary read.`,
      ),
    whole_words: z
      .boolean()
      .optional()
      .describe(
        'With a nonblank find, keep only whole-word matches: a match is skipped when a letter, combining mark, or digit stands on both sides of either of its ends. "mist" then matches in "mist-laden", "mist\'s", and "_mist_", but not in "mistaken". Applies to the first match, laterMatches, and offsets. Text written without spaces between words, such as Chinese, rarely matches. Ignored on an ordinary read.',
      ),
  }),

  output: z.object({
    id: z.number().describe('Gutenberg book ID.'),
    title: z.string().describe('Book title, from the catalog record.'),
    text: z
      .string()
      .describe(
        'The requested chunk of literary text, stripped of Gutenberg license boilerplate. Encoding: UTF-8. Line endings: normalized to LF. In text converted from HTML, an equation the edition stores with its TeX source appears in place as that TeX. Print page-number markers are omitted, and superscripts/subscripts read as ^2, ^{...}, or _{...} (ordinals directly after a digit and [...] stay plain).',
      ),
    offset: z
      .number()
      .describe(
        'Where this chunk begins, in UTF-16 code units: the match start when find matched, or one before the requested offset when that fell inside a character.',
      ),
    length: z
      .number()
      .describe(
        'Length of this chunk in UTF-16 code units. Can be 2 when limit is 1, since a character is never split.',
      ),
    requestedLimit: z
      .number()
      .describe(
        'Positive integral limit requested by the caller, in UTF-16 code units, before capping.',
      ),
    appliedLimit: z
      .number()
      .describe('Limit applied to this chunk, in UTF-16 code units, at most 50,000.'),
    totalChars: z
      .number()
      .describe(
        'Total length of the stripped literary text in UTF-16 code units. Use with offset and length to determine progress and plan subsequent calls.',
      ),
    remainingChars: z
      .number()
      .describe(
        'UTF-16 code units remaining after this chunk (totalChars - offset - length). 0 means this chunk includes the end of the book.',
      ),
    hasMore: z
      .boolean()
      .describe(
        'True if there is more text after this chunk. When true, call again with offset = offset + length and no find.',
      ),
    textUpdated: z
      .string()
      .nullable()
      .describe(
        'Date (YYYY-MM-DD) on the "Most recently updated" line of the source file\'s header, naming the revision that offsets in this text belong to. Null when the header has no such line, or none that gives one clear date. This is not the ebook release date.',
      ),
    copyright: z
      .boolean()
      .nullable()
      .describe(
        'Copyright status: false = public domain in the USA, true = under copyright, null = unknown.',
      ),
    provenance: z
      .string()
      .describe('One-line source note with Project Gutenberg ID, title, and license URL.'),
    sourceFormat: z
      .enum(['text/plain; charset=utf-8', 'text/plain; charset=us-ascii', 'text/html'])
      .describe(
        'The format that was fetched. "text/html" indicates HTML-to-text conversion was applied because no plain-text format was available.',
      ),
    match: z
      .object({
        offset: z
          .number()
          .describe('Start of the match, in UTF-16 code units like offset and totalChars.'),
        length: z
          .number()
          .describe(
            'UTF-16 code units the match spans in the stored text. Can differ from the length of find, since a whitespace run matches a run of any length.',
          ),
        laterMatches: z
          .number()
          .describe(
            'Non-overlapping occurrences after this one. For a single-match call, repeat the same find and whole_words with offset = match.offset + match.length for the next match.',
          ),
        offsets: z
          .array(z.number())
          .optional()
          .describe(
            `Up to ${MATCH_PAGE_SIZE} non-overlapping match starts, in order from match.offset. Present only with all_matches and a nonblank find.`,
          ),
        contexts: z
          .array(z.string())
          .optional()
          .describe(
            'Stored text from the start of the line where each match in offsets begins to the end of the line where it ends, cut to at most 80 UTF-16 code units on each side of the match without splitting a character. Same order as offsets; present whenever offsets is.',
          ),
        offsetsTruncated: z
          .boolean()
          .optional()
          .describe('Whether further matches follow the last listed offset. Present with offsets.'),
        nextOffset: z
          .number()
          .optional()
          .describe(
            'Exclusive end of the last listed match in the stored text: the offset for the next match page, with the same find and whole_words. Present when offsetsTruncated is true.',
          ),
        wholeWords: z
          .boolean()
          .optional()
          .describe('True when whole_words kept only whole-word matches. Absent otherwise.'),
      })
      .optional()
      .describe('Where find matched. Absent on a read without find.'),
  }),

  errors: [
    {
      reason: 'text_file_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The catalog entry exists but its mirror text file returned HTTP 404.',
      recovery:
        'Inspect gutenberg_get_book for another readable edition; this mirror file is missing.',
      thrownBy: 'service',
    },
    {
      reason: 'text_fetch_rejected',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The mirror permanently rejected this text request.',
      recovery:
        'Inspect gutenberg_get_book for another edition. Repeating the same request will not resolve a permanent mirror rejection.',
      thrownBy: 'service',
    },
    {
      reason: 'text_too_large',
      code: JsonRpcErrorCode.InvalidRequest,
      when: 'The text file is larger than this server can download within one call (over 40 MiB).',
      recovery:
        "This book's text file is too large for this server to download within one call; repeating the call will not help. Search gutenberg_search_books for another edition of the work.",
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'invalid_text_response',
      code: JsonRpcErrorCode.SerializationError,
      when: 'The mirror returned an empty document, HTML on a plain-text path, or recognizable server failure document.',
      recovery:
        'Try another readable edition from gutenberg_search_books; the mirror did not supply a valid text document.',
      thrownBy: 'service',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No book exists with the given ID.',
      recovery:
        'Verify the ID with gutenberg_search_books. The ID must be a positive integer matching a catalog entry.',
    },
    {
      reason: 'audio_book',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The book is an audio recording (media_type "Sound"), not a text book — no literary plain text is available.',
      recovery:
        'This Gutenberg entry is an audio book. Use gutenberg_search_books or gutenberg_get_book to find a text edition of the same work, then call gutenberg_get_text on that ID.',
    },
    {
      reason: 'no_text_format',
      code: JsonRpcErrorCode.NotFound,
      when: 'The book has no UTF-8 plain-text or HTML edition available to read (for example an ASCII-only or PDF/TeX-only entry).',
      recovery:
        'Call gutenberg_get_book to inspect the available formats. The book may only exist as EPUB, PDF/TeX, ASCII-only, or other formats this server cannot read as text.',
    },
    {
      reason: 'offset_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The offset is greater than or equal to totalChars (past the end of the book).',
      recovery:
        "Use an offset less than totalChars. A prior response's remainingChars field shows how much text is left.",
    },
    {
      reason: 'passage_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'find has no occurrence at or after offset, or none that is a whole word when whole_words is true.',
      recovery:
        'Try a shorter phrase, or a lower offset if the passage may sit earlier in the book. Matching ignores letter case, treats any whitespace run as one space, and treats straight and curly quotes alike; accents, dashes, and underscores around italic words must match the text exactly. With whole_words, a phrase found only inside longer words does not match; retry without it to reach those.',
    },
    {
      reason: 'text_fetch_failed',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The Gutenberg mirror had a transient failure, answered a byte-range read inconsistently, or the download did not finish within the remaining upstream allowance.',
      recovery:
        'Project Gutenberg file servers are sometimes slow. Retry after a short delay. If the error persists, the file may be temporarily unavailable.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'catalog_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The catalog record lookup that precedes reading a book did not answer, or returned an unreadable record, within the time this server allows.',
      recovery:
        "This failed before any text was requested: the content mirror did not supply the book's catalog record. Retry later; the same mirror serves the text, so reading cannot succeed until it answers again.",
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'catalog_rejected',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The catalog record lookup that precedes reading a book was refused outright rather than failing temporarily.',
      recovery:
        "Repeating the request will not help: the content mirror refused the book's catalog record before any text was requested. Ask the server operator to check the configured content mirror.",
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const deadlineAtMs = Date.now() + READING_UPSTREAM_BUDGET_MS;
    ctx.log.info('Fetching book text', { id: input.id, offset: input.offset, limit: input.limit });

    // Step 1: Fetch book metadata to validate media_type and resolve format URL
    const book = await getGutendexService()
      .getBook(input.id, ctx, deadlineAtMs)
      .catch((err: unknown) => {
        if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
          throw ctx.fail('not_found', `No book found with Gutenberg ID ${input.id}.`);
        }
        throw err;
      });

    // Guard: refuse audio books
    if (book.media_type === 'Sound') {
      throw ctx.fail(
        'audio_book',
        `Book ${input.id} is an audio recording (media_type "Sound") — no literary text is available.`,
      );
    }

    // Guard: ensure at least one mirror-servable format exists. Mirrors
    // resolveTextUrl's own preference (utf-8, then html) — us-ascii has no
    // compliant mirror path, so it's intentionally excluded here too. This
    // lets an ASCII-only book fail fast with a full recovery hint instead of
    // falling through to the service's bare no_text_format throw.
    const hasText = 'text/plain; charset=utf-8' in book.formats || 'text/html' in book.formats;
    if (!hasText) {
      throw ctx.fail(
        'no_text_format',
        `Book ${input.id} has no UTF-8 plain-text or HTML format available.`,
        { ...ctx.recoveryFor('no_text_format') },
      );
    }

    // Step 2: Fetch and cache the full stripped text (or retrieve from cache)
    const cached = await getGutenbergTextService().fetchAndCacheText(
      book,
      input.id,
      ctx,
      deadlineAtMs,
    );

    // Guard: offset past end of book
    if (input.offset >= cached.text.length) {
      throw ctx.fail(
        'offset_out_of_range',
        `Offset ${input.offset} is past the end of the book (totalChars: ${cached.text.length}).`,
      );
    }

    /**
     * Step 3: Locate the passage. ctx.state checks the signal before its read, not
     * after, and no abort can land once the scan holds the event loop: check here.
     */
    let match: PassageMatch | undefined;
    if (input.find) {
      ctx.signal.throwIfAborted();
      match = getGutenbergTextService().findPassage(cached, input.find, input.offset, {
        allMatches: input.all_matches,
        wholeWords: input.whole_words,
      });
      if (!match) {
        throw ctx.fail(
          'passage_not_found',
          `Book ${input.id} has no ${input.whole_words ? 'whole-word ' : ''}occurrence of the passage at or after offset ${input.offset}.`,
        );
      }
    }

    // Step 4: Chunk the text
    const appliedLimit = Math.min(input.limit, 50000);
    const chunk = match
      ? getGutenbergTextService().chunkText(cached, match.offset, appliedLimit, match.length)
      : getGutenbergTextService().chunkText(cached, input.offset, appliedLimit);

    const provenance = `Project Gutenberg eBook #${input.id}: ${book.title} — https://www.gutenberg.org/ebooks/${input.id} — License: www.gutenberg.org/license`;

    return {
      id: input.id,
      title: book.title,
      text: chunk.text,
      offset: chunk.offset,
      length: chunk.length,
      requestedLimit: input.limit,
      appliedLimit,
      totalChars: chunk.totalChars,
      remainingChars: chunk.remainingChars,
      hasMore: chunk.hasMore,
      textUpdated: cached.textUpdated,
      copyright: book.copyright,
      provenance,
      sourceFormat: chunk.sourceFormat,
      ...(match && { match }),
    };
  },

  format: (result) => {
    const lines: string[] = [];

    lines.push(`_${escapeMarkdownInline(result.provenance)}_`);
    lines.push('');
    lines.push(`**[${result.id}]** ${escapeMarkdownInline(result.title)}`);
    lines.push('');

    const end = result.offset + result.length;
    lines.push(
      `**Characters ${result.offset.toLocaleString()}–${(end - 1).toLocaleString()} of ${result.totalChars.toLocaleString()}** | Length: ${result.length.toLocaleString()} UTF-16 code units | ${result.remainingChars.toLocaleString()} remaining | hasMore: ${result.hasMore} | Format: ${result.sourceFormat}`,
    );
    lines.push('');
    lines.push('---');
    const copyrightLabel =
      result.copyright === false
        ? 'Public Domain (USA)'
        : result.copyright === true
          ? 'Under Copyright'
          : 'Unknown';
    lines.push(
      `Requested limit: ${result.requestedLimit.toLocaleString()} | Applied limit: ${result.appliedLimit.toLocaleString()} | Text last updated: ${result.textUpdated ?? 'Not available'} | Copyright: ${copyrightLabel}`,
    );
    lines.push('');
    const fenceFor = (text: string) => {
      let longestRun = 0;
      let run = 0;
      for (const character of text) {
        run = character === '`' ? run + 1 : 0;
        longestRun = Math.max(longestRun, run);
      }
      return '`'.repeat(Math.max(3, longestRun + 1));
    };
    if (result.match) {
      const {
        offset,
        length,
        laterMatches,
        offsets,
        contexts,
        offsetsTruncated,
        nextOffset,
        wholeWords,
      } = result.match;
      const page = offsets
        ? ` | Offsets: [${offsets.join(', ')}] | Offsets truncated: ${offsetsTruncated}`
        : '';
      const continuation = nextOffset === undefined ? '' : ` | Next offset: ${nextOffset}`;
      const rule = wholeWords === undefined ? '' : ` | Whole words: ${wholeWords}`;
      lines.push(
        `**Match:** offset ${offset.toLocaleString()} | length ${length.toLocaleString()} | ${laterMatches.toLocaleString()} later${page}${continuation}${rule}`,
      );
      if (offsets && contexts) {
        const contextBody = offsets
          .map((pos, index) => `${pos}: ${contexts[index] ?? ''}`)
          .join('\n');
        const ctxFence = fenceFor(contextBody);
        lines.push(`${ctxFence}text\n${contextBody}\n${ctxFence}`);
      }
      lines.push('');
    }
    const fence = fenceFor(result.text);
    lines.push(`${fence}text\n${result.text}\n${fence}`);
    lines.push('');
    lines.push('---');

    if (result.hasMore) {
      lines.push('');
      lines.push(
        `_Call \`gutenberg_get_text\` again with id=${result.id}, offset=${end}${result.match ? ', and no find' : ''} to read the next chunk._`,
      );
    } else {
      lines.push('');
      lines.push('_End of book._');
    }

    const sameFind = result.match?.wholeWords ? 'the same find, whole_words=true' : 'the same find';
    if (result.match?.nextOffset !== undefined) {
      lines.push('');
      lines.push(
        `_Call \`gutenberg_get_text\` again with id=${result.id}, ${sameFind}, all_matches=true, and offset=${result.match.nextOffset} for the next match page._`,
      );
    } else if (result.match && !result.match.offsets && result.match.laterMatches > 0) {
      lines.push('');
      lines.push(
        `_Call \`gutenberg_get_text\` again with id=${result.id}, ${sameFind}, and offset=${result.match.offset + result.match.length} for the next occurrence._`,
      );
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
