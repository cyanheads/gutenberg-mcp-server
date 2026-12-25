/**
 * @fileoverview Service for fetching and processing plain-text book files from
 * Project Gutenberg. Handles BOM stripping, boilerplate extraction via START/END
 * markers, CRLF normalization, HTML fallback, offset/limit chunking, and passage search
 * over the stored text.
 * @module services/gutenberg-text/gutenberg-text-service
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  serviceUnavailable,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  fetchWithTimeout,
  type RetryAttempt,
  requestContextService,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { SAXParser } from 'parse5-sax-parser';
import type { ServerConfig } from '@/config/server-config.js';
import { type Book, foldSearchText } from '@/services/gutendex/types.js';
import { withUpstreamDeadline } from '@/services/upstream-deadline.js';
import { isRejection } from '@/services/upstream-rejection.js';
import { TextCache } from './text-cache.js';
import type {
  CachedText,
  FetchedText,
  PassageMatch,
  PassageOptions,
  SourceFormat,
  TextChunk,
} from './types.js';

/**
 * Default upstream allowance for direct service callers. The tool supplies an
 * absolute deadline that also includes its preceding catalog lookup.
 */
export const READING_UPSTREAM_BUDGET_MS = 50_000;

/**
 * The mirror caps each connection at about 0.3–0.4 MB/s, so one carries 15–20 MB
 * within the allowance. An uncompressed body above this size reads as parallel
 * byte ranges instead; one at or below it keeps the single request.
 */
const RANGED_READ_MIN_BYTES = 8 * 1024 * 1024;
/** Each parallel range keeps 0.87–0.96× the single-connection rate on the mirror. */
const RANGE_COUNT = 4;
/**
 * Four connections at 0.25 MB/s for 40 s, leaving the rest of the allowance to the
 * catalog lookup and latency. A file declared larger cannot finish within one call.
 */
const MAX_TEXT_BYTES = 40 * 1024 * 1024;

/** How a first response's body is read: as it arrived, or as parallel ranges. */
type FirstResponse = { mediaType: string | undefined } & (
  | { kind: 'whole'; bytes: Uint8Array }
  | { kind: 'ranged'; etag: string; size: number }
);

/** Regex matching the START marker (multiline, case from real files). */
const START_RE = /^\*{3} START OF THE PROJECT GUTENBERG EBOOK .+? \*{3}$/m;
/** Regex matching the END marker. */
const END_RE = /^\*{3} END OF THE PROJECT GUTENBERG EBOOK .+? \*{3}$/m;

/** Strip the UTF-8 BOM if present. */
function stripBom(text: string): string {
  return text.startsWith('﻿') ? text.slice(1) : text;
}

/**
 * Legacy closing line printed just above `*** END OF … ***` in older editions.
 * Matched only on the first line of the final blank-line-separated paragraph so
 * mid-body mentions, markerless files, and single-paragraph bodies stay intact.
 */
const TRAILING_GUTENBERG_END_RE = /^[ \t]*End of Project Gutenberg['\u2019]s\b/;

/**
 * Strip a trailing `End of Project Gutenberg's …` paragraph when it sits after
 * a blank line (spaces/tabs only) with preceding content before `*** END OF … ***`.
 */
function stripTrailingGutenbergFooter(body: string): string {
  let contentEnd = body.length - 1;
  while (contentEnd >= 0) {
    const ch = body.charCodeAt(contentEnd);
    if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0a) break;
    contentEnd -= 1;
  }
  if (contentEnd < 0) return body;

  let paraStart = body.lastIndexOf('\n', contentEnd) + 1;
  let blankLineStart = -1;
  while (paraStart > 0) {
    const prevLineEnd = paraStart - 1;
    const prevLineStart = prevLineEnd === 0 ? 0 : body.lastIndexOf('\n', prevLineEnd - 1) + 1;
    let isBlank = true;
    for (let i = prevLineStart; i < prevLineEnd; i++) {
      const ch = body.charCodeAt(i);
      if (ch !== 0x20 && ch !== 0x09) {
        isBlank = false;
        break;
      }
    }
    if (isBlank) {
      blankLineStart = prevLineStart;
      break;
    }
    paraStart = prevLineStart;
  }
  if (blankLineStart <= 0) return body;

  let hasPreceding = false;
  for (let i = blankLineStart - 1; i >= 0; i--) {
    const ch = body.charCodeAt(i);
    if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0a) {
      hasPreceding = true;
      break;
    }
  }
  if (!hasPreceding) return body;

  const firstLineEnd = body.indexOf('\n', paraStart);
  const firstLine = body.slice(paraStart, firstLineEnd === -1 ? body.length : firstLineEnd);
  return TRAILING_GUTENBERG_END_RE.test(firstLine) ? body.slice(0, blankLineStart) : body;
}

/**
 * Extract the literary content between the START and END markers.
 * Returns null if neither marker is found (rare, malformed file).
 */
function extractLiteraryContent(text: string): string | null {
  const startMatch = START_RE.exec(text);
  const endMatch = END_RE.exec(text);
  if (!startMatch || !endMatch) return null;

  const startIdx = startMatch.index + startMatch[0].length;
  const endIdx = endMatch.index;

  if (startIdx >= endIdx) return null;
  return stripTrailingGutenbergFooter(text.slice(startIdx, endIdx));
}

/** The line Gutenberg prints under the release date, in both generated editions. */
const UPDATED_RE = /^[ \t]*Most recently updated:(.+)$/gm;
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const IsoDate = z.iso.date();

/** `September 1, 2026` as `2026-09-01`, or null for anything that is not a calendar date. */
function parseHeaderDate(value: string): string | null {
  const [, month = '', day = '', year] = /^([A-Z][a-z]+) (\d{1,2}), (\d{4})$/.exec(value) ?? [];
  const monthNumber = String(MONTHS.indexOf(month) + 1).padStart(2, '0');
  return IsoDate.safeParse(`${year}-${monthNumber}-${day.padStart(2, '0')}`).data ?? null;
}

/**
 * The date a file's header says it was last updated, read from the normalized text
 * before boilerplate is removed. Only the part above the START marker is searched, so
 * the work itself can never supply the date. Null when the header has no such line,
 * one that is not a date, or lines that disagree.
 */
function headerUpdateDate(text: string): string | null {
  const header = text.slice(0, START_RE.exec(text)?.index ?? 0);
  const dates = new Set(
    Array.from(header.matchAll(UPDATED_RE), ([, value = '']) => parseHeaderDate(value.trim())),
  );
  const [date = null] = dates;
  return dates.size === 1 ? date : null;
}

/** Normalize CRLF to LF and collapse 3+ consecutive blank lines to 2. */
function normalizeWhitespace(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * Empty every `\n`-delimited line holding no visible character. Converted HTML
 * alone needs this: indentation nodes, `&nbsp;` spacers, and empty cells leave
 * such lines, while a plain-text edition's are its own and keep their offsets.
 * Splitting rather than a multiline regex keeps U+2028 from delimiting a line.
 */
function blankWhitespaceLines(text: string): string {
  return text
    .split('\n')
    .map((line) => (/\S/.test(line) ? line : ''))
    .join('\n');
}

/** Block boundaries in the literary stream; inline markup leaves prose intact. */
const BLOCK_TAGS = new Set([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'li',
  'blockquote',
  'pre',
]);

/** End tags that leave a cell, explicitly or by closing what holds it. */
const CELL_END_TAGS = new Set(['td', 'th', 'tr', 'caption']);

/** HTML void elements never emit an end tag in `parse5-sax-parser`. */
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** The ASCII whitespace HTML defines, leading a text node. */
const LEADING_ASCII_WHITESPACE = /^[\t\n\f\r ]+/;
const ASCII_LAYOUT_WHITESPACE = /^[\t\n\f\r ]*$/;
const STANZA_CLASS = /(?:^|[\t\n\f\r ])stanza(?=$|[\t\n\f\r ])/;
const VERSE_CLASS = /(?:^|[\t\n\f\r ])verse(?=$|[\t\n\f\r ])/;
/** ASCII-whitespace-delimited class tokens that mark print page numbers in Gutenberg HTML. */
const PAGE_NUMBER_CLASS =
  /(?:^|[\t\n\f\r ])(?:pagenum|pageno|pagenumc|nopagenum)(?=$|[\t\n\f\r ])/i;
const HORIZONTAL_SPACES_ONLY = /^[ \t]+$/;
const LEADING_HORIZONTAL_LINE = /^[ \t]*\r?\n/;
const SINGLE_ASCII_DIGIT = /^[0-9]$/;
const BRACKETED_CONTENT = /^\[[^\]]*\]$/;
const ENGLISH_ORDINAL = /^(?:st|nd|rd|th)$/i;

interface ScriptFrame {
  chunks: string[];
  hasEquation: boolean;
  precededByDigit: boolean;
  tag: 'sup' | 'sub';
}

/** Whether `s` from `from` to its end holds only ASCII spaces and tabs. */
function isHorizontalSpacesFrom(s: string, from: number): boolean {
  for (let i = from; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch !== 0x20 && ch !== 0x09) return false;
  }
  return true;
}

/** Whether the last emitted character in `target` is an ASCII digit (`0`–`9`). */
function endsWithAsciiDigit(target: readonly string[]): boolean {
  for (let i = target.length - 1; i >= 0; i--) {
    const part = target[i];
    if (!part) continue;
    const code = part.charCodeAt(part.length - 1);
    return code >= 0x30 && code <= 0x39;
  }
  return false;
}

/**
 * Render a closed `<sup>` or `<sub>` in Gutenberg's plain-text notation:
 * `<sub>` as `_{…}`, `<sup>` as `^d` for one ASCII digit else `^{…}`.
 * Hoists leading/trailing whitespace outside the notation and leaves blank
 * elements, bracketed markers (`[*]`, `[1]`), `data-tex` equations, and English
 * `<sup>` ordinals immediately after an ASCII digit untouched.
 */
function formatScript({ tag, chunks, precededByDigit, hasEquation }: ScriptFrame): string {
  const raw = chunks.join('');
  if (hasEquation) return raw;
  let start = 0;
  while (start < raw.length && /\s/.test(raw.charAt(start))) start += 1;
  if (start === raw.length) return raw;
  let end = raw.length;
  while (end > start && /\s/.test(raw.charAt(end - 1))) end -= 1;
  const lead = raw.slice(0, start);
  const core = raw.slice(start, end);
  const trail = raw.slice(end);
  if (BRACKETED_CONTENT.test(core)) return raw;
  if (tag === 'sup' && lead === '' && precededByDigit && ENGLISH_ORDINAL.test(core)) return raw;
  const notation =
    tag === 'sub' ? `_{${core}}` : SINGLE_ASCII_DIGIT.test(core) ? `^${core}` : `^{${core}}`;
  return `${lead}${notation}${trail}`;
}

/**
 * Tokenize HTML once: references decode once, independently of presentation.
 * Whitespace-only text between table, row, and cell tags is source layout: left
 * in, it breaks a row across lines. `cellOpen` holds one flag per open table,
 * innermost last, so a nested table's cells never end the cell that holds it;
 * `outerRowCells` sets aside the row count a nested table interrupts.
 * A tokenizer sees no implied end tags, so a row or the table closes a cell too.
 *
 * A line break is one newline, as in the plain-text editions. Outside `<pre>`, the
 * ASCII whitespace after it up to the next visible text is the source's own line
 * break and indentation, which a browser drops at a line start, so it emits
 * nothing; `&nbsp;` indentation is not ASCII whitespace and stays. Other source
 * whitespace stays as it is, so hard-wrapped prose and cells keep their lines.
 * Verse divs inside a stanza div share a line boundary. Between them, drop the
 * markup's whitespace-only nodes while preserving whitespace inside each line.
 *
 * Print page-number markers (`pagenum`, `pageno`, `pagenumc`, `nopagenum`) are
 * skipped with same-tag nesting depth before block, table, equation, and script
 * handling, dropping their own source line when they sit alone on it so sentences
 * never split into paragraphs across pages.
 *
 * `<sup>` and `<sub>` render in Gutenberg's plain-text notation (`^2`, `^{…}`,
 * `_{…}`), hoisting surrounding whitespace outside the delimiters and keeping
 * blank elements, `[…]` marks, `data-tex` equations, and digit-preceded English
 * ordinals plain.
 *
 * An equation is an image whose `data-tex` holds its TeX, emitted as it stands.
 * That attribute alone decides: equations can carry an empty `alt`, and figures
 * carry descriptive ones.
 */
function htmlToText(html: string): string {
  const chunks: string[] = [];
  const parser = new SAXParser();
  let excluded: string | undefined;
  let templateDepth = 0;
  let pageSkipTag: string | undefined;
  let pageSkipDepth = 0;
  let lineOnlySpaces = true;
  let pendingMarkerLine = false;
  const pendingMarkerTrail: string[] = [];
  const scriptStack: ScriptFrame[] = [];
  let preDepth = 0;
  let afterBreak = false;
  let afterVerse = false;
  /** One flag per open div inside a stanza, including its own opening div. */
  const stanzaDivs: boolean[] = [];
  let cellsInRow = 0;
  const outerRowCells: number[] = [];
  const cellOpen: boolean[] = [];
  const setCellOpen = (open: boolean) => {
    if (cellOpen.length > 0) cellOpen[cellOpen.length - 1] = open;
  };
  const emitMain = (text: string) => {
    if (!text) return;
    chunks.push(text);
    const nl = text.lastIndexOf('\n');
    if (nl !== -1) {
      lineOnlySpaces = isHorizontalSpacesFrom(text, nl + 1);
    } else if (lineOnlySpaces) {
      lineOnlySpaces = isHorizontalSpacesFrom(text, 0);
    }
  };
  const emit = (text: string) => {
    if (!text) return;
    const frame = scriptStack.at(-1);
    if (frame) {
      frame.chunks.push(text);
    } else {
      emitMain(text);
    }
  };
  const flushPendingMarker = () => {
    if (!pendingMarkerLine) return;
    pendingMarkerLine = false;
    for (const space of pendingMarkerTrail) emitMain(space);
    pendingMarkerTrail.length = 0;
  };
  const discardPendingMarker = () => {
    pendingMarkerLine = false;
    pendingMarkerTrail.length = 0;
  };
  const stripTrailingLineSpaces = () => {
    while (chunks.length > 0) {
      const last = chunks.at(-1);
      if (last === undefined) break;
      let k = last.length;
      while (k > 0 && (last.charCodeAt(k - 1) === 0x20 || last.charCodeAt(k - 1) === 0x09)) {
        k -= 1;
      }
      if (k === 0) {
        chunks.pop();
      } else {
        if (k < last.length) chunks[chunks.length - 1] = last.slice(0, k);
        break;
      }
    }
    lineOnlySpaces = true;
  };
  const flushScriptsRaw = () => {
    if (scriptStack.length === 0) return;
    const frames = scriptStack.splice(0);
    for (const frame of frames) {
      for (const part of frame.chunks) emitMain(part);
    }
  };
  const ensureLineBoundary = () => {
    if (!chunks.at(-1)?.endsWith('\n')) emitMain('\n');
  };
  /** A `<br>`, or the stray `</br>` a browser also reads as one. */
  const lineBreak = () => {
    flushPendingMarker();
    emit('\n');
    if (preDepth === 0) afterBreak = true;
  };
  parser.on('startTag', ({ tagName, attrs, selfClosing }) => {
    if (excluded) return;
    if (tagName === 'template') {
      if (!selfClosing) templateDepth += 1;
      return;
    }
    if (templateDepth > 0) return;
    if (pageSkipTag) {
      if (tagName === pageSkipTag && !selfClosing && !VOID_TAGS.has(tagName)) {
        pageSkipDepth += 1;
      }
      return;
    }
    const classAttr = attrs.find(({ name }) => name === 'class')?.value;
    if (classAttr && PAGE_NUMBER_CLASS.test(classAttr)) {
      if (!selfClosing && !VOID_TAGS.has(tagName)) {
        pageSkipTag = tagName;
        pageSkipDepth = 1;
      } else if (scriptStack.length === 0 && lineOnlySpaces) {
        pendingMarkerLine = true;
      }
      return;
    }
    if (tagName === 'title' || tagName === 'script' || tagName === 'style') {
      if (!selfClosing) excluded = tagName;
    } else if (tagName === 'br') {
      lineBreak();
    } else if (tagName === 'img') {
      const tex = attrs.find(({ name }) => name === 'data-tex')?.value;
      if (tex) {
        flushPendingMarker();
        emit(tex);
        const frame = scriptStack.at(-1);
        if (frame) frame.hasEquation = true;
        afterBreak = false;
        afterVerse = false;
      }
    } else if (tagName === 'sup' || tagName === 'sub') {
      if (!selfClosing) {
        flushPendingMarker();
        const target = scriptStack.at(-1)?.chunks ?? chunks;
        scriptStack.push({
          tag: tagName,
          chunks: [],
          precededByDigit: endsWithAsciiDigit(target),
          hasEquation: false,
        });
      }
    } else if (BLOCK_TAGS.has(tagName)) {
      flushScriptsRaw();
      discardPendingMarker();
      let verse = false;
      if (tagName === 'div') {
        const classes = classAttr ?? '';
        const stanza = STANZA_CLASS.test(classes);
        verse = !stanza && stanzaDivs.length > 0 && VERSE_CLASS.test(classes);
        if (stanza || stanzaDivs.length > 0) stanzaDivs.push(verse);
      }
      if (verse) {
        ensureLineBoundary();
        afterVerse = false;
      } else {
        emitMain('\n\n');
      }
      if (tagName === 'pre' && !selfClosing) preDepth += 1;
    } else if (tagName === 'tr' || tagName === 'table') {
      flushScriptsRaw();
      discardPendingMarker();
      ensureLineBoundary();
      if (tagName === 'table') {
        outerRowCells.push(cellsInRow);
        cellOpen.push(false);
      } else {
        setCellOpen(false);
      }
      cellsInRow = 0;
    } else if (tagName === 'td' || tagName === 'th') {
      flushScriptsRaw();
      discardPendingMarker();
      if (cellsInRow > 0) emitMain('\t');
      cellsInRow += 1;
      setCellOpen(true);
    } else if (tagName === 'caption') {
      flushScriptsRaw();
      discardPendingMarker();
      setCellOpen(true);
    }
  });
  parser.on('endTag', ({ tagName }) => {
    if (excluded) {
      if (tagName === excluded) excluded = undefined;
      return;
    }
    if (templateDepth > 0) {
      if (tagName === 'template') templateDepth -= 1;
      return;
    }
    if (pageSkipTag) {
      if (tagName === pageSkipTag) {
        pageSkipDepth -= 1;
        if (pageSkipDepth === 0) {
          pageSkipTag = undefined;
          if (scriptStack.length === 0 && lineOnlySpaces) {
            pendingMarkerLine = true;
          }
        }
      }
      return;
    }
    if (tagName === 'sup' || tagName === 'sub') {
      let idx = scriptStack.length - 1;
      while (idx >= 0 && scriptStack[idx]?.tag !== tagName) idx -= 1;
      const frame = idx >= 0 ? scriptStack[idx] : undefined;
      if (!frame) return;
      for (let i = idx + 1; i < scriptStack.length; i++) {
        const inner = scriptStack[i];
        if (!inner) continue;
        for (const part of inner.chunks) frame.chunks.push(part);
      }
      scriptStack.length = idx;
      emit(formatScript(frame));
      return;
    }
    if (tagName === 'tr' || tagName === 'table') {
      flushScriptsRaw();
      discardPendingMarker();
      ensureLineBoundary();
    } else if (tagName === 'br') {
      lineBreak();
    } else if (BLOCK_TAGS.has(tagName)) {
      flushScriptsRaw();
      discardPendingMarker();
      if (tagName === 'div' && stanzaDivs.pop()) {
        ensureLineBoundary();
        afterVerse = preDepth === 0;
      } else {
        emitMain('\n\n');
      }
      if (tagName === 'pre' && preDepth > 0) preDepth -= 1;
    }
    if (tagName === 'table') {
      cellOpen.pop();
      cellsInRow = outerRowCells.pop() ?? 0;
    } else if (CELL_END_TAGS.has(tagName)) {
      flushScriptsRaw();
      discardPendingMarker();
      setCellOpen(false);
    }
  });
  parser.on('text', ({ text }) => {
    if (excluded || templateDepth > 0 || pageSkipTag) return;
    if (cellOpen.at(-1) === false && !/\S/.test(text)) return;
    if (afterVerse && preDepth === 0 && ASCII_LAYOUT_WHITESPACE.test(text)) return;
    afterVerse = false;
    let visible = text;
    if (afterBreak && preDepth === 0) {
      visible = text.replace(LEADING_ASCII_WHITESPACE, '');
      if (!visible) return;
    }
    afterBreak = false;
    if (pendingMarkerLine) {
      if (HORIZONTAL_SPACES_ONLY.test(visible)) {
        pendingMarkerTrail.push(visible);
        return;
      }
      const lineEnd = LEADING_HORIZONTAL_LINE.exec(visible);
      if (lineEnd) {
        discardPendingMarker();
        stripTrailingLineSpaces();
        visible = visible.slice(lineEnd[0].length);
        if (!visible) return;
      } else {
        flushPendingMarker();
      }
    }
    emit(visible);
  });
  parser.end(html);
  flushScriptsRaw();
  flushPendingMarker();
  return chunks.join('');
}

/** The comparison key every `\s` unit shares; a run of them reads as one. */
const WHITESPACE_KEY = 0x20;

/** Number of match starts returned per page, independently of the text chunk limit. */
export const MATCH_PAGE_SIZE = 100;

/** Maximum UTF-16 code units included on each side of a match in `match.contexts`. */
const MATCH_CONTEXT_RADIUS = 80;

/**
 * Stored text from the start of the line where the match begins to the end of the line
 * where it ends, cut to at most {@link MATCH_CONTEXT_RADIUS} UTF-16 code units on each
 * side of the match without splitting a surrogate pair. Runs in O(1) bounded steps.
 */
function extractMatchContext(text: string, matchStart: number, matchEnd: number): string {
  const leftMin = Math.max(0, matchStart - MATCH_CONTEXT_RADIUS);
  let ctxStart = matchStart;
  while (ctxStart > leftMin && text.charCodeAt(ctxStart - 1) !== 0x0a) ctxStart -= 1;
  if (splitsCharacter(text, ctxStart)) ctxStart += 1;

  const rightMax = Math.min(text.length, matchEnd + MATCH_CONTEXT_RADIUS);
  let ctxEnd = matchEnd;
  while (ctxEnd < rightMax && text.charCodeAt(ctxEnd) !== 0x0a) ctxEnd += 1;
  if (splitsCharacter(text, ctxEnd)) ctxEnd -= 1;

  return text.slice(ctxStart, ctxEnd);
}

/** Comparison key per UTF-16 code unit, indexed by unit. Built by the first search. */
let passageKeys: Uint16Array | undefined;

/**
 * One key per code unit keeps a match in stored-text offsets, which lowercasing
 * the whole text cannot: `İ` folds to two units, shifting every later offset. So
 * a unit whose fold changes length compares as itself.
 */
function buildPassageKeys(): Uint16Array {
  const keys = new Uint16Array(0x10000);
  for (let unit = 0; unit < keys.length; unit++) {
    const character = String.fromCharCode(unit);
    const folded = foldSearchText(character);
    keys[unit] = folded.length === 1 ? folded.charCodeAt(0) : unit;
    if (/\s/.test(character)) keys[unit] = WHITESPACE_KEY;
  }
  keys[0x2018] = keys[0x2019] = 0x27; // ‘ ’ read as '
  keys[0x201c] = keys[0x201d] = 0x22; // “ ” read as "
  return keys;
}

/** Whether `index` falls between the two code units of one character. */
function splitsCharacter(text: string, index: number): boolean {
  return (text.codePointAt(index - 1) ?? 0) > 0xffff;
}

/** The whole character ending at `index`, or `''` at the start of the text. */
function characterBefore(text: string, index: number): string {
  return text.slice(Math.max(0, splitsCharacter(text, index - 1) ? index - 2 : index - 1), index);
}

/** The whole character starting at `index`, or `''` at the end of the text. */
function characterAt(text: string, index: number): string {
  return text.slice(index, splitsCharacter(text, index + 1) ? index + 2 : index + 1);
}

/** A letter, combining mark, or digit. Anything else is a word boundary. */
const WORD_CHARACTER = /[\p{L}\p{M}\p{Nd}]/u;

/**
 * Build the direct HTTPS cache-path URL for a book's generated UTF-8 plain text
 * on the configured mirror. Derived from the book id — never from the upstream
 * Gutendex format URL — so no main-site (www.gutenberg.org) URL is ever fetched.
 * Example (base https://gutenberg.pglaf.org): .../cache/epub/1342/pg1342.txt
 */
function rewriteToHttpsCachePath(id: number, baseUrl: string): string {
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  return `${base}/cache/epub/${id}/pg${id}.txt`;
}

/**
 * Build the direct HTTPS cache-path URL for a book's generated HTML on the
 * configured mirror — the fallback when no UTF-8 plain text is available.
 * Id-derived like the plain-text path, so no upstream URL is fetched.
 * Example (base https://gutenberg.pglaf.org): .../cache/epub/1342/pg1342-images.html
 */
function rewriteToHttpsHtmlCachePath(id: number, baseUrl: string): string {
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  return `${base}/cache/epub/${id}/pg${id}-images.html`;
}

/** The body size a response declares, when it declares one. */
function declaredBytes(headers: Headers): number | undefined {
  const length = headers.get('content-length')?.trim();
  return length && /^\d+$/.test(length) ? Number(length) : undefined;
}

/** Byte ranges address the bytes on the wire, which only identity transfer shares with the body. */
function transfersIdentity(headers: Headers): boolean {
  const encoding = headers.get('content-encoding')?.trim().toLowerCase();
  return !encoding || encoding === 'identity';
}

/**
 * The strong ETag that lets a response's body be read as byte ranges, or undefined
 * when it cannot be: a compressed body, no `Accept-Ranges: bytes`, or no ETag
 * strong enough for `If-Range`.
 */
function rangeValidator(headers: Headers): string | undefined {
  if (!transfersIdentity(headers)) return;
  const units = headers.get('accept-ranges')?.toLowerCase().split(',') ?? [];
  if (!units.some((unit) => unit.trim() === 'bytes')) return;
  const etag = headers.get('etag');
  return etag && !etag.startsWith('W/') ? etag : undefined;
}

/**
 * A range answer that does not continue the first response. Repeating the range
 * returns the same answer, so it is not retried; a fresh read can still succeed.
 */
function inconsistentRange(id: number, answer: string): McpError {
  return serviceUnavailable(
    `The Gutenberg mirror answered a byte range of book ${id}'s text with ${answer}.`,
    { retryable: false },
  );
}

export class GutenbergTextService {
  private readonly textBaseUrl: string;
  private readonly cache: TextCache;

  constructor(config: AppConfig, storage: StorageService, serverConfig: ServerConfig) {
    const base = serverConfig.gutenbergTextBaseUrl;
    this.textBaseUrl = base.endsWith('/') ? base.slice(0, -1) : base;
    this.cache = new TextCache(storage, config.storage.providerType === 'in-memory');
  }

  /**
   * Resolve the best text URL and format from a book's formats map.
   * Returns null when no readable format is available.
   */
  private resolveTextUrl(book: Book, id: number): { url: string; format: SourceFormat } | null {
    const fmt = book.formats;

    // Primary: the mirror's generated UTF-8 plain text — a host swap of the
    // cache path, covering essentially every modern text book.
    if ('text/plain; charset=utf-8' in fmt) {
      return {
        url: rewriteToHttpsCachePath(id, this.textBaseUrl),
        format: 'text/plain; charset=utf-8',
      };
    }

    // Fallback: the mirror's generated HTML, converted to text downstream.
    if ('text/html' in fmt) {
      return {
        url: rewriteToHttpsHtmlCachePath(id, this.textBaseUrl),
        format: 'text/html',
      };
    }

    // No mirror-served text path — notably us-ascii-only books, whose upstream
    // us-ascii URL points at the main site (never fetched) and for which the
    // mirror exposes no stable plain-text filename. Surface a clean no-format
    // error rather than fetch www.gutenberg.org.
    return null;
  }

  /**
   * One request for a book's mirror file. A permanent refusal becomes its contract
   * reason and is never retried: 404 `text_file_not_found`; 501 and any other 4xx
   * but 408 and 429 `text_fetch_rejected`. Anything else, a caller cancel
   * included, passes through for the retry ladder to judge.
   */
  private async request(
    url: string,
    id: number,
    ctx: Context,
    { signal, remainingMs }: RetryAttempt,
    headers?: Record<string, string>,
  ): Promise<Response> {
    const reqCtx = requestContextService.createRequestContext({
      parentContext: ctx,
      operation: 'GutenbergTextService.fetchRaw',
    });
    try {
      return await fetchWithTimeout(url, remainingMs, reqCtx, {
        signal,
        ...(headers && { headers }),
      });
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const status = error instanceof McpError ? error.data?.status : undefined;
      if (typeof status !== 'number' || !isRejection(status)) throw error;
      const missing = status === 404;
      const reason = missing ? 'text_file_not_found' : 'text_fetch_rejected';
      throw new McpError(
        missing ? JsonRpcErrorCode.NotFound : JsonRpcErrorCode.Forbidden,
        `The Gutenberg mirror ${missing ? 'has no text file' : 'rejected the text request'} for book ${id}.`,
        { reason, ...ctx.recoveryFor(reason) },
        { cause: error },
      );
    }
  }

  /**
   * Read bytes `start`–`end` of the file into their place in `bytes`. The answer
   * must continue the first response exactly — `206`, the requested
   * `Content-Range` of the same total, identity transfer, and that many bytes —
   * or the read fails rather than assemble mixed or compressed bytes.
   */
  private async readRange(
    url: string,
    id: number,
    ctx: Context,
    etag: string,
    bytes: Uint8Array,
    start: number,
    end: number,
    attempt: RetryAttempt,
  ): Promise<void> {
    const response = await this.request(url, id, ctx, attempt, {
      Range: `bytes=${start}-${end}`,
      'Accept-Encoding': 'identity',
      'If-Range': etag,
    });
    const contentRange = response.headers.get('content-range');
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange?.trim() ?? '');
    const answer =
      response.status !== 206
        ? `HTTP ${response.status}`
        : !range ||
            Number(range[1]) !== start ||
            Number(range[2]) !== end ||
            Number(range[3]) !== bytes.length
          ? `Content-Range ${contentRange ?? 'missing'} for bytes ${start}-${end}/${bytes.length}`
          : transfersIdentity(response.headers)
            ? undefined
            : `Content-Encoding ${response.headers.get('content-encoding')}`;
    if (answer) {
      await response.body?.cancel();
      throw inconsistentRange(id, answer);
    }
    let offset = start;
    const reader = response.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > end + 1) {
        await reader.cancel();
        throw inconsistentRange(id, `more than the ${end - start + 1} bytes it named`);
      }
      bytes.set(value, offset);
      offset += value.length;
    }
    if (offset !== end + 1) {
      throw inconsistentRange(id, `${offset - start} of the ${end - start + 1} bytes it named`);
    }
  }

  /**
   * Read a `size`-byte file as `RANGE_COUNT` parallel ranges into one buffer, so the
   * mirror's per-connection cap applies to each part rather than the whole file.
   * Each range retries alone under the read's one deadline and signal; the first
   * to fail aborts the rest, and every range settles before the read does.
   */
  private async fetchRanges(
    url: string,
    id: number,
    ctx: Context,
    { etag, size }: { etag: string; size: number },
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    signal.throwIfAborted();
    const bytes = new Uint8Array(size);
    const span = Math.ceil(size / RANGE_COUNT);
    const siblings = new AbortController();
    const rangeSignal = AbortSignal.any([signal, siblings.signal]);
    const failures: unknown[] = [];
    await Promise.all(
      Array.from({ length: RANGE_COUNT }, (_, index) => {
        const start = index * span;
        const end = Math.min(size, start + span) - 1;
        return withRetry(
          (attempt) => this.readRange(url, id, ctx, etag, bytes, start, end, attempt),
          {
            operation: 'GutenbergTextService.fetchRange',
            baseDelayMs: 2000,
            deadlineMs: Math.max(0, deadlineAtMs - Date.now()),
            signal: rangeSignal,
          },
        ).catch((error: unknown) => {
          failures.push(error);
          siblings.abort();
        });
      }),
    );
    if (failures.length > 0) throw failures[0];
    return bytes;
  }

  /**
   * Fetch a book's mirror file and decode it as UTF-8, once, after every byte has
   * arrived. The mirror serves generated UTF-8 for both the plain-text and HTML
   * cache files.
   *
   * The first request is the ordinary GET, which keeps HTML's compressed transfer.
   * A declared size over `MAX_TEXT_BYTES` fails at once as `text_too_large`. An
   * uncompressed, rangeable body over `RANGED_READ_MIN_BYTES` is cancelled and read
   * as parallel byte ranges instead (`fetchRanges`).
   *
   * Every request, retry, and backoff runs under one deadline, and an exhausted
   * one surfaces as `text_fetch_failed` with the calling tool's declared recovery
   * hint. The message names the book rather than the resolved cache-path URL,
   * which carries the operator's configured mirror host; the original error stays
   * on `cause` for server-side logs. A caller cancel passes through unchanged.
   */
  private async fetchRaw(
    url: string,
    id: number,
    format: SourceFormat,
    ctx: Context,
    deadlineAtMs: number,
  ): Promise<string> {
    const budgetMs = Math.max(0, deadlineAtMs - Date.now());
    const response = await withUpstreamDeadline(
      ctx,
      {
        budgetMs,
        message: `Failed to fetch text for book ${id}: the Gutenberg mirror remained temporarily unavailable.`,
        deadlineMessage: `The Gutenberg text download for book ${id} did not finish in time.`,
        reason: 'text_fetch_failed',
      },
      async (signal) => {
        const first = await withRetry(
          async (attempt): Promise<FirstResponse> => {
            const response = await this.request(url, id, ctx, attempt);
            const mediaType = response.headers
              .get('content-type')
              ?.split(';')[0]
              ?.trim()
              .toLowerCase();
            const size = declaredBytes(response.headers);
            if (size !== undefined && size > MAX_TEXT_BYTES) {
              await response.body?.cancel();
              throw new McpError(
                JsonRpcErrorCode.InvalidRequest,
                `The text file for book ${id} is ${size.toLocaleString('en-US')} bytes, more than the ${MAX_TEXT_BYTES.toLocaleString('en-US')} this server can download within one call.`,
                {
                  reason: 'text_too_large',
                  retryable: false,
                  ...ctx.recoveryFor('text_too_large'),
                },
              );
            }
            const etag =
              size !== undefined && size > RANGED_READ_MIN_BYTES
                ? rangeValidator(response.headers)
                : undefined;
            if (size !== undefined && etag) {
              await response.body?.cancel();
              return { kind: 'ranged', mediaType, etag, size };
            }
            return {
              kind: 'whole',
              mediaType,
              bytes: new Uint8Array(await response.arrayBuffer()),
            };
          },
          {
            operation: 'GutenbergTextService.fetchRaw',
            baseDelayMs: 2000,
            deadlineMs: budgetMs,
            signal,
          },
        );
        return {
          mediaType: first.mediaType,
          raw: new TextDecoder('utf-8').decode(
            first.kind === 'ranged'
              ? await this.fetchRanges(url, id, ctx, first, deadlineAtMs, signal)
              : first.bytes,
          ),
        };
      },
    );
    // Mirrors can label valid books as generic binary or another incorrect MIME
    // type. A header alone cannot establish that the literary body is invalid.
    let jsonError = false;
    if (response.mediaType === 'application/json' && response.raw.trimStart().startsWith('{')) {
      try {
        const document: unknown = JSON.parse(response.raw);
        jsonError =
          document !== null &&
          typeof document === 'object' &&
          Object.keys(document).length === 1 &&
          'error' in document &&
          typeof document.error === 'string';
      } catch {
        // A mislabeled literary document need not be valid JSON.
      }
    }
    if (
      jsonError ||
      (format !== 'text/html' &&
        /^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(response.raw))
    ) {
      throw this.invalidResponse(id, ctx);
    }
    return response.raw;
  }

  /** Invalid upstream content is distinct from a retryable transport outage. */
  private invalidResponse(id: number, ctx: Context): McpError {
    return new McpError(
      JsonRpcErrorCode.SerializationError,
      `The Gutenberg mirror returned an invalid text document for book ${id}.`,
      { reason: 'invalid_text_response', ...ctx.recoveryFor('invalid_text_response') },
    );
  }

  /**
   * Run the full text-processing pipeline for a given book.
   * Returns the stripped, normalized literary text.
   */
  private processRaw(raw: string, format: SourceFormat): FetchedText {
    let text = raw;

    // Strip BOM (UTF-8 files only, but harmless to check for all)
    text = stripBom(text);

    // If HTML, convert to plain text first
    if (format === 'text/html') {
      text = blankWhitespaceLines(htmlToText(text));
    }

    // Normalize CRLF → LF and collapse blank lines
    text = normalizeWhitespace(text);
    const textUpdated = headerUpdateDate(text);

    // Extract literary content between START/END markers
    const extracted = extractLiteraryContent(text);
    if (extracted !== null) {
      text = extracted;
      // Re-normalize after extraction (leading/trailing newlines from the markers)
      text = text.trim();
      text = normalizeWhitespace(text);
    }
    // If no markers found (rare), use the full processed text as-is

    return { text, textUpdated, sourceFormat: format };
  }

  /**
   * Fetch, process, and cache the full stripped text for a book.
   * Throws no_text_format if no usable format; `fetchRaw` throws text_too_large for
   * a file larger than one call can download, and text_fetch_failed when the
   * mirror ladder exhausts its budget.
   */
  async fetchAndCacheText(
    book: Book,
    id: number,
    ctx: Context,
    deadlineAtMs = Date.now() + READING_UPSTREAM_BUDGET_MS,
  ): Promise<CachedText> {
    const cached = await this.cache.get(id, ctx);
    if (cached) {
      ctx.log.debug('Text cache hit', { id });
      return cached;
    }

    const resolved = this.resolveTextUrl(book, id);
    if (!resolved) {
      throw notFound(`Book ${id} has no mirror-served plain-text or HTML format.`, {
        reason: 'no_text_format',
      });
    }

    /**
     * `ctx.log` is a dual sink — every call also leaves as `notifications/message`,
     * so the payload is client-visible. The resolved URL carries the operator's
     * configured mirror host; id and format identify the operation just as well,
     * and the URL is reconstructible server-side from the base-URL config.
     */
    ctx.log.info('Fetching book text', { id, format: resolved.format });

    // Storage reads remain failures of their own; rejected cache writes below
    // are best effort. Neither is classified as an upstream outage.
    const raw = await this.fetchRaw(resolved.url, id, resolved.format, ctx, deadlineAtMs);

    const processed = this.processRaw(raw, resolved.format);

    /**
     * Match complete, short server templates rather than keywords within prose. Only
     * converted HTML is checked, so the whitespace-collapsing pass never runs over a
     * large plain-text book.
     */
    const trimmed = processed.text.trim();
    const htmlDocument = resolved.format === 'text/html' ? trimmed.replace(/\s+/g, ' ') : undefined;
    const failureTemplate =
      /^(?:Service unavailable[;.]? retry later\.?|(?:404 Not Found|403 Forbidden|500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Time-out)(?: (?:nginx|Apache(?: Server)?))?)$/i;
    if (
      !trimmed ||
      (htmlDocument !== undefined &&
        htmlDocument.length <= 200 &&
        failureTemplate.test(htmlDocument))
    ) {
      throw this.invalidResponse(id, ctx);
    }

    const entry: CachedText = { ...processed, title: book.title };

    await this.cache.set(id, entry, ctx);
    return entry;
  }

  /**
   * Locate the first occurrence of `find` at or after `from`, counting the
   * non-overlapping occurrences after it. `find` carries no surrounding whitespace
   * and holds at least one other character.
   *
   * One KMP pass over per-code-unit keys, so time is linear in text plus `find`
   * whatever either holds, and `find` needs no length limit. A regex built from
   * `find` throws on long input, goes super-linear on periodic text under Bun, and
   * can start a match before `from` inside a surrogate pair. No abort can arrive
   * while the scan holds the event loop, so the caller checks its signal first.
   *
   * `wholeWords` drops a match with word characters on both sides of either edge.
   * Keys that compare equal are both word characters or neither, so `find` settles
   * the inner side once. A dropped match falls back as a mismatch does, which keeps
   * an overlapping valid match reachable and the pass linear.
   */
  findPassage(
    { text }: CachedText,
    find: string,
    from: number,
    { allMatches = false, wholeWords = false }: PassageOptions = {},
  ): PassageMatch | undefined {
    passageKeys ??= buildPassageKeys();
    const keys = passageKeys;
    const keyAt = (source: string, index: number) => keys[source.charCodeAt(index)] as number;

    const pattern = new Uint16Array(find.length);
    let size = 0;
    for (let index = 0; index < find.length; index++) {
      const key = keyAt(find, index);
      if (key !== WHITESPACE_KEY || pattern[size - 1] !== WHITESPACE_KEY) pattern[size++] = key;
    }

    /** For each pattern prefix, the longest proper prefix that is also its suffix. */
    const fallback = new Int32Array(size);
    for (let index = 1, matched = 0; index < size; index++) {
      while (matched > 0 && pattern[index] !== pattern[matched]) {
        matched = fallback[matched - 1] as number;
      }
      if (pattern[index] === pattern[matched]) matched += 1;
      fallback[index] = matched;
    }

    const opensInWord = wholeWords && WORD_CHARACTER.test(characterAt(find, 0));
    const closesInWord = wholeWords && WORD_CHARACTER.test(characterBefore(find, find.length));

    /** Stored-text start of the last `size` keys, a ring indexed by key count. */
    const starts = new Int32Array(size);
    const offsets: number[] | undefined = allMatches ? [] : undefined;
    const contexts: string[] | undefined = allMatches ? [] : undefined;
    let pageEnd = from;
    let firstOffset = 0;
    let firstLength = 0;
    let matchCount = 0;
    let position = from;
    let keyCount = 0;
    let matched = 0;
    while (position < text.length) {
      const start = position;
      const key = keyAt(text, position);
      position += 1;
      if (key === WHITESPACE_KEY) {
        while (position < text.length && keyAt(text, position) === WHITESPACE_KEY) position += 1;
      }
      starts[keyCount % size] = start;
      keyCount += 1;

      while (matched > 0 && key !== pattern[matched]) matched = fallback[matched - 1] as number;
      if (key === pattern[matched]) matched += 1;
      if (matched < size) continue;

      const matchStart = starts[(keyCount - size) % size] as number;
      if (
        (opensInWord && WORD_CHARACTER.test(characterBefore(text, matchStart))) ||
        (closesInWord && WORD_CHARACTER.test(characterAt(text, position)))
      ) {
        matched = fallback[size - 1] as number;
        continue;
      }
      matched = 0;
      if (matchCount === 0) {
        firstOffset = matchStart;
        firstLength = position - matchStart;
      }
      if (matchCount < MATCH_PAGE_SIZE && offsets && contexts) {
        offsets.push(matchStart);
        contexts.push(extractMatchContext(text, matchStart, position));
        pageEnd = position;
      }
      matchCount += 1;
    }
    if (matchCount === 0) return undefined;
    const first = {
      offset: firstOffset,
      length: firstLength,
      laterMatches: matchCount - 1,
      ...(wholeWords && { wholeWords }),
    };
    if (offsets && contexts) {
      const offsetsTruncated = matchCount > MATCH_PAGE_SIZE;
      return {
        ...first,
        offsets,
        contexts,
        offsetsTruncated,
        ...(offsetsTruncated && { nextOffset: pageEnd }),
      };
    }
    return first;
  }

  /**
   * Chunk the cached text at the requested offset/limit, with soft paragraph-boundary
   * trimming (backtracks up to 500 chars to the nearest \n\n to avoid mid-paragraph cuts).
   * A chunk starting at a passage match passes its length: trimming stops at the match
   * end, while `limit` still applies, so a limit below the length cuts the match short.
   *
   * Positions count UTF-16 code units, and a chunk never splits a character: an offset
   * inside one starts at that character, and an end inside one backs up a unit, or
   * takes the whole character when backing up would leave nothing.
   */
  chunkText(cached: CachedText, offset: number, limit: number, matchLength = 0): TextChunk {
    const { text, sourceFormat, title } = cached;
    const totalChars = text.length;

    const start = splitsCharacter(text, offset) ? offset - 1 : offset;
    const rawEnd = Math.min(start + limit, totalChars);
    let end = rawEnd;

    // Soft paragraph-boundary trim: if not at EOF, backtrack to nearest \n\n
    if (end < totalChars) {
      const searchStart = Math.max(rawEnd - 500, offset + Math.max(1, matchLength));
      const slice = text.slice(searchStart, rawEnd);
      const lastBreak = slice.lastIndexOf('\n\n');
      if (lastBreak !== -1) {
        end = searchStart + lastBreak + 2; // include the double-newline in the chunk
      } else if (splitsCharacter(text, rawEnd)) {
        end = rawEnd - 1 > start ? rawEnd - 1 : rawEnd + 1;
      }
    }

    const chunk = text.slice(start, end);
    const length = chunk.length;
    const remainingChars = Math.max(0, totalChars - start - length);

    return {
      text: chunk,
      offset: start,
      length,
      totalChars,
      remainingChars,
      hasMore: remainingChars > 0,
      title,
      sourceFormat,
    };
  }
}

// --- Init/accessor pattern ---

let _service: GutenbergTextService | undefined;

export function initGutenbergTextService(
  config: AppConfig,
  storage: StorageService,
  serverConfig: ServerConfig,
): void {
  _service = new GutenbergTextService(config, storage, serverConfig);
}

export function getGutenbergTextService(): GutenbergTextService {
  if (!_service) {
    throw new Error(
      'GutenbergTextService not initialized — call initGutenbergTextService() in setup()',
    );
  }
  return _service;
}
