/**
 * @fileoverview Local stand-in for a Project Gutenberg content mirror, serving a real
 * (small) `rdf-files.tar.bz2` off the loopback interface. The ingester is exercised end
 * to end — HTTP, bzip2, tar, XML, SQLite — rather than against a stubbed stream, so the
 * decompression and untar wiring is covered by the same tests as the parsing.
 * @module tests/services/catalog-mirror/archive-server
 */

import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const FIXTURE_DIR = new URL('../../fixtures/catalog-mirror/', import.meta.url);

/** Archive path a Project Gutenberg content mirror serves. */
const ARCHIVE_PATH = '/cache/epub/feeds/rdf-files.tar.bz2';

/** A loopback mirror whose archive contents and timestamp a test can swap mid-run. */
export interface ArchiveServer {
  /** Value for `GUTENBERG_TEXT_BASE_URL`. */
  baseUrl: string;
  close(): Promise<void>;
  /** Reject every request with this status until cleared. */
  failWith(status: number | null): void;
  /** GET requests served so far — how a test tells a re-harvest from a short-circuit. */
  gets: number;
  /** HEAD requests served so far — the freshness probe a refresh sends first. */
  heads: number;
  /** Hold the entire next GET response until the returned function is called. */
  holdNextGet(): () => void;
  /** Resolves when the server receives the next archive GET. */
  nextGet(): Promise<void>;
  /** Swap in a different fixture archive and timestamp, as a daily rebuild would. */
  serve(fixture: string, lastModified: Date): void;
  /** Dribble the body out in 64-byte chunks so a mid-download abort is observable. */
  throttle(on: boolean): void;
}

/** Start a loopback mirror serving one of the committed fixture archives. */
export async function startArchiveServer(
  fixture: string,
  lastModified: Date,
): Promise<ArchiveServer> {
  let body = readFileSync(new URL(fixture, FIXTURE_DIR));
  let stamp = lastModified;
  let failure: number | null = null;
  let throttled = false;
  let getWaiters: Array<() => void> = [];
  let hold: Promise<void> | undefined;

  const server: Server = createServer(async (req, res) => {
    if (failure !== null) {
      res.writeHead(failure).end();
      return;
    }
    if (req.url !== ARCHIVE_PATH) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('Content-Type', 'application/x-bzip2');
    res.setHeader('Content-Length', String(body.byteLength));
    res.setHeader('Last-Modified', stamp.toUTCString());
    res.setHeader('ETag', `"fixture-${stamp.getTime()}-${body.byteLength}"`);
    if (req.method === 'HEAD') {
      control.heads += 1;
      res.writeHead(200).end();
      return;
    }
    control.gets += 1;
    for (const resolve of getWaiters) resolve();
    getWaiters = [];
    if (hold !== undefined) {
      const pending = hold;
      hold = undefined;
      await pending;
    }
    res.writeHead(200);
    res.flushHeaders();
    if (!throttled) {
      res.end(body);
      return;
    }
    let offset = 0;
    const tick = setInterval(() => {
      if (res.destroyed) {
        clearInterval(tick);
        return;
      }
      res.write(body.subarray(offset, offset + 64));
      offset += 64;
      if (offset >= body.byteLength) {
        clearInterval(tick);
        res.end();
      }
    }, 5);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const control: ArchiveServer = {
    baseUrl: `http://127.0.0.1:${port}`,
    gets: 0,
    heads: 0,
    nextGet() {
      return new Promise<void>((resolve) => getWaiters.push(resolve));
    },
    holdNextGet() {
      const pending = Promise.withResolvers<void>();
      hold = pending.promise;
      return pending.resolve;
    },
    serve(next, nextStamp) {
      body = readFileSync(new URL(next, FIXTURE_DIR));
      stamp = nextStamp;
    },
    failWith(status) {
      failure = status;
    },
    throttle(on) {
      throttled = on;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
  return control;
}
