/**
 * @fileoverview Shared discovery criteria for filter echo and executable continuation.
 * @module mcp-server/tools/discovery-criteria
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { getGutendexService } from '@/services/gutendex/gutendex-service.js';
import {
  DEFAULT_DISCOVERY_LIMIT,
  foldCatalogText,
  type SearchParams,
} from '@/services/gutendex/types.js';

/** Actionable item-length error without changing the advertised language schema. */
export const LANGUAGE_CODE_MESSAGE =
  'Use a catalog language code such as "en" or "fr". Pass several codes as separate items.';

/** Known Project Gutenberg catalog media types, ordered by catalog frequency. */
export const CATALOG_MEDIA_TYPES = [
  'Text',
  'Sound',
  'Dataset',
  'Image',
  'MovingImage',
  'Collection',
  'StillImage',
] as const;

const CATALOG_MEDIA_TYPES_LOWER = new Set(CATALOG_MEDIA_TYPES.map((value) => value.toLowerCase()));

/** Shared page size accepted by both discovery tools. */
export const discoveryLimit = z
  .number()
  .int()
  .positive()
  .default(DEFAULT_DISCOVERY_LIMIT)
  .describe('Requested number of books. Default 20; requests above 32 are capped at 32.');

/** Filters shared by search, browse, criteria echo and continuation arguments. */
export const discoveryFilters = {
  media_type: z
    .array(z.string())
    .optional()
    .describe(
      'Any listed catalog media type, matched exactly ignoring case. Catalog media types: Text, Sound, Dataset, Image, MovingImage, Collection, StillImage. Requires the local mirror.',
    ),
  lcc: z
    .array(z.string())
    .optional()
    .describe(
      'Any listed Library of Congress Classification prefix, ignoring case. Example: ["PS", "PR"]. Requires the local mirror.',
    ),
  languages: z
    .array(z.string().min(2).max(3, LANGUAGE_CODE_MESSAGE))
    .optional()
    .describe('Any listed two- or three-letter catalog language code; empty means all languages.'),
  topic: z
    .string()
    .optional()
    .describe(
      'Phrase in a subject or bookshelf, ignoring case and, on the local mirror, accents, curly quotes, initial spacing, and dashes; blank means unset.',
    ),
  mime_type: z
    .string()
    .optional()
    .describe(
      'Literal prefix of a format MIME key, such as "text/plain" or "application/pdf". Type and subtype casing is normalized; parameter suffixes retain literal case. Blank means unset.',
    ),
  copyright: z
    .array(z.enum(['true', 'false', 'null']))
    .optional()
    .describe(
      'Any selected source copyright status: "true" copyrighted, "false" public domain in the USA, "null" unknown. Empty means all statuses; this is not worldwide legal clearance.',
    ),
};

/** Search-only filters shared by input and normalized search criteria. */
export const mirrorSearchFilters = {
  author: z
    .string()
    .optional()
    .describe(
      'Every word must match one creator’s name or aliases, ignoring case, accents, curly quotes, initial spacing, dashes, and surrounding , ; : " ( ) [ ] (plus ?, !, \' on an empty retry). Requires the local mirror.',
    ),
  contributor: z
    .string()
    .optional()
    .describe(
      'Every word must match a credited contributor name outside authors, translators, and editors (use author, translator, or editor for those roles), ignoring case, accents, curly quotes, initial spacing, dashes, and surrounding , ; : " ( ) [ ] (plus ?, !, \' on an empty retry). Requires the local mirror.',
    ),
  editor: z
    .string()
    .optional()
    .describe(
      'Every nonblank word must match an editor name as a literal substring, ignoring case, accents, curly quotes, initial spacing, dashes, and surrounding , ; : " ( ) [ ] (plus ?, !, \' on an empty retry); words can land on different editors of one book. Requires the local mirror.',
    ),
  contents: z
    .string()
    .optional()
    .describe(
      'Literal phrase in the catalog table of contents, ignoring case, accents, curly quotes, initial spacing, dashes, and whitespace runs. Requires the local mirror.',
    ),
};

/** Effective catalog search arguments, including defaults. */
export const discoveryCriteria = z.object({
  ...discoveryFilters,
  ...mirrorSearchFilters,
  query: z
    .string()
    .optional()
    .describe(
      'Every nonblank word must occur in the title or an author name as a literal substring. The local mirror also searches alternative titles and ignores case, accents, curly quotes, initial spacing, dashes, and surrounding , ; : " ( ) [ ] (plus ?, !, \' on an empty retry). Live matching is upstream-defined. More than four words require the local mirror.',
    ),
  translator: z
    .string()
    .optional()
    .describe(
      'Every nonblank word must occur in a translator name as a literal substring, ignoring case, accents, curly quotes, initial spacing, dashes, and surrounding , ; : " ( ) [ ] (plus ?, !, \' on an empty retry). Requires the local mirror. Whitespace separates words.',
    ),
  ids: z
    .array(z.number().int().positive())
    .optional()
    .describe(
      'Restrict to these Gutenberg IDs, intersected with other filters. An empty list selects nothing; omit for unrestricted IDs.',
    ),
  author_year_start: z
    .number()
    .int()
    .optional()
    .describe(
      'An author has a known birth or death year on or after this year (CE positive, BCE negative). With author_year_end, this is the earlier year, or the same one, and one author must meet both bounds.',
    ),
  author_year_end: z
    .number()
    .int()
    .optional()
    .describe(
      'An author has a known birth or death year on or before this year (CE positive, BCE negative). With author_year_start, this is the later year, or the same one, and one author must meet both bounds.',
    ),
  sort: z
    .enum(['popular', 'ascending', 'descending'])
    .default('popular')
    .describe(
      'Popular orders by source-snapshot downloads in the last 30 days, with ID tie-breaks locally; ascending and descending order by Gutenberg ID.',
    ),
  page: z
    .number()
    .int()
    .positive()
    .default(1)
    .describe('One-indexed page using the applied limit.'),
});

/** Text filters matched through the catalog fold. */
const FOLDED_FILTERS = [
  'query',
  'author',
  'contributor',
  'editor',
  'contents',
  'topic',
  'translator',
] as const satisfies readonly (keyof SearchParams)[];

/**
 * The first supplied text filter the catalog fold leaves nothing of, such as a lone accent or dash.
 * Normalization would unset it, so the handlers refuse it. Blank and NUL-only values
 * count as unset.
 */
export function unsearchableFilter(
  input: SearchParams,
): (typeof FOLDED_FILTERS)[number] | undefined {
  return FOLDED_FILTERS.find((field) => {
    const text = input[field]?.replaceAll('\0', '').trim();
    return text && foldCatalogText(text).trim() === '';
  });
}

/** Coverage guidance is included even if the observed result set is empty or truncated. */
const PARTIAL_RDF_NOTICE =
  'RDF metadata coverage is partial. Some catalog rows still need inspection, so the books shown and the match count only reflect known matches. Ask the operator to run mirror refresh before relying on these filters.';

const IGNORED_SENTENCE_PUNCTUATION_NOTICE =
  "No books matched with ?, !, or ' kept; results ignore ?, !, and ' at word ends.";

/** Compose discovery guidance once from the supplied criteria and the source that answered. */
export async function discoveryNotice(
  criteria: SearchParams,
  result: {
    books: { id: number }[];
    source?: string;
    page: number;
    hasMore: boolean;
    partialCoverage?: true;
    ignoredSentencePunctuation?: true;
  },
  ctx: Context,
): Promise<string | undefined> {
  if (criteria.ids?.length === 0)
    return 'The empty ID selection selects no books. Supply one or more IDs, or omit ids to search the catalog.';
  if (result.partialCoverage) {
    const parts = [PARTIAL_RDF_NOTICE];
    if (result.ignoredSentencePunctuation) parts.push(IGNORED_SENTENCE_PUNCTUATION_NOTICE);
    if (
      criteria.ids?.length &&
      result.page === 1 &&
      !result.hasMore &&
      result.books.length < new Set(criteria.ids).size
    ) {
      parts.push('Omitted IDs may still match after refresh.');
    }
    return parts.join(' ');
  }
  const notices: string[] = [];
  if (result.ignoredSentencePunctuation) notices.push(IGNORED_SENTENCE_PUNCTUATION_NOTICE);
  if (
    result.source === 'live' &&
    criteria.author_year_start !== undefined &&
    criteria.author_year_end !== undefined
  )
    notices.push(
      'The live catalog answered, so author_year_start and author_year_end were checked separately: one author can satisfy each bound.',
    );
  if (result.books.length === 0) {
    const filterKeys = [
      'query',
      'author',
      'contributor',
      'editor',
      'contents',
      'topic',
      'translator',
      'languages',
      'mime_type',
      'media_type',
      'lcc',
      'copyright',
      'author_year_start',
      'author_year_end',
      'ids',
    ] as const satisfies readonly (keyof SearchParams)[];
    const filters = filterKeys.filter((key) => criteria[key] !== undefined);
    notices.push(
      `No books matched these criteria.${filters.length ? ` Broaden or remove the supplied filters: ${filters.join(', ')}.` : ''}`,
    );
    if (criteria.mime_type)
      notices.push(
        'MIME filters match prefixes such as "application/pdf" or "text/plain", not file extensions.',
      );
    if (
      criteria.media_type?.length &&
      !criteria.media_type.some((value) => CATALOG_MEDIA_TYPES_LOWER.has(value.toLowerCase()))
    )
      notices.push(
        'Catalog media types are Text, Sound, Dataset, Image, MovingImage, Collection and StillImage.',
      );
    if (result.source === 'mirror' && criteria.query && !criteria.author)
      notices.push('If you are searching for a creator by an alias, use the author filter.');
    const codes = criteria.languages?.filter((code) => code.length === 3);
    if (
      codes?.length &&
      (result.source === 'live' ||
        (result.source === 'mirror' &&
          (await getGutendexService().hasMirrorLanguages(codes, ctx)) === false))
    )
      notices.push('Language codes match exactly: English is "en", not "eng".');
    if (result.source === 'live' && criteria.query && /^\p{ASCII}*$/u.test(criteria.query))
      notices.push(
        'The live catalog may require accents in title or author names; accent-insensitive matching requires the local mirror.',
      );
  }
  if (criteria.ids?.length && result.page === 1 && !result.hasMore) {
    const matched = new Set(result.books.map((book) => book.id));
    const unmatched = [...new Set(criteria.ids)].filter((id) => !matched.has(id));
    if (unmatched.length)
      notices.push(`IDs that matched nothing under these filters: ${unmatched.join(', ')}.`);
  }
  return notices.length ? notices.join(' ') : undefined;
}
