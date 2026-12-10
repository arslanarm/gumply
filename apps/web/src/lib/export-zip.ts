/**
 * B5: stream a vault into a `.zip` without ever holding it all in memory.
 *
 * `streamZip` feeds one file at a time to fflate's pass-through zip (stored, no
 * compression, so the entries are byte for byte) and awaits the sink between
 * files, so backpressure reaches the writer. Memory is bounded by the largest
 * single file, not by the vault.
 */
import { Zip, ZipPassThrough } from "fflate";

export interface ZipEntry {
  path: string;
  data: Uint8Array;
}

/** `/api/export/manifest` entries; `path` is vault-relative with `/`. */
export interface ExportFileRef {
  path: string;
  size: number;
}

export type ZipChunkSink = (chunk: Uint8Array) => void | Promise<void>;

/** Drop `.gumply/history/` unless the user asked for it. `.trash/` stays. */
export function isExportablePath(path: string, includeHistory: boolean): boolean {
  const clean = path.replace(/^\/+/, "");
  if (clean.length === 0) return false;
  if (!includeHistory && (clean === ".gumply/history" || clean.startsWith(".gumply/history/"))) return false;
  return true;
}

export async function streamZip(entries: Iterable<ZipEntry> | AsyncIterable<ZipEntry>, sink: ZipChunkSink): Promise<void> {
  let writing: Promise<void> = Promise.resolve();
  let failed: unknown = null;
  const zip = new Zip((error, chunk) => {
    if (error) {
      failed = error;
      return;
    }
    writing = writing.then(() => sink(chunk));
  });
  try {
    for await (const entry of entries as AsyncIterable<ZipEntry>) {
      if (failed) throw failed;
      const file = new ZipPassThrough(entry.path);
      zip.add(file);
      file.push(entry.data, true);
      // Drain before reading the next file: a large vault never piles up.
      await writing;
    }
    zip.end();
    await writing;
    if (failed) throw failed;
  } catch (error) {
    zip.terminate();
    throw error;
  }
}
