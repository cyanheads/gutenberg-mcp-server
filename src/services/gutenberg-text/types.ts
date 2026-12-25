/**
 * @fileoverview Types for the GutenbergTextService — text fetch, pipeline, and chunking.
 * @module services/gutenberg-text/types
 */

/** Available plain-text source formats, in preference order. */
export type SourceFormat =
  'text/plain; charset=utf-8' | 'text/plain; charset=us-ascii' | 'text/html';

/** Result of fetching and processing a book's full text. */
export interface FetchedText {
  /** The format that was fetched. */
  sourceFormat: SourceFormat;
  /** Stripped literary text (BOM removed, boilerplate removed, CRLF→LF, whitespace normalized). */
  text: string;
  /** ISO date the file's header gives for its last update; null when absent or ambiguous. */
  textUpdated: string | null;
}

/** Cached stripped text entry. */
export interface CachedText extends FetchedText {
  title: string;
}

/** How `find` is matched, beyond its text. */
export interface PassageOptions {
  /** List match starts up to the page size, not only the first. */
  allMatches?: boolean | undefined;
  /** Keep only matches with a word boundary at both outside edges. */
  wholeWords?: boolean | undefined;
}

/** First occurrence of a passage, in the same coordinates as `offset` and `totalChars`. */
export interface PassageMatch {
  /** Stored line around each offset in `offsets`, cut to at most 80 UTF-16 units per side. */
  contexts?: string[];
  /** Non-overlapping occurrences after this one. */
  laterMatches: number;
  /** Matched span in the stored text; differs from the search text across whitespace runs. */
  length: number;
  /** End of the last listed match, when another page exists. */
  nextOffset?: number;
  offset: number;
  /** Ordered starts on the requested match page. */
  offsets?: number[];
  offsetsTruncated?: boolean;
  /** Present when only whole-word matches were kept. */
  wholeWords?: true;
}

/** Result of chunking a cached text. Positions count UTF-16 code units. */
export interface TextChunk {
  hasMore: boolean;
  length: number;
  offset: number;
  remainingChars: number;
  sourceFormat: SourceFormat;
  text: string;
  title: string;
  totalChars: number;
}
