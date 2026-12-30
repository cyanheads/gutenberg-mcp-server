/**
 * @fileoverview The Gutendex page schema, domain types for normalized book records, and
 * the search-parameter normalization both catalog sources share.
 * @module services/gutendex/types
 */

import { z } from '@cyanheads/mcp-ts-core';

const rawPersonSchema = z.object({
  birth_year: z.number().nullable(),
  death_year: z.number().nullable(),
  name: z.string(),
});

const rawBookSchema = z.object({
  authors: z.array(rawPersonSchema),
  bookshelves: z.array(z.string()),
  copyright: z.boolean().nullable(),
  download_count: z.number(),
  /** Gutendex versions from before October 2025 omit this field. */
  editors: z.array(rawPersonSchema).nullish(),
  formats: z.record(z.string(), z.string()),
  id: z.number(),
  languages: z.array(z.string()),
  media_type: z.string(),
  subjects: z.array(z.string()),
  /** Gutendex versions from before January 2025 omit this field. */
  summaries: z.array(z.string()).nullish(),
  /** Nullable in Gutendex's model; the empty string matches a title-less RDF record. */
  title: z
    .string()
    .nullable()
    .transform((title) => title ?? ''),
  translators: z.array(rawPersonSchema),
});

/**
 * One native Gutendex page: the match count and every field the service reads. One
 * unreadable row fails the page, because paging depends on row positions.
 */
export const rawBooksPageSchema = z.object({
  count: z.number().int().nonnegative(),
  next: z.string().nullable().optional(),
  results: z.array(rawBookSchema),
});

/** Raw person record from the Gutendex API (author, translator, editor). */
export type RawPerson = z.infer<typeof rawPersonSchema>;

/** Raw book record from the Gutendex API. */
export type RawBook = z.infer<typeof rawBookSchema>;

/** Raw paginated list response from Gutendex. */
export type RawBooksPage = z.infer<typeof rawBooksPageSchema>;

/** Normalized person (author / translator / editor). */
export interface Person {
  birth_year: number | null;
  death_year: number | null;
  name: string;
}

/** Creator credit with authority metadata inspected from RDF or unavailable. */
export interface Author extends Person {
  aliases: string[] | null;
  webpage: string | null;
}

/** An RDF agent credit outside the dedicated editor and translator lists. */
export interface Contributor extends Person {
  role: string;
}

/** One file listed in a book's RDF record (`pgterms:file`). */
export interface BookFile {
  mime_type: string;
  size_bytes: number | null;
  url: string;
}

/** Normalized book record with computed fields. */
export interface Book {
  alternative_titles: string[] | null;
  authors: Author[];
  bookshelves: string[];
  contents: string | null;
  contributors: Contributor[] | null;
  copyright: boolean | null;
  download_count: number;
  /** Catalog edition statement (`pgterms:marc250`), cleaned like `source_imprint`, or null. */
  edition: string | null;
  /** Null when an older live Gutendex response omits the field; mirror and RDF always supply a list. */
  editors: Person[] | null;
  /** All RDF files in document order; [] when inspected with none, null when unavailable. */
  files: BookFile[] | null;
  formats: Record<string, string>;
  /** True when media_type is "Text" and a UTF-8 text/plain format is available. */
  has_plain_text: boolean;
  id: number;
  /** Eligible Text record formats; does not guarantee the mirror file exists. */
  is_readable: boolean;
  languages: string[];
  lcc: string[] | null;
  media_type: string;
  reading_ease: string | null;
  release_date: string | null;
  /** Catalog series statements (`pgterms:marc440`) in document order; [] when none, null when unavailable. */
  series: string[] | null;
  source_imprint: string | null;
  /** Direct RDF bibliographic notes; null when the source did not supply them. */
  source_notes: string[] | null;
  subjects: string[];
  /** Source summaries: sorted when read from RDF, upstream order from a live Gutendex search. */
  summaries: string[];
  /** First entry of {@link summaries}, not necessarily primary, or null when absent. */
  summary: string | null;
  title: string;
  translators: Person[];
}

/** Word-filter fields whose raw tokens feed `foldCatalogTerms()` on the local mirror. */
export type MirrorWordFilterField = 'author' | 'contributor' | 'editor' | 'query' | 'translator';

/** Parameters for a Gutendex book search. */
export interface SearchParams {
  /** Mirror-only: each word matches one creator's name or aliases. */
  author?: string | undefined;
  author_year_end?: number | undefined;
  author_year_start?: number | undefined;
  /** Mirror-only: folded literal substring of catalog contents. */
  contents?: string | undefined;
  /** Mirror-only: all words match contributor names. */
  contributor?: string | undefined;
  copyright?: ('true' | 'false' | 'null')[] | undefined;
  /** Mirror-only: all words match editor names. */
  editor?: string | undefined;
  ids?: number[] | undefined;
  languages?: string[] | undefined;
  /** Mirror-only: literal Library of Congress Classification prefixes. */
  lcc?: string[] | undefined;
  /** Requested number per page, before applying the catalog cap. */
  limit?: number | undefined;
  /** Mirror-only: exact catalog media type values. */
  media_type?: string[] | undefined;
  mime_type?: string | undefined;
  page?: number | undefined;
  query?: string | undefined;
  /** Internal mirror-only raw word filters kept when `normalizeWords` drops separator tokens. */
  rawWordFilters?: Partial<Record<MirrorWordFilterField, string>> | undefined;
  sort?: 'popular' | 'ascending' | 'descending' | undefined;
  topic?: string | undefined;
  /** Mirror-only: Gutendex has no translator parameter. */
  translator?: string | undefined;
}

/** Fold catalog text without letting Greek final sigma depend on substring boundaries. */
export function foldSearchText(value: string): string {
  return value.toLowerCase().replaceAll('ς', 'σ');
}

const NON_ASCII_RE = /\P{ASCII}/u;
const ASCII_SPACE_RE = /\s/;
const ASCII_SPACES_RE = /\s+/g;
const UNICODE_SPACE_RE = /\s/u;
const UNICODE_SPACES_RE = /\s+/gu;
/** Single-letter initial followed directly by another letter, without splitting multi-letter prefixes like `Mr.Smith`. */
const ASCII_INITIAL_BOUNDARY_RE = /(?<=^|[^a-z0-9])([a-z]\.)(?=[a-z])/g;
const INITIAL_BOUNDARY_RE = /(?<=^|[^\p{L}\p{Nd}])(\p{L}\.)(?=\p{L})/gu;
/** Non-NFKD letter expansions, typographic quotes, and Unicode dashes folded in one linear pass. */
const FOLD_CHAR_RE = /[æœøßłðþ\u2018\u2019\u201c\u201d\p{Pd}\u2212]/gu;
const FOLD_REPLACEMENTS = new Map<string, string>([
  ['æ', 'ae'],
  ['œ', 'oe'],
  ['ø', 'o'],
  ['ß', 'ss'],
  ['ł', 'l'],
  ['ð', 'd'],
  ['þ', 'th'],
  ['\u2018', "'"],
  ['\u2019', "'"],
  ['\u201c', '"'],
  ['\u201d', '"'],
]);

/** Shared catalog fold before initial-boundary splitting and whitespace collapsing. */
function foldCatalogBase(value: string): { base: string; ascii: boolean } {
  if (!NON_ASCII_RE.test(value)) {
    const lower = value.toLowerCase();
    return { base: lower.includes('-') ? lower.replaceAll('-', ' ') : lower, ascii: true };
  }
  const base = foldSearchText(value)
    .replaceAll(/\p{M}/gu, '')
    .normalize('NFKD')
    .replaceAll(/\p{M}/gu, '')
    .replaceAll(FOLD_CHAR_RE, (ch) => FOLD_REPLACEMENTS.get(ch) ?? ' ');
  return { base, ascii: false };
}

function collapseSpaces(value: string, ascii: boolean): string {
  if (ascii) {
    return ASCII_SPACE_RE.test(value) ? value.replaceAll(ASCII_SPACES_RE, ' ') : value;
  }
  return UNICODE_SPACE_RE.test(value) ? value.replaceAll(UNICODE_SPACES_RE, ' ') : value;
}

/**
 * Catalog substring matching ignores accents, expands letters NFKD leaves intact, folds
 * typographic quotes and Unicode dashes, spaces unspaced initials, and collapses whitespace,
 * in time linear in the text's length.
 */
export function foldCatalogText(value: string): string {
  const { base, ascii } = foldCatalogBase(value);
  const spaced = base.includes('.')
    ? base.replaceAll(ascii ? ASCII_INITIAL_BOUNDARY_RE : INITIAL_BOUNDARY_RE, '$1 ')
    : base;
  return collapseSpaces(spaced, ascii);
}

/** Curly quotes folded ahead of punctuation trimming so `“word”` and `‘Tis` match straight forms. */
const CURLY_QUOTES_RE = /[\u2018\u2019\u201c\u201d]/g;
const CURLY_QUOTE_MAP: Record<string, string> = {
  '\u2018': "'",
  '\u2019': "'",
  '\u201c': '"',
  '\u201d': '"',
};
const ALWAYS_TRIM_CHARS = new Set([',', ';', ':', '"', '(', ')', '[', ']']);
const SENTENCE_TRIM_CHARS = new Set(['?', '!', "'"]);
const RETRY_TRIM_CHARS = new Set([...ALWAYS_TRIM_CHARS, ...SENTENCE_TRIM_CHARS]);
const STARTS_WITH_INITIAL_RE = /^\p{L}\./u;
const SINGLE_LETTER_TOKEN_RE = /^\p{L}[^\p{L}\p{Nd}]*$/u;
const ENDS_WITH_INITIAL_RE = /(?:^|[^\p{L}\p{Nd}])\p{L}\.$/u;
const SINGLE_INITIAL_RE = /^\p{L}\.$/u;

function foldCurlyQuotes(value: string): string {
  return CURLY_QUOTES_RE.test(value)
    ? value.replace(CURLY_QUOTES_RE, (ch) => CURLY_QUOTE_MAP[ch] ?? ch)
    : value;
}

/** Two-pointer outer character trim — O(N) with zero regex backtracking. */
function trimOuterChars(value: string, chars: ReadonlySet<string>): string {
  let start = 0;
  let end = value.length;
  while (start < end && chars.has(value.charAt(start))) start += 1;
  while (end > start && chars.has(value.charAt(end - 1))) end -= 1;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/**
 * Split one folded word that contained `.` into terms: keep a run of initials together
 * as one phrase (`s. o. s.`, `s. o. s.!`, `h. g.`, `j. k.`), splitting only between an
 * initial run and an attached multi-letter word (`h. g. wells` → `["h. g.", "wells"]`).
 */
function splitInitialWord(collapsed: string): string[] {
  const parts = collapsed.split(' ');
  if (parts.length <= 1) return collapsed ? [collapsed] : [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    const current = parts[i] ?? '';
    const next = parts[i + 1] ?? '';
    const nextIsWord = !STARTS_WITH_INITIAL_RE.test(next) && !SINGLE_LETTER_TOKEN_RE.test(next);
    if (ENDS_WITH_INITIAL_RE.test(current) && nextIsWord) {
      out.push(parts.slice(start, i + 1).join(' '));
      start = i + 1;
    }
  }
  out.push(parts.slice(start).join(' '));
  return out;
}

/** Whether a punctuation-trimmed token carries searchable text rather than a dropped separator. */
function isSearchableWord(trimmed: string): boolean {
  return trimmed !== '' && trimmed !== '&' && foldCatalogText(trimmed).trim() !== '';
}

/**
 * Split a catalog word filter into distinct folded terms for mirror matching:
 * - Always ignores `, ; : " ( ) [ ]` at either end of a word after folding curly quotes
 *   (plus `?`, `!`, `'` when `trimSentencePunctuation` is true on an empty-search retry),
 *   and drops words made only of those characters, `&`, or fold-empty tokens when another
 *   searchable word remains.
 * - Keeps a run of initials (unspaced or spaced single initials) as one phrase term
 *   (`s. o. s.`, `d. d.`, `h. g.`), breaking cross-word merging at dropped tokens, trimmed
 *   outer punctuation, and multi-initial words (`U.S.A. G. L.` → `["u. s. a.", "g. l."]`),
 *   and splitting only between an initial run and an attached multi-letter word
 *   (`H.G.Wells` → `["h. g.", "wells"]`).
 * - Keeps dash-joined words together as one phrase term (`d-day` → `["d day"]`).
 */
export function foldCatalogTerms(
  text: string,
  options?: { trimSentencePunctuation?: boolean },
): string[] {
  const rawWords = text.replaceAll('\0', '').split(/\s+/u).filter(Boolean);
  if (rawWords.length === 0) return [];

  const trimChars = options?.trimSentencePunctuation ? RETRY_TRIM_CHARS : ALWAYS_TRIM_CHARS;
  const trimmedEntries: { word: string; startsNewRun: boolean; endsInitialRun: boolean }[] = [];
  for (const raw of rawWords) {
    const quoted = foldCurlyQuotes(raw);
    const trimmed = trimOuterChars(quoted, trimChars);
    if (!isSearchableWord(trimmed)) {
      const prevEntry = trimmedEntries.at(-1);
      if (prevEntry) prevEntry.endsInitialRun = true;
      continue;
    }
    trimmedEntries.push({
      word: trimmed,
      startsNewRun: trimChars.has(quoted.charAt(0)),
      endsInitialRun: trimChars.has(quoted.charAt(quoted.length - 1)),
    });
  }

  const entries =
    trimmedEntries.length > 0
      ? trimmedEntries
      : rawWords.map((raw) => ({
          word: foldCurlyQuotes(raw),
          startsNewRun: false,
          endsInitialRun: false,
        }));

  const sequence: { term: string; mergeable: boolean }[] = [];
  for (const { word, startsNewRun, endsInitialRun } of entries) {
    const { base, ascii } = foldCatalogBase(word);
    let pieces: string[];
    if (!base.includes('.')) {
      const piece = collapseSpaces(base, ascii).trim();
      pieces = piece ? [piece] : [];
    } else {
      const spaced = base.replaceAll(
        ascii ? ASCII_INITIAL_BOUNDARY_RE : INITIAL_BOUNDARY_RE,
        '$1 ',
      );
      const collapsed = collapseSpaces(spaced, ascii).trim();
      pieces = splitInitialWord(collapsed);
    }
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i] ?? '';
      if (!piece) continue;
      const isSingleInitial = SINGLE_INITIAL_RE.test(piece);
      const prev = sequence.at(-1);
      if (isSingleInitial && prev?.mergeable && !startsNewRun && i === 0) {
        prev.term = `${prev.term} ${piece}`;
        prev.mergeable = !endsInitialRun && pieces.length === 1;
      } else {
        sequence.push({
          term: piece,
          mergeable: isSingleInitial && !endsInitialRun && i === pieces.length - 1,
        });
      }
    }
  }

  const terms = new Set<string>();
  for (const { term } of sequence) terms.add(term);
  return [...terms];
}

/** Drop only `?`, `!`, and `'` within an outer punctuation slice while preserving original delimiter chars. */
function filterOuterSentenceChars(raw: string, quoted: string, start: number, end: number): string {
  let hasSentence = false;
  for (let i = start; i < end; i++) {
    if (SENTENCE_TRIM_CHARS.has(quoted.charAt(i))) {
      hasSentence = true;
      break;
    }
  }
  if (!hasSentence) return raw.slice(start, end);
  const kept: string[] = [];
  for (let i = start; i < end; i++) {
    if (!SENTENCE_TRIM_CHARS.has(quoted.charAt(i))) kept.push(raw.charAt(i));
  }
  return kept.join('');
}

/** Peel `?`, `!`, and `'` (including curly `‘ ’`) from both ends while keeping outer `ALWAYS_TRIM_CHARS` balanced. */
function stripOuterSentencePunctuation(raw: string, quoted: string): string {
  let leftEnd = 0;
  while (leftEnd < quoted.length && RETRY_TRIM_CHARS.has(quoted.charAt(leftEnd))) leftEnd += 1;
  if (leftEnd === quoted.length) return '';
  let rightStart = quoted.length;
  while (rightStart > leftEnd && RETRY_TRIM_CHARS.has(quoted.charAt(rightStart - 1))) {
    rightStart -= 1;
  }
  if (leftEnd === 0 && rightStart === quoted.length) return raw;
  const left = filterOuterSentenceChars(raw, quoted, 0, leftEnd);
  const right = filterOuterSentenceChars(raw, quoted, rightStart, quoted.length);
  return left + raw.slice(leftEnd, rightStart) + right;
}

/**
 * Strip `?`, `!`, and `'` (including curly `‘ ’`) from both ends of each word while
 * keeping outer always-ignored delimiters (`, ; : " ( ) [ ]`) balanced for criteria echo.
 * Returns the rewritten filter string when at least one word actually lost `?`, `!`, or `'`
 * AND at least one searchable word remains; otherwise returns `undefined`.
 */
export function stripSentencePunctuationFromWords(text: string): string | undefined {
  const words = text.split(/\s+/u).filter(Boolean);
  let changed = false;
  const kept: string[] = [];
  for (const raw of words) {
    const quoted = foldCurlyQuotes(raw);
    const alwaysTrimmed = trimOuterChars(quoted, ALWAYS_TRIM_CHARS);
    const retryTrimmed = trimOuterChars(quoted, RETRY_TRIM_CHARS);
    if (retryTrimmed !== alwaysTrimmed) {
      changed = true;
      if (isSearchableWord(retryTrimmed)) {
        kept.push(stripOuterSentencePunctuation(raw, quoted));
      }
    } else {
      kept.push(raw);
    }
  }
  if (!changed) return undefined;
  const searchable = kept.some((word) =>
    isSearchableWord(trimOuterChars(foldCurlyQuotes(word), ALWAYS_TRIM_CHARS)),
  );
  return searchable ? kept.join(' ') : undefined;
}

/** Remove reserved MARC subfields while retaining their bibliographic separators and literal dollars. */
export function normalizeTitle(value: string): string {
  const parts: string[] = [];
  let start = 0;
  for (let index = value.indexOf('$'); index !== -1; index = value.indexOf('$', index + 1)) {
    let before = index;
    while (before > start && /\s/u.test(value.charAt(before - 1))) before -= 1;
    const separator =
      before > start && ':;='.includes(value.charAt(before - 1)) ? value[before - 1] : undefined;
    const code = value[index + 1];
    const marked =
      code !== undefined &&
      'bcv'.includes(code) &&
      (index + 2 === value.length || /[\s:;=]/u.test(value.charAt(index + 2)));
    if (
      !marked &&
      !(
        separator !== undefined &&
        (index + 1 === value.length || /\s/u.test(value.charAt(index + 1)))
      )
    )
      continue;
    if (separator === undefined && before === index && index !== 0) continue;
    let cut = separator === undefined ? before : before - 1;
    while (cut > start && /\s/u.test(value.charAt(cut - 1))) cut -= 1;
    let end = index + (marked ? 2 : 1);
    while (end < value.length && /\s/u.test(value.charAt(end))) end += 1;
    if (value[end] === ':') {
      end += 1;
      while (end < value.length && /\s/u.test(value.charAt(end))) end += 1;
    }
    parts.push(
      value.slice(start, cut),
      separator === '=' ? ' =' : (separator ?? ':'),
      end < value.length ? ' ' : '',
    );
    start = end;
    index = end - 1;
  }
  if (start === 0) return value;
  parts.push(value.slice(start));
  return parts.join('');
}

/**
 * Strip NULs, collapse whitespace between words, and drop words the catalog fold leaves
 * nothing of, such as a lone accent or dash; a value with no words left is unset.
 */
function normalizeWords(value: string | undefined): string | undefined {
  return (
    value
      ?.replaceAll('\0', '')
      .split(/\s+/u)
      .filter((word) => foldCatalogText(word).trim() !== '')
      .join(' ') || undefined
  );
}

/** Fold a catalog phrase and collapse whitespace for literal phrase matching. */
export function foldCatalogPhrase(value: string): string {
  return foldCatalogText(value.replaceAll('\0', '')).trim();
}

/** Trim controlled catalog values while preserving their spelling in echoed criteria. */
function normalizeSelection(values: string[] | undefined): string[] | undefined {
  const selected = values?.map((value) => value.trim()).filter(Boolean);
  return selected?.length ? selected : undefined;
}

/**
 * A language code in lowercase. `İ` lowercases to two units, which can outgrow the
 * echoed criteria's length cap, so such a code stays as sent and matches nothing.
 */
function lowercaseCode(code: string): string {
  const lower = code.toLowerCase();
  return lower.length === code.length ? lower : code;
}

/** MIME parameter values retain literal case; only type and subtype are case-insensitive. */
function normalizeMimePrefix(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const separator = trimmed.indexOf(';');
  return separator === -1
    ? trimmed.toLowerCase()
    : trimmed.slice(0, separator).toLowerCase() + trimmed.slice(separator);
}

const MIRROR_WORD_FILTER_FIELDS: readonly MirrorWordFilterField[] = [
  'author',
  'contributor',
  'editor',
  'query',
  'translator',
];

/**
 * Retain raw word-filter strings only when `normalizeWords` dropped an empty-folding
 * separator token (such as `-`, `—`, or a lone combining mark), so `foldCatalogTerms()`
 * on the local mirror still sees the boundary while `effectiveCriteria` and live fallback
 * keep the normalized words.
 */
function preserveRawWordFilters(
  params: SearchParams,
  normalized: Pick<SearchParams, MirrorWordFilterField>,
): Partial<Record<MirrorWordFilterField, string>> | undefined {
  let rawWordFilters: Partial<Record<MirrorWordFilterField, string>> | undefined;
  for (const field of MIRROR_WORD_FILTER_FIELDS) {
    const norm = normalized[field];
    if (!norm) continue;
    const raw = params[field];
    const collapsedRaw = raw?.replaceAll('\0', '').trim().split(/\s+/u).filter(Boolean).join(' ');
    let retained: string | undefined;
    if (collapsedRaw && collapsedRaw !== norm) {
      retained = collapsedRaw;
    } else {
      const inherited = params.rawWordFilters?.[field];
      if (inherited && normalizeWords(inherited) === norm) retained = inherited;
    }
    if (retained) {
      rawWordFilters ??= {};
      rawWordFilters[field] = retained;
    }
  }
  return rawWordFilters;
}

/** Normalize form blanks and query whitespace before either catalog source sees them. */
export function normalizeSearchParams(params: SearchParams): SearchParams {
  const topic = params.topic?.trim();
  const normalizedWords: Pick<SearchParams, MirrorWordFilterField> = {
    author: normalizeWords(params.author),
    contributor: normalizeWords(params.contributor),
    editor: normalizeWords(params.editor),
    query: normalizeWords(params.query),
    translator: normalizeWords(params.translator),
  };
  const rawWordFilters = preserveRawWordFilters(params, normalizedWords);
  return {
    ...params,
    ...normalizedWords,
    contents: normalizeWords(params.contents),
    rawWordFilters,
    topic: topic && foldCatalogText(topic).trim() ? topic : undefined,
    languages: params.languages?.length ? params.languages.map(lowercaseCode) : undefined,
    lcc: normalizeSelection(params.lcc),
    media_type: normalizeSelection(params.media_type),
    mime_type: normalizeMimePrefix(params.mime_type),
    copyright: params.copyright?.length ? params.copyright : undefined,
    sort: params.sort ?? 'popular',
    page: params.page ?? 1,
  };
}

/** Both sources use this cap, which is also Gutendex's native page size. */
export const MAX_DISCOVERY_LIMIT = 32;

/** Default page size for both catalog tools. */
export const DEFAULT_DISCOVERY_LIMIT = 20;

/** Resolve the caller's page and distinguish the requested size from the applied cap. */
export function discoveryWindow({ limit = DEFAULT_DISCOVERY_LIMIT, page = 1 }: SearchParams) {
  const appliedLimit = Math.min(limit, MAX_DISCOVERY_LIMIT);
  return { requestedLimit: limit, appliedLimit, offset: (page - 1) * appliedLimit };
}

/**
 * Whether gutenberg_get_text can serve this book as plain text: media_type
 * "Text" with a UTF-8 text/plain format present. US-ASCII-only entries are
 * excluded — they have no path on the sanctioned mirror and resolve to
 * no_text_format — so the flag never advertises text the reader tool can't
 * deliver. (HTML-fallback-only books are likewise not counted here; the flag
 * tracks plain-text availability, not HTML-derived readability.)
 */
export function hasPlainText(book: RawBook): boolean {
  if (book.media_type !== 'Text') return false;
  return 'text/plain; charset=utf-8' in book.formats;
}

/** Eligible Text book formats for discovery; the reader independently attempts non-Sound records. */
export function isReadable(book: Pick<RawBook, 'media_type' | 'formats'>): boolean {
  return (
    book.media_type === 'Text' &&
    ('text/plain; charset=utf-8' in book.formats ||
      ('text/html' in book.formats &&
        !Object.keys(book.formats).some((key) => key.startsWith('audio/'))))
  );
}
