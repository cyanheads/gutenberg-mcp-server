/** @fileoverview Loopback tests for the RDF archive's compressed transfer and resume. */
import { createHash } from 'node:crypto';
import { statSync, watch } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { prepareCatalogArchive } from '@/services/catalog-mirror/rdf-archive-download.js';

const fixture = await readFile(
  new URL('../../fixtures/catalog-mirror/catalog-sample.tar.bz2', import.meta.url),
);
const stamp = 'Sun, 15 Nov 2026 15:40:13 GMT';
const head = { etag: '"archive"', stamp: new Date(stamp).toISOString(), length: fixture.length };
const offset = 1024;

async function savePartial(path: string, url: string): Promise<void> {
  await writeFile(path, fixture.subarray(0, offset));
  const resource = createHash('sha256').update(url).digest('hex');
  await writeFile(`${path}.json`, JSON.stringify({ ...head, resource, complete: false }));
}

async function withArchive(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (url: string, path: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const path = await mkdtemp(join(tmpdir(), 'gutenberg-archive-test-'));
  try {
    await run(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/archive`,
      join(path, 'archive.part'),
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(path, { recursive: true, force: true });
  }
}

it('resumes after a body cut and reuses a complete spool against matching HEAD metadata', async () => {
  const requested: { range?: string; validator?: string }[] = [];
  let spoolPath: string;
  await withArchive(
    (request, response) => {
      const range = request.headers.range;
      const validator = request.headers['if-range'];
      requested.push({
        ...(range !== undefined && { range }),
        ...(typeof validator === 'string' && { validator }),
      });
      response.setHeader('ETag', '"archive"');
      response.setHeader('Last-Modified', stamp);
      if (range === undefined) {
        response.setHeader('Content-Length', fixture.length);
        // Disconnect only once the client has written the prefix, including on runtimes that buffer fetch reads.
        const watcher = watch(dirname(spoolPath), () => {
          if (statSync(spoolPath, { throwIfNoEntry: false })?.size !== offset) return;
          response.socket?.end();
        });
        response.on('close', () => watcher.close());
        response.write(fixture.subarray(0, offset));
        return;
      }
      response
        .writeHead(206, {
          'Content-Length': fixture.length - offset,
          'Content-Range': `bytes ${offset}-${fixture.length - 1}/${fixture.length}`,
        })
        .end(fixture.subarray(offset));
    },
    async (url, path) => {
      spoolPath = path;
      const signal = AbortSignal.timeout(5000);
      const first = await prepareCatalogArchive(url, path, head, signal);
      expect(await readFile(first.path)).toEqual(fixture);
      expect(first.stamp).toBe(head.stamp);
      expect(first.identity).toBeDefined();
      expect(await prepareCatalogArchive(url, path, head, signal)).toEqual(first);
    },
  );
  expect(requested).toEqual([{}, { range: 'bytes=1024-', validator: '"archive"' }]);
});

it('replaces the prefix on a full response and uses GET metadata for the replacement', async () => {
  const replacement = await readFile(
    new URL('../../fixtures/catalog-mirror/catalog-sample-updated.tar.bz2', import.meta.url),
  );
  await withArchive(
    (request, response) => {
      expect(request.headers.range).toBe(`bytes=${offset}-`);
      expect(request.headers['if-range']).toBe(head.etag);
      response.writeHead(200, {
        ETag: '"replacement"',
        'Last-Modified': 'Mon, 16 Nov 2026 15:40:13 GMT',
      });
      // Leave Content-Length absent to exercise completion at clean framed EOF.
      response.write(replacement.subarray(0, offset));
      response.end(replacement.subarray(offset));
    },
    async (url, path) => {
      await savePartial(path, url);
      const archive = await prepareCatalogArchive(url, path, head, AbortSignal.timeout(5000));
      expect(await readFile(path)).toEqual(replacement);
      expect(archive.stamp).toBe('2026-11-16T15:40:13.000Z');
      expect(archive.identity).toBeDefined();
    },
  );
});

it('bounds retries when a rejected resume repeatedly downloads the same prefix', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gutenberg-archive-retry-'));
  const path = join(directory, 'archive.part');
  const prefix = () =>
    new Response(fixture.subarray(0, offset), {
      headers: { ETag: head.etag, 'Content-Length': String(fixture.length) },
    });
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response('', { status: 500 }))
    .mockResolvedValueOnce(prefix())
    .mockResolvedValueOnce(new Response('', { status: 416 }))
    .mockResolvedValueOnce(prefix())
    .mockResolvedValueOnce(new Response('', { status: 416 }));
  try {
    await expect(
      prepareCatalogArchive(
        'https://mirror.test/archive',
        path,
        head,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/no progress/);
    expect(fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('range'))).toEqual(
      [null, 'bytes=1024-', null, 'bytes=1024-'],
    );
    expect(await readFile(path)).toEqual(fixture.subarray(0, offset));
  } finally {
    fetchMock.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  [`bytes ${offset + 1}-${fixture.length - 1}/${fixture.length}`, '"archive"'],
  [`bytes ${offset}-${fixture.length - 1}/${fixture.length + 1}`, '"archive"'],
  [`bytes ${offset}-${fixture.length - 1}/${fixture.length}`, '"other"'],
])('does not append inconsistent 206 data (%s, %s)', async (range, etag) => {
  let attempts = 0;
  await withArchive(
    (_request, response) => {
      attempts += 1;
      response.writeHead(206, { ETag: etag, 'Content-Range': range }).end(fixture.subarray(offset));
    },
    async (url, path) => {
      await savePartial(path, url);
      await expect(
        prepareCatalogArchive(url, path, head, AbortSignal.timeout(5000)),
      ).rejects.toThrow(/no progress/);
      expect(await readFile(path)).toEqual(fixture.subarray(0, offset));
    },
  );
  expect(attempts).toBe(3);
});

it.each([undefined, 'W/"archive"'])(
  'runs without trusting a missing or weak validator (%s)',
  async (etag) => {
    const requests: (string | undefined)[] = [];
    await withArchive(
      (request, response) => {
        requests.push(request.headers.range);
        if (etag !== undefined) response.setHeader('ETag', etag);
        response.end(fixture);
      },
      async (url, path) => {
        await savePartial(path, url);
        const signal = AbortSignal.timeout(5000);
        await writeFile(`${path}.json`, '{}');
        expect((await prepareCatalogArchive(url, path, {}, signal)).identity).toBeUndefined();
        await prepareCatalogArchive(url, path, {}, signal);
        expect(await readFile(path)).toEqual(fixture);
      },
    );
    expect(requests).toEqual([undefined, undefined]);
  },
);

it.each(['headers', 'body'])('resumes after the idle timeout awaiting %s', async (phase) => {
  const stalled = Promise.withResolvers<void>();
  let attempts = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await withArchive(
      (request, response) => {
        attempts += 1;
        expect(request.headers.range).toBe(`bytes=${offset}-`);
        const headers = {
          ETag: head.etag,
          'Content-Range': `bytes ${offset}-${fixture.length - 1}/${fixture.length}`,
        };
        if (attempts === 1) {
          if (phase === 'body') response.writeHead(206, headers).flushHeaders();
          stalled.resolve();
          return;
        }
        response.writeHead(206, headers).end(fixture.subarray(offset));
      },
      async (url, path) => {
        await savePartial(path, url);
        const download = prepareCatalogArchive(url, path, head, AbortSignal.timeout(5000));
        await stalled.promise;
        await vi.advanceTimersByTimeAsync(60_000);
        await download;
        expect(await readFile(path)).toEqual(fixture);
      },
    );
    expect(attempts).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it('propagates caller cancellation during the body and does not retry', async () => {
  const started = Promise.withResolvers<void>();
  const controller = new AbortController();
  const reason = new Error('caller stopped');
  let attempts = 0;
  await withArchive(
    (_request, response) => {
      attempts += 1;
      response.writeHead(200, { 'Content-Length': fixture.length }).flushHeaders();
      started.resolve();
    },
    async (url, path) => {
      const failure = expect(
        prepareCatalogArchive(url, path, head, controller.signal),
      ).rejects.toBe(reason);
      await started.promise;
      controller.abort(reason);
      await failure;
    },
  );
  expect(attempts).toBe(1);
});
