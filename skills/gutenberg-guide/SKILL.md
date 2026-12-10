---
name: gutenberg-guide
description: Gates and workflows for the gutenberg_* tools over Project Gutenberg. Covers deciding whether a book can be read, why a title, accent, or translator search comes back empty, finding a novel's opening or a chapter inside a book, jumping to a known passage or paging long works, ranking reading lists by downloads, and comparing editions and translations. Use when finding, reading, quoting, or recommending books from Project Gutenberg.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.5"
---

## Scope

Project Gutenberg's catalog and book text, keyless. Most records are public domain in the USA; the catalog also holds copyrighted editions and audio recordings. The mirror indexes primary and alternative titles, people, and cataloged tables of contents. A catalog search cannot locate a quotation in the body of a book. A passage is found inside a known book: gutenberg_get_text jumps to it with `find`, or you page the book and scan the chunks yourself.

## Identifiers

| Identifier | Comes from | Notes |
|:--|:--|:--|
| Gutenberg ID | gutenberg_search_books, gutenberg_browse_popular, or a `gutenberg.org/ebooks/<id>` URL | One ID is one edition, volume, part, translation, or recording, never a whole work (see Workflows) |
| Character offset | `offset` + `length` of the previous gutenberg_get_text response | A position in the server's stripped text, not in the source file; `match.offset` from `find` uses the same coordinates |
| LCC prefix | `lcc` on catalog rows | Selects a literature or subject class. `["PS", "PR"]` includes American and English literature. A missing classification is different from an inspected empty list. |
| MIME prefix | the `formats` keys from gutenberg_get_book | Selects records that list a format, nothing more (see Gates) |

## Gates

**Use `is_readable` to select eligible text editions, then handle the reader's result.** Every search, browse, and get_book row carries it. True means a Text record has UTF-8 plain text, or HTML without audio formats; it does not prove the generated mirror file exists. A qualifying edition can still fail with `text_file_not_found`. Three look-alikes mislead:
- The `formats` map: audio record 26471 (*Spoon River Anthology*, `media_type` "Sound") lists `text/html` and is not readable; gutenberg_get_text refuses it with `audio_book`.
- The `mime_type` filter: `"text/html"` returns 26471 too. Use `media_type: ["Sound"]` to find recordings or `["Text"]` to select text records. Check `is_readable` before reading.
- `has_plain_text`: false with `is_readable` true means an eligible HTML-only edition (79044, 49965). A successful read has `sourceFormat` "text/html", but the text is converted from markup: table rows sit on one line with tab-separated cells, verse keeps one line per line break with a blank line between stanzas, and layout artifacts are possible.

`is_readable` is a result field, not a search argument; passing it to gutenberg_search_books fails with `invalid_arguments`. Prefer true rows for reading recommendations. False also covers non-Text records and HTML audio indexes; the reader still attempts supported formats on non-Sound records, and refuses Sound with `audio_book`. Records with no UTF-8 text or HTML edition (40, ASCII-only; 10836, PDF/TeX-only) fail with `no_text_format`.

**Before reporting that Gutenberg lacks a book, rule out the search's blind spots.** `query` matches words in primary titles and author names. The mirror also matches alternative titles.
- For a pen name use `author`: `samuel clemens` can find books credited to Mark Twain. For an illustrator use `contributor`, then check the returned edition’s credits in gutenberg_get_book. A story in a collection may appear only in `contents`: `speckled band` finds edition 1661. These filters need the local mirror.
- The local mirror ignores case and accents for query, translator and topic matching, including ligatures and letters such as æ/ae, œ/oe and ß/ss. Live catalog matching is upstream-defined and may require accents: retry an empty unaccented author/title query with the original spelling before declaring absence. This does not change passage `find`, where accents must match.
- `query` does not search translators: `maude` does not return *War and Peace* (2600, translated by Aylmer and Louise Maude). Use the `translator` filter instead (`maude` there finds the Maude translations). Every word must match a translator name, ignoring case and accents, and it needs the local mirror: a server on the live catalog fails with `translator_requires_mirror`, and then you read translators from gutenberg_get_book.
- Translated editions can have different primary and alternative titles. Search the author’s name with `languages` to find translations across title variants.
- Language codes match exactly as results report them: `en`, not `eng`. Some real codes are three letters (`ang`, `enm`), but `eng` is not one: it returns nothing, with a notice saying so.

**`catalog_unavailable` is not an empty result.** On a server answering from the live catalog, a search can time out and then succeed on an identical retry; retry before concluding anything. A lookup by known ID (gutenberg_get_book, gutenberg_get_text) can fail the same way when the content mirror is slow; retry it once as well. `catalog_rejected` is different: the catalog refused the request outright, and repeating it or changing the query will not help, so report it rather than retry. A missing ID returns `not_found`, which is an answer. When discovery falls back to Gutendex, the server rejects queries over four words with `query_requires_mirror` (and the `translator` filter with `translator_requires_mirror`): shorten to the most distinctive words, such as the surname plus one title word.

**Check which catalog answered when comparing editions.** `catalogSource` is `mirror` for the local catalog, `live` for Gutendex discovery, and `rdf` for a per-book RDF lookup. `catalogAsOf` is the last recorded bulk-archive checkpoint. A null date means the server has no archive date for that answer. When discovery reports partial metadata coverage, a missing alias, alternative title, contributor, contents phrase, or LCC match is inconclusive until `mirror refresh` completes.

**Author-year filters mean "alive at some point in the range", and drop authors with no known years.** `author_year_start` 1800 with `author_year_end` 1899 keeps David Garnett (1892–1981) and Thomas Garnett (1766–1802), and drops an author whose birth and death years are both unknown, or whose only known year falls outside the range. With both bounds, one author must meet both: a book whose two authors each meet one bound does not match. The live catalog cannot check that and says so in a `notice`. There is no nationality field. `topic` is a substring over subjects and bookshelves, so `american` also pulls in *Ulysses* (4300) through its "Banned Books List from the American Library Association" shelf. Use a specific phrase for a shelf or subject. For American literature use the LCC prefix `PS`.

**`copyright: true` does not mean unavailable.** It marks the edition, often a modern translation: *Metamorphosis* (5200, translated by David Wyllie) is copyrighted and readable. Filter `copyright` to `["false"]` only when the user needs US public domain.

**Read text only through gutenberg_get_text, never the `formats` URLs.** Those point at www.gutenberg.org; gutenberg_get_text returns the book with the license header and footer removed and offsets for paging.

## Workflows

**Quote an opening.** gutenberg_get_text strips the license header and footer but keeps the front matter: producer credits, title page, contents, illustration lists, prefaces. *Pride and Prejudice* (1342) opens with a long preface and an illustration list, so its first sentence starts at character 34,237 of 728,264; *Frankenstein* (84) and *Les Misérables* (17489) open with a contents list. Read from offset 0 at `limit` 50000 (the cap) and find where the narrative starts before quoting. If you already know the first words, pass them as `find` to land past the front matter in one call, and check the match is the opening, not a later quotation. Plain-text editions are hard-wrapped near 70 columns: join single line breaks inside a paragraph (paragraphs are separated by a blank line), and read `_underscores_` as italics. Cite with the response's `provenance` line.

**Pull a chapter.** There is no chapter index, and heading styles vary even within one book: 1342 has "Chapter I." inside an illustration caption and "CHAPTER III." on its own line. Use `find` with the heading: it ignores letter case and line wrapping, so it also matches mid-sentence mentions. The first hit is usually the contents or an illustration list near the start (84 lists "Chapter 3" in its contents; 1342 lists "Heading to Chapter I."). Pass `all_matches: true` with `find` to collect heading candidates. Read from a candidate offset with `find` omitted to distinguish the heading from a contents entry. End the chapter at the next heading. Multi-volume works restart numbering: each Livre of 17489 has its own "Chapitre I", so pin the volume and book before counting.

**Page a long text.** Use `find` instead when you know a phrase or heading: it returns the chunk starting at the match, where paging a novel takes many calls. To collect all occurrences of a known phrase, request `all_matches: true`. When `match.offsetsTruncated` is true, repeat the same search at `match.nextOffset`. To read the surrounding book text, use the chunk coordinates instead. Continue at `offset + length`, never `offset + limit`. To read on from a `find` hit, drop `find`: keeping it jumps to the next occurrence, or fails with `passage_not_found` when there is none. Trimming to the last paragraph break can return far less than requested (`limit` 300 returned 118 characters), and an arbitrary offset can start mid-word. A very large file (over 40 MiB) fails with `text_too_large`: pick another edition, since repeating cannot help. Stop when `hasMore` is false; an offset at or past `totalChars` fails with `offset_out_of_range`. A novel is many calls (1342 takes about 15 at the cap), so scan or `find` what you need rather than reading the whole book into context. A `find` that matches nothing fails with `passage_not_found`; shorten the phrase, or lower `offset`, since the search only looks forward from it. Accents, dashes, and `_underscores_` around italics must match the text exactly.

**Rank a reading list.** gutenberg_browse_popular has no author-year filter; use gutenberg_search_books with the default `sort` "popular" and `limit: 32` for the longest page. Keep the same limit as you advance. `download_count` covers the last 30 days and counts each edition separately:
- One work spreads across IDs: *Little Women* is 514 and 37106; *Tom Sawyer* is 74 plus parts 7193–7200. Merge editions before ranking works.
- Recent additions (the highest IDs) can outrank long-standing classics while they are new. Treat the order as recent demand, not lasting standing.

**Compare editions and translations.** Find candidates by author surname plus `languages`, or by `translator` when you know who translated (search rows omit translators). gutenberg_get_book gives `translators`, role-tagged `contributors`, a release date for the ebook, and `source_notes`; a note can name another edition ("This title is also available as eBook #42671" on 1342). `source_notes: []` means the edition has none; `null` means notes are unavailable from this source, as on mirror rows not yet re-harvested, not that the edition has none. To check several candidate IDs at once, pass them as `ids` to gutenberg_search_books: one call returns each one's `languages`, `download_count`, and `is_readable`, ordered by `sort` rather than input order, and other filters still apply (`ids` [1342, 17489] with `languages` ["fr"] returns only 17489).
