/**
 * @fileoverview The 24-hour, tenant-scoped cache of stripped book texts. Entries live
 * in `ctx.state`; when that storage is process memory, which bounds entries but not
 * bytes, this cache also holds them to a byte budget by evicting the least recently
 * read books.
 * @module services/gutenberg-text/text-cache
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { bestEffortCache } from '@/services/best-effort-cache.js';
import type { CachedText } from './types.js';

const TEXT_TTL_SECONDS = 86_400; // 24 hours

/** An eighth of a 2 GiB container: over 40 books of 3 million characters, with room left for downloads in flight and uncollected garbage. */
const TEXT_CACHE_MAX_BYTES = 256 * 1024 * 1024;

/**
 * A string takes two bytes per character once it holds one outside Latin-1, such as
 * the curly quotes many editions print, so every text counts as two-byte. The JSON
 * escapes storage adds, about 2% on prose, are not counted.
 */
const BYTES_PER_CHARACTER = 2;

/** A text in process memory: its share of the budget, and what deleting it takes. */
interface HeldText {
  bytes: number;
  cacheKey: string;
  expiresAtMs: number;
  tenantId: string;
}

/** The version segment moves whenever the text pipeline changes what it stores. */
const textCacheKey = (id: number) => `gutenberg/text/v7/${id}`;

/** Normalize tenantId to match StorageService.requireTenantId(), or undefined when absent/blank. */
const normalizeTenantId = (ctx: Context): string | undefined => ctx.tenantId?.trim() || undefined;

/** Cache keys repeat across tenants; the budget covers the whole process. */
const heldKey = (tenantId: string, cacheKey: string) => `${tenantId}:${cacheKey}`;

export class TextCache {
  private readonly storage: StorageService;
  /** Persistent backends hold texts outside the process, so the budget skips them. */
  private readonly inProcess: boolean;
  private readonly maxBytes: number;
  /** Every text in process memory, least recently read first. */
  private readonly held = new Map<string, HeldText>();
  /** Ref-counted keys mid-`set()` so a concurrent `evict()` never deletes a fresh write. */
  private readonly inFlightWrites = new Map<string, number>();
  private heldBytes = 0;

  /** `storage` must be the service behind `ctx.state`: eviction reaches other tenants' entries through it. */
  constructor(storage: StorageService, inProcess: boolean, maxBytes = TEXT_CACHE_MAX_BYTES) {
    this.storage = storage;
    this.inProcess = inProcess;
    this.maxBytes = maxBytes;
  }

  /** The cached text, or null. A hit makes the book the most recently read; its lifetime stays the same. */
  async get(id: number, ctx: Context): Promise<CachedText | null> {
    const cacheKey = textCacheKey(id);
    const tenantId = this.inProcess ? normalizeTenantId(ctx) : undefined;
    const key = tenantId ? heldKey(tenantId, cacheKey) : undefined;
    const prior = key ? this.held.get(key) : undefined;
    const cached = await ctx.state.get<CachedText>(cacheKey);
    if (!key) return cached;
    if (cached) {
      const held = this.held.get(key);
      if (held) {
        this.held.delete(key);
        this.held.set(key, held);
      }
    } else if (prior && this.held.get(key) === prior) {
      this.release(key);
    }
    return cached;
  }

  /**
   * Cache a text, best effort, then evict down to the budget. A text larger than the
   * whole budget is not cached, so it never displaces every other book.
   */
  async set(id: number, entry: CachedText, ctx: Context): Promise<void> {
    const cacheKey = textCacheKey(id);
    const bytes = entry.text.length * BYTES_PER_CHARACTER;
    if (this.inProcess && bytes > this.maxBytes) {
      ctx.log.debug('Text exceeds the cache budget and was not cached', { id });
      return;
    }
    const tenantId = this.inProcess ? normalizeTenantId(ctx) : undefined;
    const key = tenantId ? heldKey(tenantId, cacheKey) : undefined;
    if (key) this.beginWrite(key);

    let stored = false;
    try {
      stored = await bestEffortCache(ctx, cacheKey, entry, TEXT_TTL_SECONDS);
      if (stored && tenantId && key) {
        // Concurrent first reads each store the book, and the later one replaces the earlier.
        this.release(key);
        this.held.set(key, {
          bytes,
          cacheKey,
          expiresAtMs: Date.now() + TEXT_TTL_SECONDS * 1000,
          tenantId,
        });
        this.heldBytes += bytes;
      }
    } finally {
      if (key) this.endWrite(key);
    }

    if (key && (stored || (!ctx.signal.aborted && this.heldBytes > this.maxBytes))) {
      await this.evict(ctx, stored ? key : undefined);
    }
  }

  /** Delete every expired text, then the least recently read until the rest fit the budget. */
  private async evict(ctx: Context, protectedKey?: string): Promise<void> {
    const now = Date.now();
    const evicted: { expired: boolean; held: HeldText; key: string }[] = [];
    for (const [key, held] of this.held) {
      if (this.inFlightWrites.has(key)) continue;
      if (now > held.expiresAtMs) {
        this.release(key);
        evicted.push({ expired: true, held, key });
      }
    }
    for (const [key, held] of this.held) {
      if (this.heldBytes <= this.maxBytes) break;
      if (key === protectedKey || this.inFlightWrites.has(key)) continue;
      this.release(key);
      evicted.push({ expired: false, held, key });
    }
    if (evicted.length === 0) return;

    const results = await Promise.allSettled(
      evicted.map(async ({ held }) => {
        await this.storage.delete(
          held.cacheKey,
          requestContextService.createRequestContext({
            parentContext: ctx,
            operation: 'TextCache.evict',
            tenantId: held.tenantId,
          }),
        );
      }),
    );

    const afterDeleteNow = Date.now();
    const restored: [string, HeldText][] = [];
    let cancelledError: unknown;
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') continue;
      const entry = evicted[index];
      if (!entry) continue;
      if (!entry.expired && afterDeleteNow <= entry.held.expiresAtMs && !this.held.has(entry.key)) {
        restored.push([entry.key, entry.held]);
      }
      if (ctx.signal.aborted) {
        cancelledError ??= result.reason;
      } else {
        ctx.log.warning('Cache eviction failed', { cacheKey: entry.held.cacheKey });
      }
    }
    if (restored.length > 0) {
      // Restore failed non-expired deletes at the LRU front so they evict first next pass.
      const existing = [...this.held.entries()];
      this.held.clear();
      for (const [key, held] of restored) {
        this.held.set(key, held);
        this.heldBytes += held.bytes;
      }
      for (const [key, held] of existing) {
        this.held.set(key, held);
      }
    }
    if (ctx.signal.aborted) {
      if (cancelledError !== undefined) throw cancelledError;
      ctx.signal.throwIfAborted();
    }
  }

  /** Track a key with a cache write in progress. */
  private beginWrite(key: string): void {
    this.inFlightWrites.set(key, (this.inFlightWrites.get(key) ?? 0) + 1);
  }

  /** Release one in-flight write count for a key. */
  private endWrite(key: string): void {
    const next = (this.inFlightWrites.get(key) ?? 0) - 1;
    if (next > 0) {
      this.inFlightWrites.set(key, next);
    } else {
      this.inFlightWrites.delete(key);
    }
  }

  /** Stop counting a text. */
  private release(key: string): void {
    this.heldBytes -= this.held.get(key)?.bytes ?? 0;
    this.held.delete(key);
  }
}
