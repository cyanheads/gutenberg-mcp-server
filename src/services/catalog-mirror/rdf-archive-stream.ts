/**
 * @fileoverview Streams Project Gutenberg's bulk per-book RDF archive
 * (`rdf-files.tar.bz2`, ~121 MB compressed / ~2 GB expanded) entry by entry, so the
 * catalog ingester never holds more than one book's XML in memory.
 *
 * The archive lives under the same `/cache/epub/` tree the text service already
 * fetches from, so its URL is derived from `GUTENBERG_TEXT_BASE_URL` rather than a
 * second mirror setting — an operator who repoints the mirror moves the text fetches
 * and the catalog sync together. The main site (`www.gutenberg.org`) answers this
 * path with 503 under its block on automated access; the content mirrors serve it.
 * @module services/catalog-mirror/rdf-archive-stream
 */

import type { Readable } from 'node:stream';
import { extract } from 'tar-stream';
import bz2 from 'unbzip2-stream';

/** Path of the bulk RDF archive beneath a Project Gutenberg content mirror. */
const ARCHIVE_PATH = '/cache/epub/feeds/rdf-files.tar.bz2';

/** Archive entry name for one book: `cache/epub/<id>/pg<id>.rdf`. */
const ENTRY_NAME = /^cache\/epub\/(\d+)\/pg\1\.rdf$/;

/** One book's RDF document, lifted out of the archive. */
export interface ArchiveEntry {
  /** Gutenberg ID, taken from the entry path. */
  id: number;
  /** Zero-based position of this entry in the archive. */
  index: number;
  /** The RDF/XML document. */
  xml: string;
}

/** Absolute URL of the bulk RDF archive on the configured content mirror. */
export function catalogArchiveUrl(textBaseUrl: string): string {
  const base = textBaseUrl.endsWith('/') ? textBaseUrl.slice(0, -1) : textBaseUrl;
  return `${base}${ARCHIVE_PATH}`;
}

/**
 * Stream every per-book RDF document out of the archive, in archive order.
 *
 * Decompression and untarring run as a pipe chain rather than one buffered read: the
 * expanded archive is an order of magnitude larger than the download, so buffering it
 * would cost gigabytes of resident memory for no benefit.
 *
 * Entries are emitted in archive order, which is stable for a given rebuild but is
 * not sorted — Project Gutenberg's packer walks the id directories as a prefix tree,
 * so `10009` precedes `1000`. Position, not name, is therefore the only usable resume
 * key, and it is only meaningful against the same rebuild.
 *
 * @param source - A stream of compressed archive bytes, owned by the iterator.
 * @param signal - Ends iteration and closes the reader.
 * @param skip - Number of leading entries to pass over without reading their contents.
 *   Bzip2 has no seekable index, so the prefix is still decompressed.
 */
export async function* streamCatalogArchive(
  source: Readable,
  signal: AbortSignal,
  skip = 0,
): AsyncGenerator<ArchiveEntry> {
  const entries = extract();
  /**
   * `pipe` does not forward errors downstream, so an unreadable file or a corrupt
   * bzip2 block would otherwise stall the loop instead of throwing out of it.
   */
  const fail = (error: Error) => entries.destroy(error);
  source.on('error', fail);
  const decompressed = source.pipe(bz2());
  decompressed.on('error', fail);
  decompressed.pipe(entries);
  const abort = () => entries.destroy(signal.reason);
  signal.addEventListener('abort', abort, { once: true });

  let index = 0;
  try {
    signal.throwIfAborted();
    for await (const entry of entries) {
      signal.throwIfAborted();
      const match = ENTRY_NAME.exec(entry.header.name);
      if (match === null) {
        entry.resume();
        continue;
      }
      const position = index;
      index += 1;
      if (position < skip) {
        entry.resume();
        continue;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of entry) chunks.push(chunk as Buffer);
      yield { id: Number(match[1]), index: position, xml: Buffer.concat(chunks).toString('utf8') };
    }
  } finally {
    signal.removeEventListener('abort', abort);
    source.destroy();
    decompressed.destroy();
  }
}
