# gutenberg-mcp-server — Design

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `gutenberg_search_books` | Search the Project Gutenberg catalog by title, people, contents, classification, or a combination of discovery filters | `query`, `topic`, `author`, `translator`, `editor`, `contributor`, `contents`, `lcc`, `media_type`, `languages`, `author_year_start`, `author_year_end`, `sort`, `ids`, `page`, `limit`, `mime_type`, `copyright` | `readOnlyHint: true` |
| `gutenberg_get_book` | Fetch full metadata for a single book by Gutenberg ID, including paginated RDF files | `id`, `files_offset` | `readOnlyHint: true`, `idempotentHint: true` |
| `gutenberg_get_text` | Retrieve the plain-text content of a book, stripped of the license boilerplate, with offset/limit chunking, or a `find` jump to a passage | `id`, `offset`, `limit`, `find`, `all_matches`, `whole_words` | `readOnlyHint: true`, `idempotentHint: true` |
| `gutenberg_browse_popular` | Return the most-downloaded books, optionally filtered by language, topic, format, or copyright status | `languages`, `topic`, `mime_type`, `copyright`, `lcc`, `media_type`, `limit` | `readOnlyHint: true` |

### Resources

The server publishes its reading and discovery guide at `skill://gutenberg-guide/SKILL.md`. Book metadata is available through `gutenberg_get_book`.

### Prompts

None. This is a data-access server without recurring agent interaction patterns that warrant a reusable prompt template.

---

## Overview

An MCP server wrapping Project Gutenberg's 78,000+ public-domain ebook corpus. Catalog discovery uses the ready local RDF mirror, with the keyless Gutendex API as fallback for search and popularity browse; a single-book lookup uses the mirror when it holds the requested ID, and otherwise reads the book's own RDF record from Gutenberg's content mirror. Full book text comes from the same content mirror. `gutenberg_get_text` fetches, strips boilerplate, and returns the literary content of a work in context-budget-safe chunks. No API key required.

**Audience:** Readers, students, literature researchers, writers, and AI agents doing textual analysis, quote-finding, or close reading of classic works.

---

## Requirements

- No authentication — Gutendex is fully public and keyless
- Gutendex base URL: `https://gutendex.com/books/` (the `/books` path redirects 301 → `/books/`; implementation must use trailing slash or follow redirects)
- Public Gutendex returns 32 results per page, and self-hosted instances may configure a larger page size (`>= 32`; `< 32` is unsupported); `next` and `previous` are full URLs, not cursor tokens
- Plain-text files are served from a Project Gutenberg content mirror (default `https://gutenberg.pglaf.org`, overridable via `GUTENBERG_TEXT_BASE_URL`) — never from the main site (`www.gutenberg.org`), whose Terms of Use prohibit automated access. Fetch URLs are built from the book ID, never from Gutendex's raw format URLs (which point at the main site):
  - `text/plain; charset=utf-8` → `/cache/epub/N/pgN.txt` on the mirror (same cache-path shape the main site uses; only the host changes)
  - `text/html` (fallback, when no UTF-8 format exists) → `/cache/epub/N/pgN-images.html` on the mirror
  - `text/plain; charset=us-ascii` has no compliant mirror path — these books resolve to `no_text_format` rather than ever fetching the main site
- UTF-8 files begin with a UTF-8 BOM (`\xEF\xBB\xBF`) — strip it.
- Files have `[header block] *** START OF ... *** [content] *** END OF ... *** [license footer]` structure; the regex-based extraction also tolerates files with no preceding header block (older catalog entries).
- Files use CRLF (`\r\n`) line endings throughout. The CRLF normalization step (step 6) handles this.
- Strip everything outside the `*** START ***` / `*** END ***` markers; keep a one-line provenance note in response metadata (the provenance citation still links to `www.gutenberg.org` — a human-facing reference, never fetched)
- Prefer `text/plain; charset=utf-8` from the formats map; fall back to `text/html` when no UTF-8 format exists; return `no_text_format` when neither is available
- Audio books (`media_type === "Sound"`) have no literary plain text — they may have a `text/plain` format in their formats map, but it is a readme/index file for the audio recording, not the literary work. Return a clear error for any `media_type === "Sound"` book regardless of format availability.
- Normalize all fetched text to UTF-8 before serving
- No rate-limit headers observed on Gutendex; apply conservative client-side throttling (e.g., 4 concurrent requests max)
- Cache catalog GET responses (TTL: 1 hour) and full-text file fetches (TTL: 24 hours) — the public-domain corpus changes rarely. A live search page is validated against one schema before anything reads it, and one unreadable row fails the page, because paging depends on row positions. `GutendexService` learns `nativePageSize >= 32` per instance from a full page 1 (raising the lower bound without locking when a single-page result exceeds 32), slices windows and validates whole-page caching (`gutendex/page/v2/`) against that page size (leaving oversized unconfirmed `page > 1` responses and contradictory `next: null` responses uncached), and probes page 1 once inside the 15-second catalog budget on an unconfirmed cold `page > 1` mismatch (`results.length > assumed`, contradictory `next: null`, or `404 Invalid page.`); `< 32` remains unsupported
- A caller page can span two native pages. When the two disagree (different counts, or a second page that is short or gone), one was cached before a catalog update: both are fetched again once, past the cache and within the same 15-second allowance. A pair that still disagrees fails as `catalog_unavailable`

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `CatalogMirrorService` | Local SQLite catalog harvested from Gutenberg's bulk RDF archive | Catalog discovery and metadata through `GutendexService` |
| `GutendexService` | Local catalog mirror; live Gutendex API (`gutendex.com/books/`) for search and popularity browse; the content mirror's per-book RDF record (`/cache/epub/N/pgN.rdf`) for single-book lookups | All four tools; `gutenberg_get_book` and `gutenberg_get_text` use it for metadata |
| `GutenbergTextService` | Project Gutenberg content mirror (`gutenberg.pglaf.org` by default) | `gutenberg_get_text` |

The catalog mirror persists across restarts; live catalog, per-book record, and text responses use tenant-scoped caching. Every catalog fetch shares one failure classifier: 404 is `not_found` for a book and `page_out_of_range` for Gutendex's `Invalid page.`; any other 4xx except 408 and 429 (another search 404 included), and 501, is the non-retryable `catalog_rejected`; 408, 429, 5xx, timeouts, network errors, and a 2xx body that does not parse are `catalog_unavailable` and retried. Each upstream call runs its retry ladder under a shared wall-clock budget (`src/services/upstream-deadline.ts`), which also owns the single place where an exhausted budget becomes a declared `ServiceUnavailable` reason and a caller cancel passes through untouched.

---

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| `GUTENDEX_BASE_URL` | No | Override Gutendex base URL (default: `https://gutendex.com/books/`), used for search and popularity browse when the local mirror cannot answer. Gutendex is self-hostable — useful for private instances. |
| `GUTENBERG_TEXT_BASE_URL` | No | Override the Project Gutenberg content mirror (default: `https://gutenberg.pglaf.org`, a mirror that permits automated access — see Design Decisions). Serves book text, the bulk catalog archive, and per-book catalog records. |
| `GUTENBERG_MIRROR_PATH` | No | Persistent SQLite catalog path shared by the server and the `mirror` commands (default: `$XDG_DATA_HOME/gutenberg-mcp-server/gutenberg-catalog.sqlite`, `~/.local/share` when `XDG_DATA_HOME` is unset, empty, or relative). The Docker image sets `/usr/src/app/.mirror/gutenberg-catalog.sqlite`. |
| `GUTENBERG_MIRROR_REFRESH_CRON` | No | Optional in-process refresh schedule; a host scheduler running `gutenberg-mcp-server mirror refresh` is preferred. |

No API keys. URL overrides support self-hosted Gutendex instances and Gutenberg mirrors. A blank or unsubstituted `${…}` value (an MCPB blank answer) reads as unset, so the defaults hold. `gutenberg-mcp-server mirror init|refresh|verify` (`src/services/catalog-mirror/mirror-cli.ts`) runs the mirror lifecycle from the compiled entry and prints `mirror path: <absolute path>` first.

---

## Implementation Order

1. Config (`src/config/server-config.ts`) — base URL overrides
2. `GutendexService` — catalog search/get with retry + response cache
3. `GutenbergTextService` — text fetch, BOM strip, `*** START ***/*** END ***` extraction, encoding normalization, chunking
4. `gutenberg_search_books` — catalog search tool
5. `gutenberg_get_book` — single-book metadata tool
6. `gutenberg_browse_popular` — popularity-ranked list tool
7. `gutenberg_get_text` — full-text retrieval tool (most complex — implement last when text service is verified)

Each step is independently testable. The text service can be unit-tested with a synthetic fixture that exercises BOM stripping, marker extraction, and chunking without hitting the network.

---

## Tool Specifications

### `gutenberg_search_books`

**Purpose:** Search and filter the Project Gutenberg catalog. Entry point for finding books.

**Source:** the ready local RDF mirror; cold/unreadable mirrors fall back to `GET https://gutendex.com/books/?search=...&topic=...&languages=...&sort=...&page=...&mime_type=...&copyright=...`. Parameterized SQLite predicates apply before both totals and page selection, with ID tie-breaks for popular ordering. Empty results remain local answers. A search with `ids` keeps this mirror-or-Gutendex path, with no per-ID RDF fan-out.

Each mirror query word can occur in a primary title, alternative title, or creator name. The `author` filter instead requires all words to match a single creator’s name or aliases. The mirror's catalog fold (`foldCatalogText`) ignores case (with Greek final sigma folded) and accents (NFKD, combining-mark removal, then æ→ae, œ→oe, ø→o, ß→ss, ł→l, ð→d, þ→th), folds typographic quotes (`‘ ’` → `'`, `“ ”` → `"`), replaces Unicode dashes `[\p{Pd}\u2212]` with `' '`, spaces unspaced single-letter initials followed by a letter (`H.G.Wells`, `J.R.R.`, `É.Z.`, `А.С.`), and collapses whitespace, in time linear in the text's length. All seven folded mirror filters (`query`, `author`, `contributor`, `editor`, `contents`, `translator`, and `topic` on search and browse) use this fold: `foldCatalogTerms` (used by word filters `query`, `author`, `contributor`, `translator`, `editor`) strips `, ; : " ( ) [ ]` from both ends of each word after folding curly quotes (dropping standalone `, ; : " ( ) [ ]` or `&` words when another searchable word remains, leaving lone punctuation searches intact), keeps runs of spaced single-letter initials together as one phrase term (`S. O. S.` → `"s. o. s."`, `C. R. M. F.` → `"c. r. m. f."`) while breaking cross-word merging at dropped tokens, trimmed outer punctuation, and multi-initial words (`U.S.A. G. L.` → `["u. s. a.", "g. l."]`, `H.G.Wells` → `["h. g.", "wells"]`), and keeps dash-joined words together as one phrase term (`D-Day` → `"d day"`, `x-ray` → `"x ray"`). Any phrase term (containing a space and starting with a word character, across word filters, `topic`, and `contents`) starts at a word boundary across all occurrences in the string, while single-word terms keep literal substring matching. When a mirror search with leading/trailing `?`, `!`, or `'` on any word filter matches nothing (`total === 0`), it retries once by trimming those characters directly inside `foldCatalogTerms` (preserving dropped-token and outer-delimiter boundaries across both pass 1 and retry, including bare dash/accent separators kept alongside normalized `SearchParams`), adopting the retry when `total > 0`, echoing the rewritten words with balanced outer delimiters in `effectiveCriteria`, and disclosing the ignored punctuation in `notice`. Words that fold empty are removed. Blank filters are unset (including `sort: ""` via framework `blank_as_absent`, while whitespace-only `sort` stays rejected). A text filter that is not blank but folds to nothing (only accents, marks, or dashes) fails with `unsearchable_filter` before either catalog is read, because unsetting it would return the whole catalog as if it matched. Only `ids: []`, which selects nothing anyway, is exempt. Passage `find` retains its separate accent-sensitive fold. Live matching is upstream-defined and rejects more than four words with `query_requires_mirror` before any request.

Schema v6 adds nullable catalog metadata. A migrated row keeps its data and checkpoint. A refresh reprocesses the archive while any row still lacks v6 metadata (`author_aliases IS NULL`), v9 detail metadata (`series IS NULL`), or v10 file metadata (`files IS NULL`), even at an unchanged checkpoint. Mirror discovery discloses partial coverage for queries, author aliases, contributors, contents, and LCC while pre-v6 rows (`author_aliases IS NULL`) remain. Canonical author names, stored editors, and stored media types are immediately searchable. Schema v7 indexes only rows with SQL NULL `author_aliases`. Discovery checks that index in the same SQLite transaction as the result page. A stored empty list means the record was inspected. Schema v8 re-folds all nine `*_folded` columns in place from persisted raw columns in 500-row batches with the FTS `books_au` trigger suspended and restored, preserving `NULL` columns without harvesting. Schema v9 adds `editors_folded` (backfilled in 500-row batches from `editors` with `books_au` suspended and restored, preserving `NULL` on rows without editors), plus nullable `edition` (`pgterms:marc250`) and `series` (`pgterms:marc440`) columns and a partial index `books_uninspected_series` on `series IS NULL`. Schema v10 adds nullable `files` (`TEXT`, full RDF `pgterms:file` list as JSON) and a partial index `books_uninspected_files` on `files IS NULL`, checked in `hasUninspectedBookDetails` without affecting `hasUninspectedRdf` or discovery `partialCoverage`.

Harvesting downloads the compressed RDF archive beside the SQLite database before opening it for parsing. This releases the network connection before XML processing and page commits. A partial download resumes from its saved byte count when the content mirror confirms the representation with a strong ETag. The entry cursor tracks progress through that representation separately from the byte range.

Schema v5 normalizes stored MARC subtitle/contributor/volume markers, preserving bibliographic separators and literal dollars, then rewrites all five folded columns without harvesting. Titles update with the FTS trigger active; folded-only updates suspend and restore that trigger. Null translator columns remain null. RDF ingestion and live normalization share the title normalizer. Discovery uses `instr` on folded values, preserving literal percent/underscore punctuation rather than FTS token semantics.

`translator` and `editor` follow the same word rule against folded JSON columns (`translators_folded`, `editors_folded`): every nonblank word must occur in a translator or editor name as a folded literal substring, and different words may land on different people of one book. Gutendex has no translator or editor filter, so both are mirror-only; with the mirror unable to answer, `translator` fails with `translator_requires_mirror` and `editor` fails with `filter_requires_mirror` (`data.filter: "editor"`) rather than dropping the constraint. Schema v4 added `translators_folded` and schema v9 adds `editors_folded`, each backfilled in 500-row batches on first open with no harvest. Search and browse result rows include `translators` and `editors` (`editors` is `null` when an older live Gutendex omits it, and renders as `Not available`; empty lists render as `None`). `contributor` covers only credits outside authors, translators, and editors.

`media_type` lists all seven catalog types (`Text`, `Sound`, `Dataset`, `Image`, `MovingImage`, `Collection`, `StillImage`) in its description on both discovery tools. When a search or browse with `media_type` returns no books and none of the supplied values matches one of those seven (case-insensitively), the empty-result notice appends `Catalog media types are Text, Sound, Dataset, Image, MovingImage, Collection and StillImage.`.

`author_year_start` and `author_year_end` match an author with a known birth or death year on or after the start and on or before the end. A start later than the end fails with `reversed_year_range`: an author whose birth falls before one bound and death after the other would satisfy it, so the reversed pair returned books instead of nothing. Alone, each bound reads the stored per-book extremes. Together, the mirror also requires one author to meet both bounds, so an author whose only known year falls outside the range is dropped even when another author of the book falls inside. Gutendex checks the bounds separately; when the live fallback answers a two-bound search, a notice says so.

All three catalog tools expose `catalogSource` and `catalogAsOf` in structured results and the text trailer. `mirror` identifies a local catalog read and carries the last recorded bulk-archive checkpoint, or null if unavailable. `live` identifies Gutendex discovery and `rdf` a per-book RDF lookup, both with a null date. Only `ids: []` omits provenance. The archive checkpoint can lag individual rows during a refresh. Empty advice names only normalized supplied filters, with MIME-prefix examples when relevant. A mirror-only language-presence lookup on empty three-letter-code results suppresses the English-code hint for known codes; a failed optional lookup preserves the answer and omits the unverified hint, without a live request. Live fallback retains the exact-code caveat. An empty live ASCII query adds an accent hint. Search reports IDs that matched nothing under these filters only on page 1 without more pages. Browse at the cap points to continuation; below the cap it may also suggest raising the limit.

Both discovery tools declare `inputAliases: { language: 'languages' }`, accept `mime_type` (literal format-key prefix; lowercase type/subtype before the first semicolon, leaving parameter suffix case intact) and `copyright` (`"true"`, `"false"`, `"null"`, OR). False is the source's public-domain-in-the-USA classification; null remains unknown. Blank optional strings and empty language/copyright lists are unset. An explicit `ids: []` selects nothing without catalog I/O. Language items retain their advertised length of 2–3 characters; overlong values explain that codes such as "en" or "fr" must be separate items. Both tools declare typed `effectiveCriteria` and `notice` enrichment for full text and structured output; empty first-page matches are successful empty collections, while exhausted pages retain `page_out_of_range`.

```ts
tool('gutenberg_search_books', {
  description: 'Search the Project Gutenberg catalog of 78,000+ public-domain books by title, author and contributor credits, table of contents, classification, media type, or other catalog criteria. Popularity uses downloads in the last 30 days at the source snapshot. Use is_readable to select an edition for gutenberg_get_text.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  inputAliases: { language: 'languages' },

  input: z.object({
    mime_type: z.string().optional().describe('Literal format MIME prefix; blank means unset.'),
    copyright: z.array(z.enum(['true', 'false', 'null'])).optional().describe('Any selected copyright status: false means public domain in the USA, null means unknown; empty means all.'),
    author: z.string().optional(),
    editor: z.string().optional(),
    contributor: z.string().optional(),
    contents: z.string().optional(),
    lcc: z.array(z.string()).optional(),
    media_type: z.array(z.string()).optional(),
    query: z.string().optional()
      .describe('Every nonblank query word matches a literal substring in a primary title, alternative title, or author name on the mirror, ignoring case, accents, curly quotes, initial spacing, and dashes. More than four words require the local mirror.'),
    topic: z.string().optional()
      .describe('Phrase to match against subjects and bookshelves, ignoring case and, on the local mirror, accents, curly quotes, initial spacing, and dashes. Example: "detective" matches the "Detective Fiction" bookshelf and "Detective and mystery stories" subject. Separate from query — topic searches categorization metadata, not title/author.'),
    translator: z.string().optional()
      .describe('Every nonblank whitespace-separated word must match a translator name as a literal substring, ignoring case, accents, curly quotes, initial spacing, and dashes; words can land on different translators of one book. Requires the local mirror. Example: "maude" finds the Aylmer and Louise Maude translations.'),
    languages: z.array(z.string().min(2).max(3, 'Use a catalog language code such as "en" or "fr". Pass several codes as separate items.')).optional()
      .describe('Filter to books in any of these catalog language codes, exactly as results report them ("en", not "eng"). Example: ["en"] for English, ["fr", "de"] for French or German, ["enm"] for Middle English. The catalog spans 60+ languages; English is by far the largest set.'),
    author_year_start: z.number().int().optional()
      .describe('Include only books with an author who has a known birth or death year on or after this year (positive = CE, negative = BCE). With author_year_end, this is the earlier year, or the same one, and one author must meet both bounds.'),
    author_year_end: z.number().int().optional()
      .describe('Include only books with an author who has a known birth or death year on or before this year (positive = CE, negative = BCE). With author_year_start, this is the later year, or the same one, and one author must meet both bounds. Example: author_year_start=1800 with author_year_end=1899 returns books with 19th-century authors.'),
    sort: z.enum(['popular', 'ascending', 'descending']).default('popular')
      .describe('Result ordering. "popular" (default) sorts by downloads in the last 30 days at the source snapshot, descending. "ascending" and "descending" sort by Gutenberg ID number.'),
    ids: z.array(z.number().int().positive()).optional()
      .describe('Narrow results to specific Gutenberg ID numbers. Other filters (search, topic, languages) still apply when ids is provided — a conflicting language filter will reduce or empty the result. Serialized as comma-separated values in the query string (e.g., ids=84,1342). Use gutenberg_get_book for single-ID lookups; this parameter suits batch pre-fetching of known IDs.'),
    limit: z.number().int().positive().default(20).describe('Requested books per page, capped at 32.'),
    page: z.number().int().positive().default(1)
      .describe('Page number for paginated results (1-indexed). Each page returns up to 32 books. The response includes totalCount so the caller knows how many pages exist.'),
  }),

  output: z.object({
    books: z.array(z.object({
      id: z.number().describe('Gutenberg ID — pass to gutenberg_get_book for the full record or gutenberg_get_text to read the book.'),
      title: z.string().describe('Book title.'),
      authors: z.array(z.object({
        name: z.string().describe('Author name in "Last, First" format.'),
        birth_year: z.number().nullable().describe('Author birth year, or null if unknown.'),
        death_year: z.number().nullable().describe('Author death year, or null if unknown or still living.'),
      })).describe('Author(s) of the work.'),
      translators: z.array(z.object({
        name: z.string(),
        birth_year: z.number().nullable(),
        death_year: z.number().nullable(),
      })).describe('Translators of this edition.'),
      editors: z.array(z.object({
        name: z.string(),
        birth_year: z.number().nullable(),
        death_year: z.number().nullable(),
      })).nullable().describe('Editors of this edition, or null when an older live Gutendex omits them.'),
      languages: z.array(z.string()).describe('Catalog language codes for this edition.'),
      lcc: z.array(z.string()).nullable(),
      media_type: z.string(),
      subjects: z.array(z.string()).describe('Library of Congress subject headings for the work.'),
      download_count: z.number().describe('Downloads in the last 30 days at the source snapshot.'),
      has_plain_text: z.boolean().describe('True for Text records with UTF-8 plain text; use is_readable for reader support.'),
      is_readable: z.boolean().describe('Eligible Text record with UTF-8 plain text, or HTML without audio formats; mirror file existence is not guaranteed.'),
    })).describe('Matching books, ordered by the sort parameter.'),
    requestedLimit: z.number().describe('Requested books per page.'),
    appliedLimit: z.number().describe('Books per page after capping at 32.'),
    totalCount: z.number().describe('Total number of books matching the query across all pages.'),
    page: z.number().describe('Current page number.'),
    hasMore: z.boolean().describe('True if there are additional pages of results.'),
    notice: z.string().optional().describe('Actionable guidance for an empty selection, or a caveat that the live catalog checked author_year_start and author_year_end separately. The caveat can accompany results.'),
  }),

  errors: [
    {
      reason: 'unsearchable_filter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A query, author, contributor, contents, topic or translator value holds only accents, marks, or dashes, which catalog matching ignores.',
      recovery: 'Supply searchable text in the field named in the error, or omit that field to search without it.',
    },
    {
      reason: 'reversed_year_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'author_year_start is later than author_year_end.',
      recovery: 'Put the earlier year in author_year_start and the later year in author_year_end. Write BCE years as negative numbers, so 500 to 400 BCE is -500 to -400.',
    },
    {
      reason: 'filter_requires_mirror', code: JsonRpcErrorCode.ValidationError,
      when: 'A contributor, author, contents, media type, or LCC filter needs the unavailable mirror.',
      recovery: 'Remove the named filter or initialize the local catalog mirror.', thrownBy: 'service',
    }, {
      reason: 'translator_requires_mirror',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A translator filter was supplied while the local mirror could not answer.',
      recovery: 'Remove the translator filter and read translators from gutenberg_get_book, or ask the server operator to initialize or repair the local catalog mirror.',
      thrownBy: 'service',
    },
    {
      reason: 'query_requires_mirror',
      code: JsonRpcErrorCode.ValidationError,
      when: 'More than four query words were supplied while the local mirror could not answer.',
      recovery: 'Shorten the query to at most four words, or ask the operator to initialize or repair the local mirror.',
      thrownBy: 'service',
    },
    {
      reason: 'page_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The requested page number is past the last page of results for this query.',
      recovery: 'Request a page within the available range, or restart at page 1. The first page reports totalCount — divide it by appliedLimit and round up to find the last page.',
    },
    {
      reason: 'catalog_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The Project Gutenberg catalog did not answer, or returned an unreadable page, within the time this server allows for one search.',
      recovery: 'The catalog is unreachable or too slow right now. Retry later; if it keeps failing, the catalog service itself is degraded and a different query will not help.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'catalog_rejected',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The live Project Gutenberg catalog refused the search outright rather than failing temporarily.',
      recovery: 'Repeating the search will not help, and another query is refused the same way. Ask the server operator to check the configured catalog address or initialize the local catalog mirror.',
      thrownBy: 'service',
    },
  ],
})
```

**`format()` rendering:** IDs, titles, authors, languages, subjects, media type, LCC codes, downloads in the last 30 days at the source snapshot, `has_plain_text`, and `is_readable`; total count, page, and continuation. Catalog text (titles, author names, languages, subjects) is Markdown-escaped. The criteria trailer carries the JSON in a code span.

---

### `gutenberg_get_book`

**Purpose:** Fetch the complete metadata record for a single book by its Gutenberg ID, including the full formats map needed before fetching text.

**Source:** the ready local RDF mirror; on a miss, `GET <GUTENBERG_TEXT_BASE_URL>/cache/epub/{id}/pg{id}.rdf`, the book's own record on the content mirror, parsed with the same `parseBookRdf` the mirror harvest uses. The RDF is authoritative for existence: a 404 is `not_found` with no Gutendex request. A 200 that does not parse to a whole book, including a record cut short before its closing `</rdf:RDF>`, is `catalog_unavailable`. The parsed record is cached for one hour at `gutenberg/book/v4/{id}`. `edition` (`pgterms:marc250`, string or null) and `series` (`pgterms:marc440`, string[] in document order, `[]` when inspected empty, `null` on pre-v9 mirror rows) are cleaned like `source_imprint`. `files` lists every `pgterms:file` with `rdf:about` and `dcterms:format` in document order (`application/zip` wins over paired inner or `application/octet-stream` types; else first non-`application/octet-stream`, else first; first `dcterms:extent` parsed as a non-negative safe integer or `null`), capped at `FILES_PAGE_SIZE = 100` entries per call from `files_offset` with `files_total` and `files_next_offset` (`[]` when inspected empty or past-end, `null` on pre-v10 mirror rows), while `formats` stays unchanged.

```ts
tool('gutenberg_get_book', {
  description: 'Fetch Project Gutenberg metadata by book ID: titles, author names and aliases, translators, editors, contributor credits, edition and series statements, source notes, release date, imprint, reading ease, table of contents, subjects, classification, available formats, and paginated RDF file listings (use files_offset to page past 100 files, such as multi-track audiobooks). Use is_readable before gutenberg_get_text.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  inputAliases: { book_id: 'id' },

  input: z.object({
    id: z.number().int().positive()
      .describe('Project Gutenberg book ID. Visible in Gutenberg URLs (e.g., gutenberg.org/ebooks/1342) and returned by gutenberg_search_books and gutenberg_browse_popular. Example: 1342 for Pride and Prejudice, 2600 for War and Peace.'),
    files_offset: z.number().int().min(0).default(0)
      .describe('Zero-based offset into the RDF files list (up to 100 files per call). Pass files_next_offset from the previous response to page through remaining files.'),
  }),

  output: z.object({
    id: z.number().describe('Gutenberg ID.'),
    title: z.string().describe('Book title.'),
    authors: z.array(z.object({
      name: z.string().describe('Author name in "Last, First" format.'),
      birth_year: z.number().nullable().describe('Birth year, or null if unknown.'),
      death_year: z.number().nullable().describe('Death year, or null if unknown or still living.'),
      aliases: z.array(z.string()).nullable(),
      webpage: z.string().nullable(),
    })).describe('Primary author(s).'),
    translators: z.array(z.object({
      name: z.string(),
      birth_year: z.number().nullable(),
      death_year: z.number().nullable(),
    })).describe('Translators, if this is a translated work.'),
    editors: z.array(z.object({
      name: z.string(),
      birth_year: z.number().nullable(),
      death_year: z.number().nullable(),
    })).describe('Editors, if any.'),
    subjects: z.array(z.string()).describe('Library of Congress subject headings.'),
    bookshelves: z.array(z.string()).describe('Project Gutenberg bookshelf categories (e.g., "Best Books Ever Listings", "Category: Classics of Literature").'),
    languages: z.array(z.string()).describe('Catalog language codes for this edition.'),
    copyright: z.boolean().nullable().describe('Copyright status: false = public domain in the USA, true = under copyright, null = unknown.'),
    media_type: z.string().describe('Source media type; use is_readable for reader support.'),
    download_count: z.number().describe('Downloads in the last 30 days at the source snapshot.'),
    alternative_titles: z.array(z.string()).nullable(),
    contributors: z.array(z.object({ name: z.string(), role: z.string(), birth_year: z.number().nullable(), death_year: z.number().nullable() })).nullable(),
    contents: z.string().nullable(),
    lcc: z.array(z.string()).nullable(),
    release_date: z.string().nullable(),
    edition: z.string().nullable(),
    series: z.array(z.string()).nullable(),
    reading_ease: z.string().nullable(),
    source_imprint: z.string().nullable(),
    source_notes: z.array(z.string()).nullable().describe('Direct RDF bibliographic notes, in order. [] means inspected empty; null means unavailable.'),
    is_readable: z.boolean().describe('Eligible Text record with UTF-8 plain text, or HTML without audio formats; mirror file existence is not guaranteed.'),
    summary: z.string().nullable().describe('First entry of summaries, not necessarily primary, or null when the source has none.'),
    summaries: z.array(z.string()).describe('Every source-provided summary, sorted. Empty when there are none.'),
    formats: z.record(z.string(), z.string()).describe('Map of MIME type to download URL. Key types: "text/plain; charset=utf-8" (preferred for gutenberg_get_text), "text/html", "application/epub+zip", "image/jpeg" (cover). Not every format is present for every book.'),
    files: z.array(z.object({
      url: z.string(),
      mime_type: z.string(),
      size_bytes: z.number().int().nonnegative().nullable(),
    })).nullable().describe('Paginated RDF files in document order (up to 100 per call). [] means inspected empty or offset past end; null means unavailable.'),
    files_total: z.number().int().nonnegative().nullable(),
    files_offset: z.number().int().nonnegative(),
    files_next_offset: z.number().int().nonnegative().nullable(),
    has_plain_text: z.boolean().describe('True for Text records with UTF-8 plain text; HTML-only editions may have is_readable=true.'),
  }),

  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No book exists with the given ID.',
      recovery: 'Verify the ID with gutenberg_search_books. Gutenberg IDs are positive integers; this ID does not match any entry in the catalog.',
    },
    {
      reason: 'catalog_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The Project Gutenberg catalog did not answer, or returned an unreadable record, within the time this server allows for one lookup.',
      recovery: 'The catalog is unreachable or too slow right now. Retry later; if it keeps failing, the catalog service itself is degraded and another ID will fail the same way.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'catalog_rejected',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The Project Gutenberg catalog refused the lookup outright rather than failing temporarily.',
      recovery: 'Repeating the lookup will not help. If other IDs are refused the same way, ask the server operator to check the configured content mirror.',
      thrownBy: 'service',
    },
  ],
})
```

**`format()` rendering:** title, alternative titles, author aliases and links, role-tagged contributors (with years), release date, edition, series, imprint, reading ease, table of contents, LCC codes, subjects, bookshelves, languages, copyright, downloads in the last 30 days at the source snapshot, summaries, source notes, readability flags, all formats, and the paginated RDF `Files` slice (links with byte sizes or `Size: Not available`, showing/total/offset header, continuation line naming `files_next_offset` when more follow, `None` when empty or past-end, and `Not available` when `files` is `null`). Empty collections read `None`; unavailable nullable fields read `Not available`. Catalog text is Markdown-escaped. Source notes sit in a fenced `text` block instead, because most hold a URL an agent may copy and escaping would put a backslash inside it. Each format renders as a Markdown link (`[mime](url)`); a record with no formats reads `**Formats:** None`.

---

### `gutenberg_get_text`

**Purpose:** Retrieve the literary content of a book as plain text, stripped of the Gutenberg license boilerplate, with offset/limit chunking for context-budget management.

**Upstream calls:**
1. The local mirror, else `GET https://gutenberg.pglaf.org/cache/epub/{id}/pg{id}.rdf` — the book's catalog record, which resolves which format (`text/plain; charset=utf-8` or `text/html`) the book has, from the formats map
2. `GET https://gutenberg.pglaf.org/cache/epub/{id}/pg{id}.txt` (or `pg{id}-images.html` for the HTML fallback) — fetch the full file from the configured Project Gutenberg content mirror; a file above 8 MiB reads as four parallel byte ranges (see Full-Text Handling). The URL is built directly from the book ID, never from the catalog record's raw format URL — the formats map's URLs point at the main site (`www.gutenberg.org`), which the fetch path must never touch (see Design Decisions).

**This is the core design challenge.** Full notes in the Design Decisions section below.

```ts
tool('gutenberg_get_text', {
  description: 'Retrieve the plain-text content of a Project Gutenberg book, stripped of the standard license header and footer. Front matter such as producer credits, the title page, contents, and prefaces stays in the text. For long works — novels routinely run 500KB–2MB — use offset and limit to read in chunks rather than fetching the whole book at once, or pass find to jump to a known passage without paging. The response reports totalChars and remainingChars for reliable pagination, textUpdated for the revision those offsets belong to, and copyright for the edition\'s catalog copyright status. Prefers UTF-8 plain text; falls back to an HTML edition converted to text; refuses audio books (media_type "Sound") with a clear error.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    id: z.number().int().positive()
      .describe('Project Gutenberg book ID. Use gutenberg_search_books or gutenberg_get_book to find IDs. Example: 1342 for Pride and Prejudice, 2600 for War and Peace, 84 for Frankenstein.'),
    offset: z.number().int().min(0).default(0)
      .describe('Offset into the stripped literary text (after boilerplate removal), in UTF-16 code units. 0 returns the beginning. Continue at the prior offset + length; the upstream work can change after the cached text expires. An offset inside a two-unit character starts at that character. With find, the search starts here and the returned chunk starts at the match.'),
    limit: z.number().int().min(1).default(20000)
      .describe('Requested maximum length in UTF-16 code units, capped locally at 50,000. Paragraph trimming may return less; continue at offset + length. Trimming never cuts before a find match ends. A chunk never splits a character, so length can be one less than limit, or 2 when limit is 1.'),
    all_matches: z.boolean().optional().describe('With find, return up to 100 match offsets. Continue at match.nextOffset when offsetsTruncated is true.'),
    whole_words: z.boolean().optional().describe('With find, keep only whole-word matches: one is skipped when a letter, combining mark, or digit stands on both sides of either of its ends.'),
    find: z.string().trim().optional()
      .describe('A passage to locate instead of paging to it: the response starts at the first occurrence at or after offset and adds match, and an absent passage fails with passage_not_found rather than returning other text. Matching ignores letter case and whitespace around find. Any run of spaces, tabs, or line breaks matches any other such run, so a hard-wrapped line still matches. Straight and curly quotes match each other. Accents count: "cafe" does not match "café". Everything else is literal, with no wildcards or patterns, so an italic word stored as _word_ needs its underscores. A match can sit inside a longer word unless whole_words is true. A blank find is an ordinary read.'),
  }),

  output: z.object({
    id: z.number().describe('Gutenberg book ID.'),
    title: z.string().describe('Book title, from the catalog record.'),
    text: z.string().describe('The requested chunk of literary text, stripped of Gutenberg license boilerplate. Encoding: UTF-8. Line endings: normalized to LF. In text converted from HTML, an equation the edition stores with its TeX source appears in place as that TeX. Print page-number markers are omitted, and superscripts/subscripts read as ^2, ^{...}, or _{...} (ordinals directly after a digit and [...] stay plain).'),
    offset: z.number().describe('Where this chunk begins, in UTF-16 code units: the match start when find matched, or one before the requested offset when that fell inside a character.'),
    length: z.number().describe('Length of this chunk in UTF-16 code units. Can be 2 when limit is 1, since a character is never split.'),
    requestedLimit: z.number().describe('Limit requested, in UTF-16 code units, before capping.'),
    appliedLimit: z.number().describe('Limit applied, in UTF-16 code units, at most 50,000.'),
    totalChars: z.number().describe('Total length of the stripped literary text in UTF-16 code units. Use with offset and length to determine progress and plan subsequent calls.'),
    remainingChars: z.number().describe('UTF-16 code units remaining after this chunk (totalChars - offset - length). 0 means this chunk includes the end of the book.'),
    hasMore: z.boolean().describe('True if there is more text after this chunk. When true, call again with offset = offset + length and no find.'),
    textUpdated: z.string().nullable().describe('Date (YYYY-MM-DD) on the "Most recently updated" line of the source file\'s header. Null when the header gives no clear date.'),
    copyright: z.boolean().nullable().describe('Copyright status: false = public domain in the USA, true = under copyright, null = unknown.'),
    provenance: z.string().describe('One-line source note: Project Gutenberg ID, title, and license URL. Always "Project Gutenberg eBook #{id}: {title} — https://www.gutenberg.org/ebooks/{id} — License: www.gutenberg.org/license".'),
    sourceFormat: z.enum(['text/plain; charset=utf-8', 'text/plain; charset=us-ascii', 'text/html'])
      .describe('The format that was fetched. "text/html" indicates HTML-to-text conversion was applied because no plain-text format was available.'),
    match: z.object({
      offset: z.number().describe('Start of the match, in UTF-16 code units like offset and totalChars.'),
      length: z.number().describe('UTF-16 code units the match spans in the stored text. Can differ from the length of find, since a whitespace run matches a run of any length.'),
      offsets: z.array(z.number()).optional().describe('Start positions of the returned matches.'),
      offsetsTruncated: z.boolean().optional().describe('Additional matches follow this page.'),
      nextOffset: z.number().optional().describe('End of the final match on a truncated page.'),
      laterMatches: z.number().describe('Non-overlapping occurrences after this one. While above 0, repeat the same find and whole_words with offset = match.offset + match.length for the next.'),
      wholeWords: z.boolean().optional().describe('True when whole_words kept only whole-word matches. Absent otherwise.'),
    }).optional().describe('Where find matched. Absent on a read without find.'),
  }),

  errors: [
    {
      reason: 'text_file_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The catalog entry exists but its mirror text file returned HTTP 404.',
      recovery: 'Inspect gutenberg_get_book for another readable edition; this mirror file is missing.',
      thrownBy: 'service',
    },
    {
      reason: 'text_fetch_rejected',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The mirror permanently rejected this text request.',
      recovery: 'Inspect gutenberg_get_book for another edition. Repeating the same request will not resolve a permanent mirror rejection.',
      thrownBy: 'service',
    },
    {
      reason: 'text_too_large',
      code: JsonRpcErrorCode.InvalidRequest,
      when: 'The text file is larger than this server can download within one call (over 40 MiB).',
      recovery: "This book's text file is too large for this server to download within one call; repeating the call will not help. Search gutenberg_search_books for another edition of the work.",
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'invalid_text_response',
      code: JsonRpcErrorCode.SerializationError,
      when: 'The mirror returned an empty document, HTML on a plain-text path, or recognizable server failure document.',
      recovery: 'Try another readable edition from gutenberg_search_books; the mirror did not supply a valid text document.',
      thrownBy: 'service',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No book exists with the given ID.',
      recovery: 'Verify the ID with gutenberg_search_books. The ID must be a positive integer matching a catalog entry.',
    },
    {
      reason: 'audio_book',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The book is an audio recording (media_type "Sound"), not a text book — no literary plain text is available.',
      recovery: 'This Gutenberg entry is an audio book. Use gutenberg_search_books or gutenberg_get_book to find a text edition of the same work, then call gutenberg_get_text on that ID.',
    },
    {
      reason: 'no_text_format',
      code: JsonRpcErrorCode.NotFound,
      when: 'The book has no UTF-8 plain-text or HTML edition available to read (for example an ASCII-only or PDF/TeX-only entry).',
      recovery: 'Call gutenberg_get_book to inspect the available formats. The book may only exist as EPUB, PDF/TeX, ASCII-only, or other formats this server cannot read as text.',
    },
    {
      reason: 'offset_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The offset is greater than or equal to totalChars (past the end of the book).',
      recovery: 'Use an offset less than totalChars. A prior response\'s remainingChars field shows how much text is left.',
    },
    {
      reason: 'passage_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'find has no occurrence at or after offset, or none that is a whole word when whole_words is true.',
      recovery: 'Try a shorter phrase, or a lower offset if the passage may sit earlier in the book. Matching ignores letter case, treats any whitespace run as one space, and treats straight and curly quotes alike; accents, dashes, and underscores around italic words must match the text exactly. With whole_words, a phrase found only inside longer words does not match; retry without it to reach those.',
    },
    {
      reason: 'text_fetch_failed',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The Gutenberg mirror had a transient failure, answered a byte-range read inconsistently, or the download did not finish within the remaining upstream allowance.',
      recovery: 'Project Gutenberg file servers are sometimes slow. Retry after a short delay. If the error persists, the file may be temporarily unavailable.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'catalog_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The catalog record lookup that precedes reading a book did not answer, or returned an unreadable record, within the time this server allows.',
      recovery: "This failed before any text was requested: the content mirror did not supply the book's catalog record. Retry later; the same mirror serves the text, so reading cannot succeed until it answers again.",
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'catalog_rejected',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The catalog record lookup that precedes reading a book was refused outright rather than failing temporarily.',
      recovery: "Repeating the request will not help: the content mirror refused the book's catalog record before any text was requested. Ask the server operator to check the configured content mirror.",
      thrownBy: 'service',
    },
  ],
})
```

**`format()` rendering:** provenance and title (Markdown-escaped), chunk position, requested/applied limits with the text update date ("Not available" when null) and copyright status ("Public Domain (USA)", "Under Copyright", or "Unknown", read directly from the fresh `Book` record with zero extra requests), then literary text in a fence longer than any embedded backtick run. Structured text and offsets remain unchanged. A `find` read adds a `**Match:**` line with the match offset, length, and later-match count before the text, and both match continuations repeat `whole_words=true` when it applied. When `hasMore` is true, continue with `offset + length`, and a `find` read's closing line says to drop `find`, because keeping it jumps to the next occurrence or fails with `passage_not_found`. An ordinary find with later matches gives the next occurrence's starting search offset. An all-matches page lists the returned offsets and supplies a continuation only if the list is truncated.

**Passage search (`find`):** one scan over the text the server already stores, from `offset`, with no index. The scan compares one key per UTF-16 code unit: case-folded, every whitespace unit collapsed into one key (and a run of them read as one), straight and curly quotes sharing a key. A unit whose case fold changes length compares as itself, so match offsets stay in stored-text coordinates. The first match sets `match`, the returned chunk starts there, and the same scan counts non-overlapping later matches. With `all_matches` it retains up to 100 start positions (`match.offsets`), the stored line around each match (`match.contexts`, cut to at most 80 UTF-16 code units per side without splitting a surrogate pair, rendered in a collision-safe fenced `text` block beside offsets), and the actual source end of the final returned hit for continuation. Whitespace folding can give two occurrences different lengths in the stored text. The caller's signal is checked before the scan, since nothing can abort it once it holds the event loop. `limit` still applies from the match start: trimming to a paragraph break never cuts before the match end, and a `limit` below the match length cuts the match short.

**Whole words (`whole_words`):** a word character is a Unicode letter, combining mark, or decimal digit, compared as a whole code point; everything else is a boundary, including hyphens, apostrophes, and the underscores around italics. A match is dropped when word characters stand on both sides of either edge, and the character before `offset` is read from the book, so a search starting mid-word cannot take that start for a boundary. A dropped match falls back as a mismatch does, which keeps an overlapping valid match reachable and the scan linear. The rule applies before the first match is chosen, later matches are counted, and the offset page is filled. Scripts written without spaces are not segmented.

---

### `gutenberg_browse_popular`

**Purpose:** Rank the most-downloaded books with language, topic, MIME-prefix, copyright, media-type, and LCC filters. Entry point for discovery ("what are the most-read classics?").

**Source:** the same mirror-first search path, first page only (up to 32), with popular sorting and the shared discovery filters. Media type uses case-insensitive exact equality and LCC uses literal case-insensitive prefixes. Each list matches any entry. An active media-type or LCC filter requires the local mirror. Truncated responses carry a typed `continuation` with tool `gutenberg_search_books` and executable `arguments` preserving all filters. The continuation starts at page 2 with the same applied page size so it begins at the first unseen book. Empty results preserve requested/applied caps, `shown: 0`, `truncated: false`, criteria and a notice, with no continuation.

```ts
tool('gutenberg_browse_popular', {
  description: 'Browse up to 32 Gutenberg books ordered by downloads in the last 30 days at the source snapshot, with the shared discovery filters. Returns IDs, titles, authors, languages, LCC codes, media types, counts, and readability flags.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  inputAliases: { language: 'languages' },

  input: z.object({
    mime_type: z.string().optional().describe('Literal format MIME prefix; blank means unset.'),
    copyright: z.array(z.enum(['true', 'false', 'null'])).optional().describe('Any selected copyright status: false means public domain in the USA, null means unknown; empty means all.'),
    languages: z.array(z.string().min(2).max(3, 'Use a catalog language code such as "en" or "fr". Pass several codes as separate items.')).optional()
      .describe('Restrict to books in these catalog language codes, exactly as results report them ("en", not "eng"). Example: ["en"] for English only, ["de", "fr"] for German or French, ["ang"] for Old English. Omit for all languages.'),
    topic: z.string().optional()
      .describe('Phrase to match against subjects and bookshelves, ignoring case and, on the local mirror, accents, curly quotes, initial spacing, and dashes. Example: "science fiction", "adventure", "detective". Applies on top of the language filter.'),
    media_type: z.array(z.string()).optional(),
    lcc: z.array(z.string()).optional(),
    limit: z.number().int().min(1).default(20)
      .describe('Requested book limit, capped locally at 32. Default 20.'),
  }),

  output: z.object({
    books: z.array(z.object({
      id: z.number().describe('Gutenberg ID.'),
      title: z.string().describe('Book title.'),
      authors: z.array(z.object({
        name: z.string(),
        birth_year: z.number().nullable(),
        death_year: z.number().nullable(),
      })).describe('Author(s).'),
      translators: z.array(z.object({
        name: z.string(),
        birth_year: z.number().nullable(),
        death_year: z.number().nullable(),
      })).describe('Translators of this edition.'),
      editors: z.array(z.object({
        name: z.string(),
        birth_year: z.number().nullable(),
        death_year: z.number().nullable(),
      })).nullable().describe('Editors of this edition, or null when an older live Gutendex omits them.'),
      lcc: z.array(z.string()).nullable(),
      media_type: z.string(),
      languages: z.array(z.string()).describe('Language codes.'),
      download_count: z.number().describe('Downloads in the last 30 days at the source snapshot — the popularity ranking basis.'),
      has_plain_text: z.boolean().describe('True if media_type is "Text" AND a UTF-8 text/plain format is available via gutenberg_get_text.'),
      is_readable: z.boolean().describe('Eligible Text record with UTF-8 plain text, or HTML without audio formats; mirror file existence is not guaranteed.'),
    })).describe('Top books by downloads in the last 30 days at the source snapshot, most popular first.'),
    totalInCatalog: z.number().describe('Number of known matches across all pages. Check the notice for partial RDF coverage.'),
    requestedLimit: z.number().describe('Book limit requested before capping.'),
    appliedLimit: z.number().describe('Book limit applied locally, at most 32.'),
  }),

  errors: [{
    reason: 'unsearchable_filter', code: JsonRpcErrorCode.ValidationError,
    when: 'The topic holds only accents, marks, or dashes, which catalog matching ignores.',
    recovery: 'Supply searchable topic text, or omit topic to browse without it.',
  }, {
    reason: 'filter_requires_mirror', code: JsonRpcErrorCode.ValidationError,
    when: 'A media type or LCC filter needs the unavailable mirror.',
    recovery: 'Remove the named filter or initialize the local catalog mirror.', thrownBy: 'service',
  }, {
    reason: 'catalog_unavailable', code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'The Project Gutenberg catalog did not answer, or returned an unreadable or incomplete page, within the time this server allows for one browse.',
    recovery: 'The catalog is unreachable or too slow right now. Retry later; if it keeps failing, the catalog service itself is degraded and a narrower filter will not help.',
    retryable: true, thrownBy: 'service',
  }, {
    reason: 'catalog_rejected', code: JsonRpcErrorCode.Forbidden,
    when: 'The live Project Gutenberg catalog refused the browse outright rather than failing temporarily.',
    recovery: 'Repeating the browse will not help, and another filter is refused the same way. Ask the server operator to check the configured catalog address or initialize the local catalog mirror.',
    thrownBy: 'service',
  }],
})
```

**`format()` rendering:** ranked list with IDs, titles, authors, languages, media type, LCC codes, downloads in the last 30 days at the source snapshot, readability flags, and requested/applied limits. Enrichment discloses actual truncation and a count ceiling using the same window, with a same-filter popular-search continuation. Catalog text is Markdown-escaped; the criteria and continuation arguments render as JSON in code spans.

---

## Full-Text Handling — Detailed Design

This section specifies `gutenberg_get_text`'s text-processing pipeline. It is the primary engineering surface in this server.

### Pipeline

```
1. Resolve format             — from formats map: prefer "text/plain; charset=utf-8",
                                fall back to "text/html"; us-ascii-only books have no
                                compliant mirror path and go straight to no_text_format
2. Fetch file                  — URL is built from the book ID against the configured PG
                                mirror (default gutenberg.pglaf.org), never from the catalog
                                record's raw format URL: .../cache/epub/N/pgN.txt for utf-8,
                                .../cache/epub/N/pgN-images.html for the html fallback;
                                remaining shared 50s upstream allowance after catalog resolution.
                                The first GET is the ordinary request. A declared
                                Content-Length over 40 MiB (41,943,040 bytes) fails at once as
                                text_too_large. An uncompressed body over 8 MiB served with
                                Accept-Ranges: bytes and a strong ETag is cancelled and re-read
                                as 4 parallel byte ranges (Range, Accept-Encoding: identity,
                                If-Range: <ETag>), each validated against the first response,
                                assembled into one buffer, and decoded once; every other body
                                (8 MiB or less, compressed, no ranges, no or weak ETag) reads
                                on one connection, so HTML keeps its compressed transfer
3. Decode as UTF-8             — the mirror serves generated UTF-8 bytes for both formats;
                                reject recognized invalid documents, not content headers alone
4. Strip BOM                  — remove a leading decoded UTF-8 BOM if present
5. HTML→text if needed        — tokenize once, decode character references once, exclude
                                metadata/template content and print page-number markers,
                                render <sup>/<sub> notation, preserve block and table
                                boundaries (whitespace-only text between table, row, and
                                cell tags is dropped so a row stays on one line; <br> is
                                one newline and the ASCII whitespace after it is dropped
                                outside <pre>), then empty every line holding no visible
                                character; plain-text editions skip this
6. Normalize whitespace       — normalize CRLF→LF and collapse 3+ consecutive newlines to 2;
                                read the update date from the header above the START marker
7. Extract literary content   — extract between complete START/END marker lines when present,
                                stripping a trailing blank-line-separated
                                `End of Project Gutenberg['’]s` paragraph before `*** END OF`;
                                otherwise retain the processed text; reject empty documents
                                and recognized whole-document failure templates before caching
8. Apply offset/limit         — slice the resulting string at [offset : offset + limit];
                                trim the trailing cut to the last paragraph break within
                                500 chars of the limit to avoid mid-paragraph cuts
                                (may return slightly fewer units than limit); move either end
                                off the middle of a surrogate pair; with find, the slice
                                starts at the first match instead of offset
9. Compute metadata           — totalChars, remainingChars, hasMore, provenance string
```

### Boilerplate boundaries (verified live)

The `*** START ***` marker appears at line 27 for Pride and Prejudice (UTF-8 files), but line number varies. Older-style files (e.g. the US-ASCII editions this server no longer fetches — see Design Decisions) start at line 1 with the `*** START ***` marker, no preceding header block. The regex handles both, so it stays tolerant of that layout wherever it shows up (e.g. inside an HTML-fallback source):

```
/^\*{3} START OF THE PROJECT GUTENBERG EBOOK .+? \*{3}$/m
/^\*{3} END OF THE PROJECT GUTENBERG EBOOK .+? \*{3}$/m
```

CRLF (`\r\n`) line endings are normalized to LF before matching marker lines (step 6), so extraction does not depend on carriage-return handling in the regular expressions.

The header above `*** START ***` in UTF-8 files contains: title, author, release date, most-recently-updated date, language, credits. The catalog record has all of them except the update date, so the pipeline reads that one before the header is dropped and stores it with the text as `textUpdated`. Both generated editions print it as `Most recently updated: September 1, 2026` under the release date, and many files have no such line. Only the text above the START marker is searched. No line, a value that is not a calendar date, or two lines that disagree gives null. The plain-text and HTML editions of one book can carry different dates, so it always describes the file that was read. The footer below `*** END ***` is the full Project Gutenberg license (verified: ~350 lines for Pride and Prejudice). Strip it entirely. When both START and END markers are present (TXT and HTML), `extractLiteraryContent` also strips a trailing blank-line-separated `End of Project Gutenberg['’]s` paragraph immediately before `*** END OF`, requiring preceding content so markerless files, mid-body mentions, and single-paragraph bodies stay intact. The provenance note in the response covers the legal attribution obligation.

### Soft line-break trimming

Rather than cutting at exactly `offset + limit` characters, find the last `\n\n` (paragraph break) within 500 characters before the limit. If found, cut there; otherwise retain the bounded slice even if it ends mid-paragraph. A cut that lands inside a surrogate pair backs up one unit, or takes the whole character when that would leave the chunk empty, and an `offset` inside a pair starts at that character. Continue at `offset + length` in either case.

### Caching

Cache the extracted (stripped, normalized) text through tenant-scoped storage at `gutenberg/text/v7/{id}`, with a 24-hour TTL. Chunking and passage search run after cache lookup. The version segment moves whenever the pipeline changes what it stores, so offsets from an older key version do not carry over. Fetching and processing buffer the whole book in memory; the one bound on a single book is the 40 MiB download ceiling, and there is no synchronous parsing deadline.

In-memory storage limits entries, not bytes, so there `TextCache` also holds cached texts to 256 MiB across all tenants, counted at two bytes per character. It trims `tenantId` to match `StorageService`, releases stale tracking on `get()` miss, and protects keys with in-flight writes against concurrent eviction. Each cache write deletes expired texts, then the least recently read ones until the rest fit, using best-effort `Promise.allSettled` eviction that rethrows caller abort, logs only the safe `cacheKey`, and restores failed non-expired deletes at the LRU front so they evict first on the next pass. A text over the whole budget is served without being cached. Persistent backends keep texts outside the process, so the budget does not apply to them.

Catalog page, single-book and text cache writes are awaited best effort: a rejected write returns fetched data and logs `Cache write failed` with only the safe cache key. Caller cancellation preserves the original rejection. A failed cache read fails the call. Text response titles, `copyright` (`boolean | null`), and provenance come from current normalized catalog metadata on the fresh `Book` record (zero extra requests) even when a text cache entry retains an older title; the text cache key and offsets do not change.

### HTML fallback

A small minority of books lack a `text/plain; charset=utf-8` format and only have `text/html`. In this case:
- Fetch the mirror's `/cache/epub/N/pgN-images.html` (ID-derived, like the plain-text path — never the catalog record's raw `text/html` format URL, which points at the main site)
- Tokenize once with parse5-sax-parser, excluding title, script, style, and nested template content without building a document tree
- Decode character references once during parsing; retain Unicode and literal escaped references
- An `<img>` with a nonempty `data-tex` emits that TeX where it stands, with no delimiter added or removed. That attribute alone decides: equations can carry an empty `alt`, and figures carry descriptive ones, so `alt` is never read. Every other image emits nothing
- Print page-number elements (ASCII-whitespace-delimited class tokens `pagenum`, `pageno`, `pagenumc`, or `nopagenum`, case-insensitive) are omitted with same-tag nesting depth before block, table, equation, and script handling. Standalone markers drop their own source line so sentences do not split into paragraphs across pages, while preserving `afterBreak` and `afterVerse` state
- `<sup>` and `<sub>` render in Gutenberg's plain-text notation (`^d` for a single ASCII digit, `^{...}` / `_{...}` otherwise), hoisting leading and trailing whitespace outside the notation and leaving blank elements, `[...]` markers, `data-tex` equations, and English `<sup>` ordinals (`st`/`nd`/`rd`/`th`) immediately after an ASCII digit plain
- In an HTML stanza, adjacent verse-line blocks are separated by one newline. A blank line separates stanzas.
- A `<br>` emits one newline, matching the plain-text editions' one newline per line with a blank line between stanzas and other blocks. Outside `<pre>`, the ASCII whitespace after it up to the next visible text (the source line break and indentation, which a browser drops at a line start) emits nothing; `&nbsp;` indentation stays, and other source whitespace stays as it is, so hard-wrapped prose and cells keep their lines. Inside `<pre>`, `a<br>\nb` reads `a\n\nb`
- Preserve block breaks, table cell separators, and distinct rows, including optional closing tags. Whitespace-only text outside an open cell (between table, row, and cell tags) is source layout and is dropped, so it cannot break a row across lines; a nested table's cells never end the cell that holds it, and a row or the table closes a cell the tokenizer saw no end tag for
- Empty every line that holds no visible character: indentation nodes, `&nbsp;` spacers, and empty cells leave such lines. Plain-text editions keep theirs, since they are the source's own
- Apply the same `*** START ***/*** END ***` extraction if markers are present in the HTML source; otherwise strip all markup and return the full document body

The HTML fallback is less clean than plain text — formatting artifacts from markup are possible. Surface this via `sourceFormat: 'text/html'` in the response so callers know.

Validate media type and document shape before caching. Plain-text paths reject HTML documents; HTML paths reject narrowly recognized whole-document server templates, never error keywords inside prose or missing Gutenberg markers. Permanent mirror failures use `text_file_not_found` (404) or `text_fetch_rejected` (HTTP 501 and any other 4xx but 408 and 429); a file over the 40 MiB ceiling uses `text_too_large`; invalid documents use `invalid_text_response`; transient failures, and a byte range answered inconsistently with the first response, use `text_fetch_failed`. Cache keys include the processing version so prior cached extraction cannot bypass validation.

---

## Workflow Analysis

### `gutenberg_get_text` call flow

| # | Call | Purpose | Notes |
|:--|:-----|:--------|:------|
| 1 | Ready local mirror, else `GET <content mirror>/cache/epub/{id}/pg{id}.rdf` | Resolve formats + verify media_type | Cached; throws `audio_book` or `no_text_format` early; a fetch consumes the remaining 15s ladder budget |
| 2 | `GET <text URL>` (rewritten to HTTPS /cache/ path); above 8 MiB, 4 parallel byte ranges | Fetch full file (no redirect required after URL rewrite) | Cached; ~500KB–3MB for most books, up to 40 MiB (*Webster's Unabridged Dictionary*, 28,956,350 bytes, reads in about 25–27 s); attempts, ranges, and retries consume the remainder of the shared 50s upstream allowance |
| — | In-process pipeline | BOM strip, HTML parsing when needed, marker extraction, normalize, chunk | CPU-only; depends on file size and format |

Two upstream calls total for a cache miss, one (or zero) for a cache hit. One absolute 50s upstream allowance starts before catalog resolution; catalog network work gets at most 15s and text attempts consume the remainder. Storage and synchronous extraction are not hard bounded by that allowance. Metadata must precede text format selection. Actual expiry says the download did not finish in time; exhausted transient retries say the mirror remained temporarily unavailable.

### Typical agent workflow

```
gutenberg_search_books(query="frankenstein")
  → id: 84, has_plain_text: true, is_readable: true

gutenberg_get_text(id=84, offset=0, limit=20000)
  → text: "Chapter 1. Letter 1…", totalChars: 448000, remainingChars: 428000

gutenberg_get_text(id=84, offset=20000, limit=20000)
  → text: "…", remainingChars: 408000
  ... (repeat until remainingChars === 0)
```

---

## Design Decisions

| Decision | Rationale |
|:---------|:----------|
| **4 tools, no resources or prompts** | The corpus is purely read-only; no resources add capability that tools don't already cover; no recurring interaction patterns warrant a prompt template. Lean surface reduces cognitive load. |
| **Separate `gutenberg_browse_popular` from `gutenberg_search_books`** | `browse_popular` has a distinct entry-point intent ("what should I read?") and simpler inputs. Merging it into `search_books` would bury its discovery affordance behind optional parameters. A separate tool also makes it usable as a heartbeat/health-check with zero required inputs. |
| **`gutenberg_get_book` is a separate tool from `search_books`** | The full formats map (needed before `get_text`) is not returned by search — agents need a dedicated lookup step after finding a candidate. Also allows direct ID-based access without a search round-trip when the ID is already known. |
| **Offset/limit chunking over streaming or pagination tokens** | Offset/limit is stateless (no server-side cursor), stable (within one cache key version, the same offset always returns the same content; a change to the text pipeline moves HTML offsets and bumps the key version), and safe for retry. Cursor-based pagination requires server-side state and complicates partial retries. Streaming is not supported by the MCP transport. |
| **Soft paragraph-boundary trimming on limit** | Cutting at exactly N characters mid-sentence degrades the LLM's context. A 500-character backtrack to the nearest paragraph break adds negligible overhead and produces much cleaner chunks. |
| **Prefer `text/plain; charset=utf-8` > `text/html`; no `text/plain; charset=us-ascii` fallback** | UTF-8 is the canonical modern encoding. US-ASCII-only entries (older catalog uploads) have no path on the PG-sanctioned mirror this server sources from — serving them would mean fetching the human-only main site (`www.gutenberg.org`), which its Terms of Use prohibit for automated access. Those books cleanly return `no_text_format` instead. HTML fallback is lossy but preferable to an outright error when no plain text exists. |
| **Strip boilerplate via `*** START ***/*** END ***` markers (regex, not line-number heuristic)** | Line numbers vary per file (verified: P&P has START at line 27). The markers are the canonical, stable boundary. Regex is robust to line-number drift. |
| **Cache stripped text, not raw file bytes** | The post-extraction text is what every request re-uses. Caching raw bytes wastes memory and requires re-running the extraction pipeline on every request. |
| **24-hour text cache TTL, 1-hour catalog TTL** | Text files are effectively immutable (updated at most a few times a year). Catalog metadata changes more often (download counts, new additions). Different TTLs reflect actual update frequency. |
| **No `author_year_start/end` in `browse_popular`** | `browse_popular` is a discovery shortcut, not a research tool. Year-range filtering on a popularity browse is a niche compound query that belongs in `search_books` where the fuller filter set is available. |
| **Separate `is_readable` and `has_plain_text`** | `is_readable` requires Text with UTF-8 plain text, or HTML without any audio format key; this excludes metadata and audio-index records from reading recommendations. It does not guarantee the generated mirror file exists. `has_plain_text` keeps Text + UTF-8 meaning. Both are computed at hydration without harvesting. The reader still attempts supported formats on non-Sound records regardless of the flag. |
| **Nullable source notes in the mirror** | Direct RDF book descriptions preserve explicit edition references without another fetch. An additive nullable column keeps existing rows readable with `null`; the next normal harvest distinguishes populated notes from inspected-empty `[]`. A record read from the per-book RDF carries `[]` or its notes; `null` remains only on mirror rows not yet re-harvested. |
| **Positive requested limits with local output caps** | Text stays bounded at 50,000 characters and browse at 32 books without adding upstream work. Requested/applied limits are explicit; actual remaining text or catalog matches determine truncation. |
| **`ids` as comma-separated query string value** | The Gutendex API accepts ids as a single comma-separated value (`ids=84,1342`), not as repeated URL parameters (`ids=84&ids=1342` only returns the last value). Other filters still apply when ids is set — a conflicting language filter reduces results. The Zod input is `z.array(z.number())` and the service layer joins with commas. |
| **Fetch URLs are ID-derived, never taken from the catalog record** | The catalog's format URLs (Gutendex's and the RDF's) point at the main site (`www.gutenberg.org/ebooks/N...`), which is off-limits to automated fetches (see the mirror-preference row above). The server instead builds the mirror cache path directly from the book ID (`/cache/epub/N/pgN.txt`, `/cache/epub/N/pgN-images.html`) — this also sidesteps the HTTPS→HTTP redirect that Gutendex's own `/ebooks/N.txt.utf-8` URL issues, which modern Node.js runtimes won't follow. |
| **MIME-prefix discovery filter** | Format-key prefixes select a corpus before counts and pagination; readability flags still describe each returned edition's reader support. |
| **Tri-state copyright discovery filter** | Corpus selection preserves copyrighted, public-domain-in-USA and unknown source classifications independently, without implying worldwide legal clearance. |
| **`summary` as nullable, with the full `summaries` array alongside** | Source-provided summaries are sorted when read from RDF and keep upstream order on a live Gutendex search row. `summary` is the first entry, not necessarily primary, or null when absent. `summaries` preserves the complete set; `content[]` lists entries beyond `summary` without repeating it. |
| **`content[]` states absent fields rather than omitting them** | `structuredContent` carries `[]` and `null` verbatim, so a formatter that drops the line leaves a `content[]`-only client unable to distinguish a known-empty field from one the server never reported. Every collection and nullable in `gutenberg_get_book`, and the per-book subject list in `gutenberg_search_books`, therefore render unconditionally. Sentinel-based `format-parity` linting exercises one populated value per leaf and cannot catch value-dependent omission, so the empty states are covered by tests instead. |
| **Refuse audio books explicitly** | Audio books have `media_type: "Sound"` and no literary text. Returning a readme file or an error without a clear message would confuse agents. The `audio_book` error contract gives a specific reason and recovery path. |
| **Passage search is `find` on `gutenberg_get_text`, not a separate tool** | The scan runs over text the server already stores, adds no index, and a separate tool would repeat the fetch path. Callers jump to a quote or heading in one call instead of paging a novel in ~15. |
| **`find` is scanned by hand, not with a regex** | A regex built from caller text throws on long input, goes super-linear on periodic text, and can start a match inside a surrogate pair. A single linear pass over per-code-unit keys is bounded whatever the text or `find` holds, so `find` needs no length limit. |
| **Offsets stay UTF-16 code units, and chunks move off split characters** | Every offset a caller already holds counts UTF-16 units, the cheapest index into a JavaScript string. Counting code points instead would move offsets in every text that holds a supplementary character and need a pass over the book to resolve one. Only a cut inside a surrogate pair was wrong, so only that moves. |
| **Whole-word matching is opt-in** | Substring matching finds inflections and phrases that start mid-word, and existing callers page by its counts. `match.wholeWords` and the printed continuations carry the rule forward, since a continuation without it would count differently. |
| **Source notes are fenced, not escaped** | Most notes hold a URL an agent may copy; escaping would put a backslash inside it. A fenced `text` block carries them verbatim. |
| **Mirror-only discovery filters** | Alternative titles widen `query` on the mirror. `author` matches all words to one creator and their aliases, `contributor` matches credited names, and `contents` matches a literal whitespace-normalized phrase. Media type and LCC filter search and browse before counts and pagination. If the mirror cannot answer, these five explicit filters report `filter_requires_mirror` with the filter name. |
| **`translator` is mirror-only and fails loudly without it** | Gutendex has no translator parameter. Dropping the filter on the live fallback would return an unfiltered list that looks like a match, so the call fails with `translator_requires_mirror` instead. |
| **Two author-year bounds require one author to meet both** | A book-level OR over the stored extremes lets one author satisfy the start and another the end, which matches neither author's lifespan. The mirror checks per author; the live catalog cannot, and says so in a notice. |
| **`languages` takes 2–3 letter catalog codes, with no off switch on the raised cap** | The catalog holds three-letter codes (`ang`, `enm`) the old two-character cap rejected. The raised cap only accepts input that was previously rejected and changes no existing call's result, so an off switch would add a mode with nothing to protect; exact matching stays, and a three-letter miss such as `eng` gets a notice that codes match exactly. |
| **One 50s upstream allowance for a reading call, composed with `ctx.signal`** | The absolute allowance starts before metadata resolution, caps catalog network work at 15s, and gives text attempts and retries the remainder. Slow successful bodies can finish without a 30s attempt restart. Storage and synchronous extraction are not hard bounded; cancellation is preserved. |
| **Standalone catalog calls retain a full 15s network budget** | Mirror and cache waits do not consume that budget unless the reader supplies its absolute deadline. Fast transient failures retry within the remaining allowance. Actual deadline expiry and exhausted transient retries retain distinct messages. |
| **Upstream outages are declared contract reasons, not bubbled fetch errors** | `catalog_unavailable` (all four tools) and `text_fetch_failed` (`gutenberg_get_text`) carry a recovery hint to both `structuredContent.error.data` and the mirrored `content[]` text. A catalog refusal that repeating cannot fix (any 4xx but 408 and 429, and 501) is the separate, non-retryable `catalog_rejected`, so a caller does not retry it as an outage; a 2xx body that does not parse stays `catalog_unavailable`. Their messages name the catalog or the book rather than the resolved request URL, which embeds an operator-configured, overridable base URL. The original error stays on `cause` for server-side logs. A caller cancel is never relabelled — it is not an upstream outage, and advertising a retry for it would be wrong. |
| **`GUTENDEX_BASE_URL` and `GUTENBERG_TEXT_BASE_URL` override env vars** | Gutendex is open-source and self-hostable; the project explicitly encourages it. Some deployers may also run Gutenberg mirrors. Overrides cost nothing to implement and unlock private/enterprise deployments. |
| **Per-user default mirror path and a compiled `mirror` subcommand** | A launch-directory-relative `./.mirror` is found only when the server starts from the checkout that built it, so a plugin or bundle install, launched from any directory, never read the mirror an `npx` run built. The default is `$XDG_DATA_HOME/gutenberg-mcp-server/gutenberg-catalog.sqlite`, the same file from every launch directory; the Docker image pins `GUTENBERG_MIRROR_PATH` to its `.mirror` volume. Node cannot run the shipped `.ts` scripts from `node_modules`, so the lifecycle commands compile into `dist/` as `gutenberg-mcp-server mirror` with an `init`, `refresh`, or `verify` action, dispatched from the entry before the server starts, and run under Node or Bun. An existing `./.mirror` database is read only when `GUTENBERG_MIRROR_PATH` points at it. |
| **Single-book lookups read the per-book RDF, and its 404 is authoritative** | Gutendex's per-book detail endpoint lags the catalog and fails independently of the content mirror: for books posted since the last harvest, and for IDs that do not exist, it stalls until the catalog budget runs out. The per-book RDF is Project Gutenberg's own record on the host the text comes from, so a 200 is the record and a 404 is `not_found`, with no Gutendex request. The cost: when the content mirror is down, a `gutenberg_get_book` the local mirror cannot answer fails, where Gutendex might have answered; `gutenberg_get_text` could not read that book then either, since the same host serves the text. |
| **Large texts read as parallel byte ranges after an ordinary first GET** | gutenberg.pglaf.org caps each connection at about 0.3–0.4 MB/s, so one connection carries only 15–20 MB inside the 50-second allowance, while four parallel ranges each keep nearly the single-connection rate. The first GET stays so HTML keeps its compressed transfer and a small book costs no extra request; only an uncompressed body over 8 MiB with `Accept-Ranges: bytes` and a strong ETag is cancelled and re-read as four ranges. The ranges decode once after assembly, so a UTF-8 character split at a boundary survives, and a range that does not continue the first response exactly fails the read rather than assemble mixed bytes. All ranges and retries share the one allowance and the caller's cancel. |
| **Paginated `files` alongside unchanged `formats` on `gutenberg_get_book`** | `formats` keeps one URL per MIME type for Gutendex parity, which hides extra audiobook tracks, alternate editions, and archives. Turning `formats` values into arrays would break existing callers, while uncapped `files` would emit ~108 KB JSON + ~91 KB Markdown on large Sound (`26471`, 989 files) or page-image (`22542`, 829 files) records. A fixed 100-entry `files` slice paged by `files_offset` bounds payloads to ~15 KB per surface with zero extra upstream requests (`gutenberg/book/v4/{id}` cache and schema v10 `files` column), selecting `application/zip` whenever a zip pairs it with inner or `application/octet-stream` MIME types. |
| **`language` input alias on both discovery tools** | Callers filtering one language commonly send `language` instead of `languages`. `inputAliases: { language: 'languages' }` keeps advertised `tools/list` schemas unchanged, preserves all `languages` coercion/validation/notices, rejects conflicting both-key calls with a recovery hint, and emits canonical `languages` in browse continuations. |

---

## Known Limitations

| Limitation | Detail |
|:-----------|:-------|
| **Audio entries are metadata-only** | `media_type: "Sound"` records are rejected by the reader regardless of formats. Other media types follow the supported UTF-8 plain-text or HTML formats. |
| **ASCII-only entries are unreadable** | Older catalog entries whose only plain-text format is `text/plain; charset=us-ascii` have no path on the PG-sanctioned mirror this server sources from — serving them would require fetching the human-only main site, which its Terms of Use prohibit. These return `no_text_format` rather than falling back to the main site. |
| **No chapter-aware chunking** | Chapter boundaries in Gutenberg plain-text files are not consistently marked across the catalog (headings vary — "Chapter I", "CHAPTER 1", "Part First", etc.). The design uses paragraph-boundary chunking, which is reliable and consistent. True chapter detection would require per-book parsing heuristics and is deferred; `find` with the heading text jumps to a chapter start without it. |
| **HTML fallback quality** | Books fetched via the HTML fallback may include formatting artifacts from markup conversion. The `sourceFormat` field signals this so agents can note the limitation. |
| **Gutendex page size capped at 32** | Caller discovery pages are capped at 32 books per request. Public Gutendex returns 32 results per page with no `page_size` parameter, while self-hosted instances may configure a larger `nativePageSize >= 32` (`< 32` is unsupported). `GutendexService` learns the upstream page size per instance and maps each requested page onto one or two native pages. On either source, callers retain their chosen `limit` when advancing `page`. |
| **Very large books** | War and Peace is ~3MB of stripped text, over 150 20,000-character chunks. The in-process cache holds dozens of books this size, but complete ingestion by an agent would require many sequential calls. This is a corpus property, not a server limitation — the chunking design exists specifically to handle it. The largest files are a download limit: a file over 8 MiB reads as four parallel ranges (*Webster's Unabridged Dictionary*, 28,956,350 bytes, in about 25–27 s), and one over 40 MiB fails with `text_too_large`. |
| **Gutenberg mirror latency** | The configured content mirror can be slow, and gutenberg.pglaf.org caps each connection at about 0.3–0.4 MB/s. The same host serves book text, the bulk catalog archive, and per-book catalog records, so while it is down a `gutenberg_get_book` the local mirror cannot answer fails along with reading. A shared 50s upstream allowance permits slow successful downloads, and the 24-hour text cache avoids repeated fetches. Eligible formats do not guarantee file existence; missing files retain `text_file_not_found`. |
| **Gutendex API availability** | Gutendex is a community-run service, and cold queries routinely stall past its own gateway boundary. It answers search and popularity browse only when the local mirror cannot. A ladder that exhausts its budget surfaces `catalog_unavailable` with a retry hint, and a refusal surfaces `catalog_rejected`; the `GUTENDEX_BASE_URL` override exists to allow fallback to a private Gutendex instance if the public one is unavailable. |
