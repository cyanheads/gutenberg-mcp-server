# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-12-30

Adds paginated RDF files on gutenberg_get_book (schema v10, cache v4) and a language alias on discovery tools, fixes mirror initial-run boundaries and blank sort handling, and updates the runtime and container baseline to Bun 1.5.0 with mcp-ts-core 0.13.29.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-12-25

Mirror search fixes initial runs, phrase word boundaries, and surrounding punctuation; discovery adds editor filtering, row translators/editors, and media_type guidance; gutenberg_get_book adds edition/series and gutenberg_get_text adds all_matches line contexts.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-12-22 · ⚠️ Breaking

Catalog mirror folds quotes, initials, and dashes (breaking for dash-only filters), live paging adapts to larger Gutendex pages, HTML conversion cleans page markers and sup/sub, and gutenberg_get_text adds copyright with a 256 MiB in-memory cache.

## [0.3.6](changelog/0.3.x/0.3.6.md) — 2026-12-15

Find whole words in a book, see when its text was last updated, and read the equations in converted HTML editions. Accent-only filters and reversed year ranges now fail with a named error.

## [0.3.5](changelog/0.3.x/0.3.5.md) — 2026-12-10

Set the catalog page size, find repeated passages in one call, and resume interrupted mirror downloads.

## [0.3.4](changelog/0.3.x/0.3.4.md) — 2026-11-21

Find Gutenberg editions by creator, contributor, contents, media type, or Library of Congress Classification.

## [0.3.3](changelog/0.3.x/0.3.3.md) — 2026-11-11

Reads texts over 8 MiB, including Webster's Unabridged Dictionary, keeps verse line breaks in HTML editions, and answers book lookups from the content mirror's per-book RDF record. The mirror lifecycle runs as gutenberg-mcp-server mirror init, refresh, or verify from an npm install.

## [0.3.2](changelog/0.3.x/0.3.2.md) — 2026-10-31

Accent-insensitive catalog matching and resilient book reading.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-10-30

Jump to a passage inside a book with gutenberg_get_text find, filter searches by translator, and filter by language codes like enm and ang. Fixes HTML-edition text, one-author year bounds, and Markdown encoding of content[].

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-10-29

Publish the gutenberg-guide agent skill over MCP and in every distribution, on mcp-ts-core 0.13.18.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-10-17 · ⚠️ Breaking

Serve catalog discovery from the ready local mirror with complete filters and executable continuation.

## [0.1.11](changelog/0.1.x/0.1.11.md) — 2026-10-16

Preserve literary text fidelity and expose readable editions with source bibliographic notes.

## [0.1.10](changelog/0.1.x/0.1.10.md) — 2026-10-08

Adopts mcp-ts-core 0.13.14: tool error results carry a requestId and no longer expose stack traces or request context in error data, numeric-string arguments are repaired before validation, and the Docker image moves to Bun 1.4.2 with a cross-platform deps stage.

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-09-20 · 🛡️ Security

Adds a local SQLite+FTS5 catalog mirror for gutenberg_get_book/gutenberg_get_text, fixes a double-decoded HTML entity in the HTML-fallback text path, and adopts mcp-ts-core 0.13.6.

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-08-22

Fixes gutenberg_browse_popular enrichment validation, a mirror-URL leak in text_fetch_failed, omitted empty/null fields in formatted output, dropped editors and summaries, unbounded retry ladders, and operator-URL leaks through ctx.log.

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-08-22

Adopts mcp-ts-core 0.12.3 with strict root tool inputs, explicit stateless HTTP serving, and current Bun and TypeScript tooling.

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-07-11

Sources gutenberg_get_text exclusively from the PG-sanctioned mirror gutenberg.pglaf.org instead of the ToS-restricted www.gutenberg.org, drops the us-ascii plain-text fallback, and aligns has_plain_text so it no longer advertises those books as readable.

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-07-11

Fixes gutenberg_search_books/browse_popular/get_book content[] and error-recovery gaps (full subject lists, out-of-range pages, truncation metadata, not_found hints); adopts mcp-ts-core ^0.10.14 with a Socket supply-chain scanner and clears 9 transitive advisories (hono, vite, js-yaml, esbuild) via bun audit.

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-06-20

Maintenance: @cyanheads/mcp-ts-core ^0.10.6 → ^0.10.9 (fresh-scaffold devcheck guards, ctx.content, SQL gate classification), new dependency-specifier + plugin-manifest devcheck steps, @types/node ^26

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-15

Public hosted endpoint at https://gutenberg.caseyjhand.com/mcp

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-12

Adopt @cyanheads/mcp-ts-core ^0.10.6 — truncation enrichment on browse, machine-name identity, packaging hardening

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-01 · 🛡️ Security

Initial public release — search, browse, and read 75,000+ Project Gutenberg books via MCP

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-05-31

Initial scaffold — @cyanheads/mcp-ts-core foundation
