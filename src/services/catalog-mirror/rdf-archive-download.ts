/** @fileoverview Downloads the compressed RDF catalog to a resumable per-mirror spool. */
import { createHash } from 'node:crypto';
import {
  closeSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import type { ReadableStreamReadResult } from 'node:stream/web';
import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

const IDLE_TIMEOUT_MS = 60_000;
const NO_PROGRESS_ATTEMPTS = 3;
const STRONG_ETAG = /^"[\x21\x23-\x7e\x80-\xff]*"$/;
const SIMPLE_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;
const IDENTITY_HEADERS = { 'Accept-Encoding': 'identity' };

/** Headers that identify the representation and the size of a complete transfer. */
export interface ArchiveMetadata {
  etag?: string;
  length?: number;
  stamp?: string;
  url?: string;
}

const spoolStateSchema = z.object({
  resource: z.string().regex(/^[a-f0-9]{64}$/),
  etag: z.string().regex(STRONG_ETAG).optional(),
  stamp: z.iso.datetime().optional(),
  length: z.number().int().positive().optional(),
  complete: z.boolean(),
});

type SpoolState = z.output<typeof spoolStateSchema>;

export interface PreparedArchive {
  identity?: string;
  path: string;
  stamp?: string;
}

/** An optional fence for persisted changes, backed by the mirror runner's sync lease. */
export type CheckArchiveLease = () => Promise<void>;

function resourceKey(url: string): string {
  return createHash('sha256').update(url).digest('hex');
}

class TransferFailure extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TransferFailure';
  }
}

function readHeaders(response: Response): ArchiveMetadata {
  const tag = response.headers.get('etag');
  const modified = response.headers.get('last-modified');
  const parsed = modified === null ? Number.NaN : Date.parse(modified);
  const size = response.headers.get('content-length');
  const length = size !== null && /^\d+$/.test(size) ? Number(size) : Number.NaN;
  return {
    url: response.url,
    ...(tag !== null && STRONG_ETAG.test(tag) && { etag: tag }),
    ...(!Number.isNaN(parsed) && { stamp: new Date(parsed).toISOString() }),
    ...(Number.isSafeInteger(length) && length > 0 && { length }),
  };
}

/** Read freshness and representation headers without opening the archive body. */
export async function readArchiveMetadata(
  url: string,
  signal: AbortSignal,
): Promise<ArchiveMetadata> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'HEAD',
      headers: IDENTITY_HEADERS,
      signal: AbortSignal.any([signal, AbortSignal.timeout(IDLE_TIMEOUT_MS)]),
    });
  } catch (cause) {
    signal.throwIfAborted();
    throw serviceUnavailable(
      'Unable to check the Project Gutenberg catalog archive.',
      {},
      { cause },
    );
  }
  if (!response.ok) {
    throw serviceUnavailable(
      `The Project Gutenberg content mirror answered ${response.status} for the catalog archive.`,
      { status: response.status },
    );
  }
  return readHeaders(response);
}

function readState(statePath: string): SpoolState | undefined {
  let json: string;
  try {
    json = readFileSync(statePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
  return spoolStateSchema.safeParse(value).data;
}

function saveState(statePath: string, state: SpoolState): void {
  const tempPath = `${statePath}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, JSON.stringify(state), { flag: 'wx' });
    renameSync(tempPath, statePath);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

function prepared(path: string, state: SpoolState): PreparedArchive {
  return {
    path,
    ...(state.stamp !== undefined && { stamp: state.stamp }),
    ...(state.etag !== undefined && {
      identity: createHash('sha256')
        .update(JSON.stringify([state.resource, state.etag]))
        .digest('hex'),
    }),
  };
}

/** Remove archive data and its validator record after the final catalog page commits. */
export function discardCatalogArchive(path: string, signal: AbortSignal): void {
  signal.throwIfAborted();
  rmSync(`${path}.json`, { force: true });
  rmSync(path, { force: true });
}

function validatedRange(
  response: Response,
  metadata: ArchiveMetadata,
  start: number,
  prior: SpoolState,
): number | undefined {
  const range = SIMPLE_RANGE.exec(response.headers.get('content-range') ?? '');
  if (!range) return undefined;
  const first = Number(range[1]);
  const last = Number(range[2]);
  const total = Number(range[3]);
  if (
    first !== start ||
    !Number.isSafeInteger(total) ||
    last !== total - 1 ||
    last < start ||
    resourceKey(response.url) !== prior.resource ||
    metadata.etag !== prior.etag ||
    (prior.length !== undefined && total !== prior.length) ||
    (response.headers.has('content-length') && metadata.length !== total - start)
  )
    return undefined;
  return total;
}

/** Resume authenticated compressed bytes or restart, then return the completed file. */
export async function prepareCatalogArchive(
  url: string,
  path: string,
  head: ArchiveMetadata,
  signal: AbortSignal,
  checkLease?: CheckArchiveLease,
): Promise<PreparedArchive> {
  signal.throwIfAborted();
  const statePath = `${path}.json`;
  let state = readState(statePath);
  let size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  const resource = resourceKey(head.url || url);
  if (
    state?.complete &&
    state.resource === resource &&
    state.etag !== undefined &&
    state.etag === head.etag &&
    size > 0 &&
    size === state.length &&
    (head.length === undefined || head.length === size)
  ) {
    return prepared(path, state);
  }
  // Without a matching validator, bytes from a previous invocation are never appended.
  if (
    state === undefined ||
    state.complete ||
    state.resource !== resource ||
    (head.etag !== undefined && state.etag !== head.etag) ||
    state.etag === undefined ||
    (state.length !== undefined && size >= state.length)
  ) {
    state = undefined;
    size = 0;
  }

  let noProgress = 0;
  let furthestResumableByte = size;
  while (true) {
    signal.throwIfAborted();
    const attempt = new AbortController();
    const transferSignal = AbortSignal.any([signal, attempt.signal]);
    let idle: ReturnType<typeof setTimeout> | undefined;
    const renewIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(
        () => attempt.abort(new TransferFailure('Catalog archive transfer stalled.')),
        IDLE_TIMEOUT_MS,
      );
    };
    renewIdle();
    const start = state?.etag !== undefined ? size : 0;
    try {
      const headers = new Headers(IDENTITY_HEADERS);
      if (start > 0 && state?.etag !== undefined) {
        headers.set('Range', `bytes=${start}-`);
        headers.set('If-Range', state.etag);
      }
      let response: Response;
      try {
        response = await fetch(url, { headers, signal: transferSignal });
      } catch (cause) {
        throw new TransferFailure('Unable to open the catalog archive transfer.', { cause });
      }
      transferSignal.throwIfAborted();
      const encoding = response.headers.get('content-encoding');
      if (encoding !== null && encoding.toLowerCase() !== 'identity') {
        throw new TransferFailure('The catalog archive returned an unexpected content encoding.');
      }
      if (response.body === null)
        throw new TransferFailure('The catalog archive returned no body.');

      const metadata = readHeaders(response);
      await checkLease?.();
      transferSignal.throwIfAborted();
      let flags: 'w' | 'a';
      if (response.status === 200 && !response.headers.has('content-range')) {
        if (response.headers.has('content-length') && metadata.length === undefined) {
          throw new TransferFailure('The catalog archive returned an invalid content length.');
        }
        flags = 'w';
        size = 0;
        state = {
          resource: resourceKey(metadata.url || url),
          etag: metadata.etag,
          stamp: metadata.stamp,
          length: metadata.length,
          complete: false,
        };
        // Invalidate the old metadata before truncating the file for a new representation.
        rmSync(statePath, { force: true });
      } else if (start > 0 && state !== undefined && response.status === 206) {
        const total = validatedRange(response, metadata, start, state);
        if (total === undefined)
          throw new TransferFailure('The catalog archive returned an invalid byte range.');
        flags = 'a';
        state = { ...state, length: total, stamp: metadata.stamp ?? state.stamp };
      } else {
        if (response.status === 416 && start > 0) state = undefined;
        if (
          response.status === 408 ||
          response.status === 429 ||
          response.status === 416 ||
          response.status >= 500
        ) {
          throw new TransferFailure(`The catalog archive answered HTTP ${response.status}.`);
        }
        throw serviceUnavailable(
          `The Project Gutenberg content mirror answered ${response.status} for the catalog archive.`,
          { status: response.status },
        );
      }

      const file = openSync(path, flags);
      try {
        saveState(statePath, state);
        const reader = response.body.getReader();
        while (true) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (cause) {
            throw new TransferFailure('The catalog archive transfer ended early.', { cause });
          }
          await checkLease?.();
          transferSignal.throwIfAborted();
          if (chunk.done) break;
          if (chunk.value.byteLength === 0) continue;
          if (state.length !== undefined && size + chunk.value.byteLength > state.length) {
            throw new TransferFailure('The catalog archive exceeded its declared length.');
          }
          let offset = 0;
          while (offset < chunk.value.byteLength) {
            offset += writeSync(file, chunk.value, offset, chunk.value.byteLength - offset);
          }
          size += offset;
          renewIdle();
        }
        if (size === 0 || (state.length !== undefined && size !== state.length)) {
          throw new TransferFailure('The catalog archive did not reach its declared length.');
        }
        state = { ...state, length: size, complete: true };
        saveState(statePath, state);
        return prepared(path, state);
      } finally {
        closeSync(file);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof TransferFailure)) throw error;
      // A restart must advance beyond the previous resumable prefix to renew the retry budget.
      if (state?.etag !== undefined && size > furthestResumableByte) {
        furthestResumableByte = size;
        noProgress = 0;
      } else {
        noProgress += 1;
      }
      if (noProgress >= NO_PROGRESS_ATTEMPTS) {
        throw serviceUnavailable(
          'The catalog archive transfer made no progress in three attempts.',
          {},
          { cause: error },
        );
      }
    } finally {
      clearTimeout(idle);
      attempt.abort();
    }
  }
}
