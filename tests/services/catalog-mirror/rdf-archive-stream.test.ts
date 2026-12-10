/**
 * @fileoverview Tests for the bulk-archive reader: URL derivation, the `Last-Modified`
 * probe that decides whether a refresh has work to do, and the download → bzip2 → tar
 * pipeline that feeds the ingester.
 * @module tests/services/catalog-mirror/rdf-archive-stream.test
 */

import { createReadStream } from 'node:fs';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it } from 'vitest';
import { readArchiveMetadata } from '@/services/catalog-mirror/rdf-archive-download.js';
import {
  type ArchiveEntry,
  catalogArchiveUrl,
  streamCatalogArchive,
} from '@/services/catalog-mirror/rdf-archive-stream.js';
import { type ArchiveServer, startArchiveServer } from './archive-server.js';

const STAMP = new Date('2026-08-21T14:40:50Z');
/** Books in the fixture archive, by ID. */
const FIXTURE_IDS = [84, 1000, 1073, 1399, 10001, 10056, 10137, 45304];

let mirror: ArchiveServer | undefined;

afterEach(async () => {
  await mirror?.close();
  mirror = undefined;
});

async function collect(skip?: number, signal = AbortSignal.timeout(5000)): Promise<ArchiveEntry[]> {
  const entries: ArchiveEntry[] = [];
  const source = createReadStream(
    new URL('../../fixtures/catalog-mirror/catalog-sample.tar.bz2', import.meta.url),
  );
  for await (const entry of streamCatalogArchive(source, signal, skip)) entries.push(entry);
  return entries;
}

describe('catalogArchiveUrl', () => {
  it('hangs the feeds path off the configured content mirror', () => {
    expect(catalogArchiveUrl('https://gutenberg.pglaf.org')).toBe(
      'https://gutenberg.pglaf.org/cache/epub/feeds/rdf-files.tar.bz2',
    );
  });

  it('does not double the separator when the base URL ends in a slash', () => {
    expect(catalogArchiveUrl('https://mirror.test/')).toBe(
      'https://mirror.test/cache/epub/feeds/rdf-files.tar.bz2',
    );
  });
});

describe('readArchiveMetadata', () => {
  it('reads Last-Modified as an ISO 8601 timestamp', async () => {
    mirror = await startArchiveServer('catalog-sample.tar.bz2', STAMP);
    await expect(
      readArchiveMetadata(catalogArchiveUrl(mirror.baseUrl), AbortSignal.timeout(10_000)),
    ).resolves.toMatchObject({ stamp: STAMP.toISOString() });
  });

  it('reports an unreachable mirror as a service failure, not a missing timestamp', async () => {
    mirror = await startArchiveServer('catalog-sample.tar.bz2', STAMP);
    mirror.failWith(503);
    await expect(
      readArchiveMetadata(catalogArchiveUrl(mirror.baseUrl), AbortSignal.timeout(10_000)),
    ).rejects.toBeInstanceOf(McpError);
  });
});

describe('streamCatalogArchive', () => {
  it('yields every per-book document in the archive', async () => {
    const entries = await collect();
    expect(entries.map((entry) => entry.id).sort((a, b) => a - b)).toEqual(FIXTURE_IDS);
    expect(entries.map((entry) => entry.index)).toEqual(FIXTURE_IDS.map((_, i) => i));
    for (const entry of entries) expect(entry.xml).toContain('<pgterms:ebook');
  });

  it('skips directory entries without spending a position on them', async () => {
    /** The archive carries a directory entry per book; only files take an index. */
    const entries = await collect();
    expect(entries).toHaveLength(FIXTURE_IDS.length);
  });

  it('resumes at a position, leaving the earlier entries unread', async () => {
    const all = await collect();
    const tail = await collect(3);
    expect(tail).toHaveLength(all.length - 3);
    expect(tail[0]?.index).toBe(3);
    expect(tail.map((entry) => entry.id)).toEqual(all.slice(3).map((entry) => entry.id));
  });

  it('yields nothing when the resume position is past the end', async () => {
    await expect(collect(500)).resolves.toEqual([]);
  });

  it('rejects when the caller has already aborted', async () => {
    await expect(collect(0, AbortSignal.abort())).rejects.toThrow();
  });

  it('surfaces cancellation between archive entries', async () => {
    const controller = new AbortController();
    const source = createReadStream(
      new URL('../../fixtures/catalog-mirror/catalog-sample.tar.bz2', import.meta.url),
    );
    const entries = streamCatalogArchive(source, controller.signal);
    expect((await entries.next()).done).toBe(false);
    controller.abort();
    await expect(entries.next()).rejects.toThrow();
  });
});
