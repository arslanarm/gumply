/**
 * B6: import a zip or folder into a new browser vault, streamed.
 *
 * The zip is decoded with fflate's streaming `Unzip`; each entry's chunks go
 * straight to the sink, so memory is bounded by the decoder's chunks, not the
 * vault. The sink owns the destination (OPFS in the browser, memory in tests).
 *
 * Safety and rules:
 * - zip-slip: absolute paths, drive letters and `..` segments are refused;
 * - case-only clashes get a conflict-copy name, never an overwrite;
 * - a file over `maxBytes` (100 MB by default) is written but marked too large
 *   to sync;
 * - any failure (quota included) aborts and asks the sink to remove its files.
 */
import { Unzip, UnzipInflate } from "fflate";

export const MAX_SYNC_BYTES = 100 * 1024 * 1024;

export interface VaultWriter {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export interface VaultSink {
  /** Open a new file at a vault-relative path (directories are created). */
  open(path: string): Promise<VaultWriter>;
  /** Record a file that is too large to sync. */
  markTooLarge(path: string): Promise<void>;
  /** Remove everything this import wrote (quota, cancellation, failure). */
  abort(): Promise<void>;
}

export interface ImportResult {
  files: number;
  tooLarge: string[];
  /** Entries under `.gumply-tmp/` (the engine's temp folder): refused, not written. */
  refused: string[];
}

const RESERVED_TEMP_PREFIX = ".gumply-tmp";

/** True for the engine's temp folder, which `recoverTemps` owns. */
export function isReservedImportPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower === RESERVED_TEMP_PREFIX || lower.startsWith(`${RESERVED_TEMP_PREFIX}/`);
}

/** A vault-relative path, or null when the entry is unsafe (zip-slip). */
export function safeImportPath(name: string): string | null {
  const slashed = name.replace(/\\/g, "/");
  if (/^[a-zA-Z]:/.test(slashed) || slashed.startsWith("/")) return null;
  const clean = slashed
    .split("/")
    .filter((part) => part.length > 0 && part !== ".")
    .join("/");
  if (!clean || clean.split("/").some((part) => part === "..")) return null;
  return clean;
}

function conflictName(path: string, attempt: number): string {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  return `${dir}${stem} (imported copy ${attempt})${ext}`;
}

/** The path to write: the first case-insensitive claim, else a conflict copy. */
export function resolveImportPath(path: string, takenLower: Set<string>): string {
  if (!takenLower.has(path.toLowerCase())) return path;
  for (let attempt = 2; ; attempt += 1) {
    const candidate = conflictName(path, attempt);
    if (!takenLower.has(candidate.toLowerCase())) return candidate;
  }
}

export async function importZip(
  source: AsyncIterable<Uint8Array>,
  sink: VaultSink,
  options: { maxBytes?: number; onPending?: (bytes: number) => void } = {},
): Promise<ImportResult> {
  const maxBytes = options.maxBytes ?? MAX_SYNC_BYTES;
  const takenLower = new Set<string>();
  const tooLarge: string[] = [];
  const refused: string[] = [];
  const chains: Array<Promise<void>> = [];
  const allChains = new Set<Promise<void>>();
  let failure: unknown = null;
  // The file currently being inflated; draining it after every input chunk
  // keeps memory bounded even for one huge entry.
  let activePromise: Promise<void> | null = null;
  const activeNow = (): Promise<void> | null => activePromise;

  const onFile = (file: { name: string; ondata: ((error: unknown, chunk: Uint8Array, final: boolean) => void) | null; start: () => void; terminate?: () => void }) => {
    if (file.name.endsWith("/")) {
      // Directory entry: directories are implied by the files.
      file.ondata = () => undefined;
      file.start();
      return;
    }
    const safe = safeImportPath(file.name);
    if (safe === null) {
      failure ??= new Error(`Unsafe path in the archive: ${file.name}`);
      file.terminate?.();
      return;
    }
    if (isReservedImportPath(safe)) {
      refused.push(safe);
      file.ondata = () => undefined;
      file.start();
      return;
    }
    const path = resolveImportPath(safe, takenLower);
    takenLower.add(path.toLowerCase());
    const writer = sink.open(path);
    let chain: Promise<void> = Promise.resolve();
    let size = 0;
    let pending = 0;
    activePromise = chain;
    file.ondata = (error, chunk, final) => {
      if (error) {
        failure ??= error;
        return;
      }
      if (chunk.length > 0) {
        size += chunk.length;
        pending += chunk.length;
        options.onPending?.(pending);
        chain = chain.then(async () => {
          await (await writer).write(chunk);
          pending -= chunk.length;
          options.onPending?.(pending);
        });
        activePromise = chain;
      }
      if (final) {
        chain = chain.then(async () => {
          await (await writer).close();
          if (size > maxBytes) {
            tooLarge.push(path);
            await sink.markTooLarge(path);
          }
        });
        activePromise = chain;
        chains.push(chain);
        allChains.add(chain);
        chain.then(() => allChains.delete(chain), () => allChains.delete(chain));
        activePromise = null;
      }
    };
    file.start();
  };

  const unzip = new Unzip(onFile as never);
  unzip.register(UnzipInflate);
  try {
    for await (const chunk of source) {
      if (failure) break;
      unzip.push(chunk, false);
      // Drain finished files AND the file currently inflating: without the
      // latter a single huge entry would queue in memory until its last chunk.
      const active = activeNow();
      await Promise.all([...chains.splice(0), ...(active ? [active] : [])]);
    }
    unzip.push(new Uint8Array(0), true);
    const lastActive = activeNow();
    await Promise.all([...chains.splice(0), ...(lastActive ? [lastActive] : [])]);
    if (failure) throw failure;
  } catch (error) {
    // Let any writer that is still opening finish, so abort can close it and
    // remove the directory instead of racing a locked file.
    const active = activeNow();
    await Promise.allSettled([...allChains, ...(active ? [active] : [])]);
    await sink.abort().catch(() => undefined);
    throw error;
  }
  return { files: takenLower.size, tooLarge, refused };
}

export interface ImportFileEntry {
  /** As named by the source (folder path); sanitized here. */
  path: string;
  /** The file's bytes in chunks (streamed from disk). */
  chunks: AsyncIterable<Uint8Array>;
}

/** Import a set of files (a folder) with the same rules as the zip path. */
export async function importEntries(
  entries: AsyncIterable<ImportFileEntry>,
  sink: VaultSink,
  options: { maxBytes?: number; onPending?: (bytes: number) => void } = {},
): Promise<ImportResult> {
  const maxBytes = options.maxBytes ?? MAX_SYNC_BYTES;
  const takenLower = new Set<string>();
  const tooLarge: string[] = [];
  const refused: string[] = [];
  try {
    for await (const entry of entries) {
      const safe = safeImportPath(entry.path);
      if (safe === null) throw new Error(`Unsafe path: ${entry.path}`);
      if (isReservedImportPath(safe)) {
        refused.push(safe);
        continue;
      }
      const path = resolveImportPath(safe, takenLower);
      takenLower.add(path.toLowerCase());
      const writer = await sink.open(path);
      let size = 0;
      for await (const chunk of entry.chunks) {
        size += chunk.length;
        if (chunk.length > 0) await writer.write(chunk);
      }
      await writer.close();
      if (size > maxBytes) {
        tooLarge.push(path);
        await sink.markTooLarge(path);
      }
    }
  } catch (error) {
    await sink.abort().catch(() => undefined);
    throw error;
  }
  return { files: takenLower.size, tooLarge, refused };
}
