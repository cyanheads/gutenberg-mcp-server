/**
 * @fileoverview Tests for the text cache's byte budget, driven through
 * GutenbergTextService over real in-memory storage: which books stay cached, which
 * are fetched again, and that every read still returns the whole text.
 * @module tests/services/gutenberg-text/text-cache.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockHarness,
  type MockContextLogger,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GutenbergTextService } from '@/services/gutenberg-text/gutenberg-text-service.js';
import { TextCache } from '@/services/gutenberg-text/text-cache.js';
import type { CachedText } from '@/services/gutenberg-text/types.js';
import type { Book } from '@/services/gutendex/types.js';

const MIB = 1024 * 1024;
/** Counts as 64 MiB at two bytes per character, so four of these fill the 256 MiB budget. */
const QUARTER_CHARS = 32 * MIB;
/** Counts as 258 MiB, more than the whole budget. */
const OVERSIZED_CHARS = 129 * MIB;
const HOUR_MS = 3_600_000;

/** The only fields a text read takes from a catalog record. */
const book = {
  title: 'T',
  formats: { 'text/plain; charset=utf-8': 'https://www.gutenberg.org/ebooks/1.txt.utf-8' },
} as unknown as Book;

/** A markerless file, which the pipeline serves as it stands: the ID, then filler. */
const textOf = (id: number, chars: number) => `${id}`.padEnd(chars, 'x');

describe('GutenbergTextService — text cache byte budget', () => {
  let http: FetchMockHarness;
  let storage: ReturnType<typeof createInMemoryStorage>;
  let service: GutenbergTextService;
  /** File length per book ID. */
  let sizes: Map<number, number>;
  /** Book IDs in download order. */
  let downloads: number[];

  const start = (providerType: AppConfig['storage']['providerType'] = 'in-memory') => {
    service = new GutenbergTextService({ storage: { providerType } } as AppConfig, storage, {
      gutendexBaseUrl: 'https://catalog.test/books/',
      gutenbergTextBaseUrl: 'https://mirror.test',
      mirrorPath: ':memory:',
    });
  };

  /** A request whose `ctx.state` is the storage the service holds, as in a running server. */
  const request = (tenantId = 'default'): Context => {
    const ctx = createMockContext({ tenantId });
    vi.spyOn(ctx.state, 'get').mockImplementation((key: string) => storage.get(key, ctx));
    vi.spyOn(ctx.state, 'set').mockImplementation((key, value, options) =>
      storage.set(key, value, ctx, options),
    );
    return ctx;
  };

  const read = (id: number, ctx = request()): Promise<CachedText> =>
    service.fetchAndCacheText(book, id, ctx);

  /** Book IDs a tenant has in storage, in ID order. */
  const stored = async (tenantId = 'default') =>
    (await storage.list('gutenberg/text/', request(tenantId))).keys
      .map((key) => Number(key.split('/').at(-1)))
      .sort((a, b) => a - b);

  beforeEach(() => {
    sizes = new Map();
    downloads = [];
    storage = createInMemoryStorage();
    start();
    http = createFetchMock();
    http.route({
      match: /^https:\/\/mirror\.test\//,
      respond: ({ url }) => {
        const id = Number(/pg(\d+)\.txt$/.exec(url)?.[1]);
        downloads.push(id);
        return new Response(textOf(id, sizes.get(id) ?? QUARTER_CHARS));
      },
    });
    http.install();
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it('stays within the budget across many distinct books', async () => {
    for (let id = 1; id <= 8; id++) {
      await read(id);
      expect((await stored()).length).toBeLessThanOrEqual(4);
    }
    expect(await stored()).toEqual([5, 6, 7, 8]);
  });

  it('evicts the least recently read book, and fetches it again when asked', async () => {
    for (const id of [1, 2, 3, 4]) await read(id);
    await read(1);
    await read(5);
    expect(await stored()).toEqual([1, 3, 4, 5]);
    expect(downloads).toEqual([1, 2, 3, 4, 5]);

    const again = await read(2);
    expect(again.text === textOf(2, QUARTER_CHARS)).toBe(true);
    expect(downloads).toEqual([1, 2, 3, 4, 5, 2]);
    expect(await stored()).toEqual([1, 2, 4, 5]);
  });

  it('pages through one book on a single download', async () => {
    sizes.set(1, 100);
    let text = '';
    for (let offset = 0; offset < 100; offset += 30) {
      text += service.chunkText(await read(1), offset, 30).text;
    }
    expect(text).toBe(textOf(1, 100));
    expect(downloads).toEqual([1]);
  });

  it('deletes expired books first, whatever was read last', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const deleted = vi.spyOn(storage, 'delete');
    await read(1);
    await read(2);
    vi.advanceTimersByTime(12 * HOUR_MS);
    await read(3);
    await read(1);
    vi.advanceTimersByTime(12 * HOUR_MS + 1);
    // Reading book 1 did not extend it: books 1 and 2 are both past 24 hours.
    await read(4);
    expect(deleted.mock.calls.map(([key]) => key).sort()).toEqual([
      'gutenberg/text/v7/1',
      'gutenberg/text/v7/2',
    ]);

    await read(5);
    await read(6);
    expect(await stored()).toEqual([3, 4, 5, 6]);
  });

  it('serves a book larger than the budget without caching it or evicting others', async () => {
    sizes.set(1, 100);
    sizes.set(2, OVERSIZED_CHARS);
    await read(1);
    for (let reads = 0; reads < 2; reads++) {
      const { text } = await read(2);
      expect(text === textOf(2, OVERSIZED_CHARS)).toBe(true);
    }
    expect(downloads).toEqual([1, 2, 2]);
    expect(await stored()).toEqual([1]);
  });

  it('counts a book once when concurrent first reads both store it', async () => {
    await Promise.all([read(1), read(1)]);
    for (const id of [2, 3, 4]) await read(id);
    expect(await stored()).toEqual([1, 2, 3, 4]);
  });

  it('does not count a book whose cache write was rejected', async () => {
    for (const id of [1, 2, 3, 4]) await read(id);
    const ctx = request();
    vi.spyOn(ctx.state, 'set').mockRejectedValue(new Error('write rejected'));
    await read(5, ctx);
    expect(await stored()).toEqual([1, 2, 3, 4]);
  });

  it('shares one budget between tenants without sharing their entries', async () => {
    for (const id of [1, 2, 3, 4]) await read(id, request('a'));
    await read(1, request('b'));
    expect(await stored('a')).toEqual([2, 3, 4]);
    expect(await stored('b')).toEqual([1]);
    expect(downloads).toEqual([1, 2, 3, 4, 1]);
  });

  it('leaves a persistent backend, which holds texts outside the process, unbounded', async () => {
    start('filesystem');
    for (const id of [1, 2, 3, 4, 5]) await read(id);
    expect(await stored()).toEqual([1, 2, 3, 4, 5]);
  });

  it('keeps eviction best-effort when storage.delete rejects, restores failed non-expired entries in LRU order, and logs only safe cacheKey', async () => {
    const tenant = 'tenant-secret-42';
    for (const id of [1, 2, 3, 4]) await read(id, request(tenant));

    const realDelete = storage.delete.bind(storage);
    let failBook1Once = true;
    vi.spyOn(storage, 'delete').mockImplementation(async (key, ctx) => {
      if (failBook1Once && key === 'gutenberg/text/v7/1') {
        failBook1Once = false;
        throw new Error('transient delete error for tenant-secret-42');
      }
      return realDelete(key, ctx);
    });

    const ctx5 = request(tenant);
    const result5 = await read(5, ctx5);
    expect(result5.text === textOf(5, QUARTER_CHARS)).toBe(true);
    // Book 1 stayed resident because its delete rejected.
    expect(await stored(tenant)).toEqual([1, 2, 3, 4, 5]);

    const warnings = (ctx5.log as MockContextLogger).calls.filter((c) => c.level === 'warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.data).toEqual({ cacheKey: 'gutenberg/text/v7/1' });
    expect(JSON.stringify(warnings)).not.toContain(tenant);

    // Restored at the LRU front: the next write evicts book 1 first, then book 2, returning to 4 books.
    await read(6, request(tenant));
    expect(await stored(tenant)).toEqual([3, 4, 5, 6]);
  });

  it('settles sibling eviction deletes even when an earlier delete rejects', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await read(1);
    await read(2);
    vi.advanceTimersByTime(24 * HOUR_MS + 1);

    const realDelete = storage.delete.bind(storage);
    vi.spyOn(storage, 'delete').mockImplementation(async (key, ctx) => {
      if (key === 'gutenberg/text/v7/1') {
        throw new Error('delete 1 failed');
      }
      await Promise.resolve();
      return realDelete(key, ctx);
    });

    const result3 = await read(3);
    expect(result3.text === textOf(3, QUARTER_CHARS)).toBe(true);
    // Book 2's delete still settled despite book 1's rejection.
    expect(await stored()).toEqual([3]);
  });

  it('rethrows caller cancellation during eviction without logging a warning or leaking held bytes', async () => {
    for (const id of [1, 2, 3, 4]) await read(id);

    const controller = new AbortController();
    const abortReason = new DOMException('Caller aborted', 'AbortError');
    const realDelete = storage.delete.bind(storage);
    let abortOnce = true;
    vi.spyOn(storage, 'delete').mockImplementation(async (key, ctx) => {
      if (abortOnce && key === 'gutenberg/text/v7/1') {
        abortOnce = false;
        controller.abort(abortReason);
        throw abortReason;
      }
      return realDelete(key, ctx);
    });

    const ctx5 = createMockContext({ tenantId: 'default', signal: controller.signal });
    vi.spyOn(ctx5.state, 'get').mockImplementation((key: string) => storage.get(key, ctx5));
    vi.spyOn(ctx5.state, 'set').mockImplementation((key, value, options) =>
      storage.set(key, value, ctx5, options),
    );

    await expect(read(5, ctx5)).rejects.toBe(abortReason);
    const warnings = (ctx5.log as MockContextLogger).calls.filter((c) => c.level === 'warning');
    expect(warnings).toHaveLength(0);
    // Book 1 was restored to held tracking, so a subsequent read brings the cache back to 4 books.
    await read(6);
    expect(await stored()).toEqual([3, 4, 5, 6]);
  });

  it('releases stale held bytes immediately on a get() miss (external delete or expiry)', async () => {
    for (const id of [1, 2, 3, 4]) await read(id);
    // Externally remove MRU book 4 before TTL.
    await storage.delete('gutenberg/text/v7/4', request());

    // Book 4 now misses on get() and its refetch is oversized so it cannot be re-cached.
    sizes.set(4, OVERSIZED_CHARS);
    await read(4);

    // Book 4's stale 64 MiB was released on the miss, so book 5 fits alongside books 1, 2, 3 without evicting live book 1.
    await read(5);
    expect(await stored()).toEqual([1, 2, 3, 5]);
  });

  it('normalizes whitespace-padded tenantId to match real StorageService and skips tracking when tenantId is missing', async () => {
    expect(storage).toBeInstanceOf(StorageService);

    // Store book 1 under 'tenant-a', then overwrite/read under ' tenant-a ' (same StorageService slot).
    await read(1, request('tenant-a'));
    expect(await read(1, request(' tenant-a '))).toMatchObject({ title: 'T' });
    expect(downloads).toEqual([1]);

    // Fill the remaining 3 slots; touch book 1 via padded tenantId so book 2 becomes LRU.
    await read(2, request('tenant-a'));
    await read(3, request('tenant-a'));
    await read(4, request('tenant-a'));
    await read(1, request(' tenant-a '));
    await read(5, request('tenant-a'));
    expect(await stored('tenant-a')).toEqual([1, 3, 4, 5]);

    // Concurrent first reads with padded vs trimmed tenantId count the book once, never evicting its own slot.
    const freshStorage = createInMemoryStorage();
    expect(freshStorage).toBeInstanceOf(StorageService);
    const cache = new TextCache(freshStorage, true, 40);
    const makeCtx = (tenantId: string | undefined, isolated = false): Context => {
      const ctx = createMockContext({ tenantId: tenantId ?? 'placeholder' });
      (ctx as { tenantId: string | undefined }).tenantId = tenantId;
      if (!isolated) {
        vi.spyOn(ctx.state, 'get').mockImplementation((key: string) => freshStorage.get(key, ctx));
        vi.spyOn(ctx.state, 'set').mockImplementation((key, value, options) =>
          freshStorage.set(key, value, ctx, options),
        );
      }
      return ctx;
    };
    const entry = (label: string): CachedText => ({
      text: label.padEnd(5, 'x'), // 10 bytes each -> 4 entries fill 40-byte budget
      sourceFormat: 'text/plain; charset=utf-8',
      title: label,
      textUpdated: null,
    });

    await cache.set(1, entry('1'), makeCtx('acme'));
    await cache.set(1, entry('1'), makeCtx(' acme '));
    await cache.set(2, entry('2'), makeCtx('acme'));
    await cache.set(3, entry('3'), makeCtx('acme'));
    await cache.set(4, entry('4'), makeCtx('acme'));
    const acmeKeys = (await freshStorage.list('gutenberg/text/', makeCtx('acme'))).keys.sort();
    expect(acmeKeys).toEqual([
      'gutenberg/text/v7/1',
      'gutenberg/text/v7/2',
      'gutenberg/text/v7/3',
      'gutenberg/text/v7/4',
    ]);

    // A caller with missing/blank tenantId must never enter held tracking or hijack another tenant's eviction.
    const cacheNoTenant = new TextCache(freshStorage, true, 20);
    await cacheNoTenant.set(10, entry('u'), makeCtx(undefined, true));
    await cacheNoTenant.set(11, entry('v'), makeCtx('   ', true));
    await cacheNoTenant.set(10, entry('b1'), makeCtx('tenant-b'));
    await cacheNoTenant.set(11, entry('b2'), makeCtx('tenant-b'));
    const bKeys = (await freshStorage.list('gutenberg/text/', makeCtx('tenant-b'))).keys.sort();
    expect(bKeys).toEqual(['gutenberg/text/v7/10', 'gutenberg/text/v7/11']);
  });

  it('prevents a concurrent evict() from deleting a key mid-set() and leaving a phantom tracked entry', async () => {
    const freshStorage = createInMemoryStorage();
    const cache = new TextCache(freshStorage, true, 40); // 4 entries of 5 chars (10 bytes each)
    const makeCtx = (tenantId = 'default'): Context => {
      const ctx = createMockContext({ tenantId });
      vi.spyOn(ctx.state, 'get').mockImplementation((key: string) => freshStorage.get(key, ctx));
      vi.spyOn(ctx.state, 'set').mockImplementation((key, value, options) =>
        freshStorage.set(key, value, ctx, options),
      );
      return ctx;
    };
    const entry = (text: string): CachedText => ({
      text,
      sourceFormat: 'text/plain; charset=utf-8',
      title: text,
      textUpdated: null,
    });

    for (const id of [1, 2, 3, 4]) {
      await cache.set(id, entry(`old-${id}`), makeCtx());
    }

    // Request A overwrites LRU book 1: storage write completes immediately, then set() suspends before updating `held`.
    const { promise: setAGate, resolve: releaseSetA } = Promise.withResolvers<void>();
    const ctxA = makeCtx();
    vi.spyOn(ctxA.state, 'set').mockImplementation(async (key, value, options) => {
      await freshStorage.set(key, value, ctxA, options);
      await setAGate;
    });

    const pendingA = cache.set(1, entry('new-1'), ctxA);
    // Yield so ctxA.state.set has written 'new-1' into freshStorage and paused on setAGate.
    await Promise.resolve();
    await Promise.resolve();

    // Request B stores book 5 and runs evict() while Request A is mid-set on book 1.
    await cache.set(5, entry('new-5'), makeCtx());
    releaseSetA();
    await pendingA;

    // Request A's fresh write must still be in storage (not deleted by Request B's evict),
    // and total live entries must remain within the 40-byte (4-book) budget.
    const storedBook1 = await freshStorage.get<CachedText>('gutenberg/text/v7/1', makeCtx());
    expect(storedBook1?.text).toBe('new-1');
    const keys = (await freshStorage.list('gutenberg/text/', makeCtx())).keys.sort();
    expect(keys).toEqual([
      'gutenberg/text/v7/1',
      'gutenberg/text/v7/3',
      'gutenberg/text/v7/4',
      'gutenberg/text/v7/5',
    ]);
  });

  it('maintains exact byte budget across 25-book multi-tenant churn with concurrent reads and writes', async () => {
    const freshStorage = createInMemoryStorage();
    const maxBytes = 100; // 50 chars total
    const cache = new TextCache(freshStorage, true, maxBytes);
    const tenants = ['t1', ' t1 ', 't2', 't3'];
    const canonicalTenants = ['t1', 't2', 't3'];
    const makeCtx = (tenantId: string): Context => {
      const ctx = createMockContext({ tenantId });
      vi.spyOn(ctx.state, 'get').mockImplementation((key: string) => freshStorage.get(key, ctx));
      vi.spyOn(ctx.state, 'set').mockImplementation((key, value, options) =>
        freshStorage.set(key, value, ctx, options),
      );
      return ctx;
    };

    for (let wave = 0; wave < 5; wave++) {
      await Promise.all(
        Array.from({ length: 5 }, (_, offset) => {
          const id = wave * 5 + offset + 1;
          const tenant = tenants[id % tenants.length]!;
          const chars = 10 + (id % 3) * 5; // 20, 30, or 40 bytes per book
          return cache.set(
            id,
            {
              text: `${id}:`.padEnd(chars, 'a'),
              sourceFormat: 'text/plain; charset=utf-8',
              title: `Book ${id}`,
              textUpdated: null,
            },
            makeCtx(tenant),
          );
        }),
      );
      // Mix in a hit and a miss each wave.
      await cache.get(wave * 5 + 1, makeCtx('t1'));
      await cache.get(999, makeCtx('t2'));

      let totalBytes = 0;
      for (const tenant of canonicalTenants) {
        const ctx = makeCtx(tenant);
        const { keys } = await freshStorage.list('gutenberg/text/', ctx);
        for (const key of keys) {
          const item = await freshStorage.get<CachedText>(key, ctx);
          expect(item).not.toBeNull();
          totalBytes += item!.text.length * 2;
        }
      }
      expect(totalBytes).toBeLessThanOrEqual(maxBytes);
    }
  });
});
