import { constants as fsConstants } from "node:fs";
import { copyFile, link, lstat, open, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * Temp files for atomic writes (#e9hs2zgq, spec/sync-conflicts §7).
 *
 * Every write into the vault goes to a temp file in the **same folder**, then
 * a rename over the target, so the replace stays atomic. The temp is named
 * `.~gumply-<pid>-<ms>-<n>.tmp`:
 * - the leading dot hides it in Finder and file managers, and Gumply's own
 *   scan and watcher skip dot-names;
 * - `.~` is a prefix Dropbox never syncs;
 * - `<n>` keeps two writes in one folder in the same millisecond apart.
 *
 * A crash can leave one behind; `sweepTempFiles` removes **only these**, once
 * they're a day old, and never anything else.
 */

const TEMP_NAME = /^\.~gumply-\d+-\d+-\d+\.tmp$/;
const DAY_MS = 24 * 60 * 60 * 1000;
let counter = 0;

/** A fresh temp path beside `file`, for write-then-rename. */
export function tempPathBeside(file: string): string {
  counter = (counter + 1) % 1_000_000;
  return join(dirname(file), `.~gumply-${process.pid}-${Date.now()}-${counter}.tmp`);
}

export interface AtomicWriteOptions {
  /**
   * Runs once the temp holds the new bytes (flushed) and before the rename: what a site must do
   * between the two (stat the temp, keep the version it replaces, mark the write as its own). A throw
   * cancels the write: the temp is removed and the old file stays.
   */
  beforeRename?: (temp: string) => Promise<void>;
  /**
   * The file's permissions. By default a replaced file keeps the ones it has, and a new file gets a
   * plain write's (0o666, less the umask).
   */
  mode?: number;
  /** #9gq4f5u7: create a new file only; fail with EEXIST instead of replacing an existing one. */
  exclusive?: boolean;
  /**
   * #gnfwib93: leave the folder's fsync to this batch (`FolderSyncs.flush`, once per folder), instead
   * of doing it now. The file's own fsync before the rename is unchanged. The caller counts the write
   * done only once the flush has synced its folder.
   */
  folders?: FolderSyncs;
}

/**
 * #q528r8s4 (docs/engineering.md §6, §2): how this host replaces a file in one step. The server runs
 * on Node and inside the browser Worker (memfs over `VaultStorageBackend`), so the steps are a port:
 * Node's are below; the browser engine sets its own at boot (`setAtomicWriter`,
 * `apps/web/src/engine/atomic-writer.ts`).
 */
export interface AtomicWriter {
  /** The temp, its bytes (flushed), `beforeRename`, then the rename over `file`. */
  write(file: string, data: string | Uint8Array, options: AtomicWriteOptions): Promise<void>;
  /** #gnfwib93: makes the renames done in `dir` durable where the host can (a step of its own, so a batch can do it once). */
  syncFolder(dir: string): Promise<void>;
}

/** #4agaezh5's codes: Windows refuses a rename for a moment while another program holds the file. */
const LOCK_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
/** Waits before the 2nd…5th try of a refused rename (about 1.1 s in all). */
export const RENAME_RETRY_WAITS_MS: readonly number[] = [100, 200, 300, 500];
let retryWait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Test seam: how a refused rename waits before it is tried again. */
export function setRenameRetryWait(next: ((ms: number) => Promise<void>) | null): void {
  retryWait = next ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await rename(from, to);
    } catch (error) {
      const code = String((error as NodeJS.ErrnoException | null)?.code);
      const pause = RENAME_RETRY_WAITS_MS[attempt - 1];
      if (!LOCK_CODES.has(code) || pause === undefined) throw error;
      console.warn(`[gumply] fs_retry:rename:${code}:${attempt}`);
      await retryWait(pause);
    }
  }
}

/** What a folder's open or fsync gives where it can't be flushed (Windows opens it but refuses the fsync). */
const NO_FOLDER_SYNC: ReadonlySet<string> = new Set(["EPERM", "EISDIR", "EINVAL", "EACCES", "ENOTSUP", "EBADF"]);

/** Makes the rename just done in `dir` durable where the system can; only the folder's open and fsync are forgiven. */
async function syncFolder(dir: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(dir, "r");
  } catch (error) {
    if (NO_FOLDER_SYNC.has(String((error as NodeJS.ErrnoException | null)?.code))) return;
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    if (!NO_FOLDER_SYNC.has(String((error as NodeJS.ErrnoException | null)?.code))) throw error;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * #9gq4f5u7: create a new file only. Hard links are cheapest, but exFAT/FAT, some SMB and FUSE
 * mounts refuse them (EPERM/ENOTSUP/EXDEV); fall back to copyFile with COPYFILE_EXCL and log a code.
 */
async function exclusiveCreate(temp: string, file: string): Promise<void> {
  try {
    await link(temp, file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV") throw error;
    console.warn(`[gumply] atomic_exclusive_link_fallback:${code}`);
    await copyFile(temp, file, fsConstants.COPYFILE_EXCL);
  }
}

/**
 * Node's steps, as the sync engine's `atomicWrite` (`packages/sync-engine/src/fs-retry.ts`; one failure
 * matrix for both, `test-support/atomic-write-matrix.ts`): a new temp beside the file (`wx`), with
 * the replaced file's permissions, the bytes, fsync, `beforeRename`, the rename (again while Windows
 * holds the file); `writeAtomic` then has the folder fsynced. Any failure up to and including the
 * rename removes the temp and leaves the old file as it was.
 */
export const nodeAtomicWriter: AtomicWriter = {
  async write(file, data, options) {
    const temp = tempPathBeside(file);
    // A replaced file keeps its permissions exactly (past the umask); only a new one gets the default.
    const mode = options.mode ?? (await stat(file).then((info) => info.mode & 0o7777, () => undefined));
    try {
      const handle = await open(temp, "wx", mode ?? 0o666);
      try {
        if (mode !== undefined) await handle.chmod(mode);
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await options.beforeRename?.(temp);
      if (options.exclusive) await exclusiveCreate(temp, file);
      else await renameWithRetry(temp, file);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    if (options.exclusive) await rm(temp, { force: true }).catch(() => undefined);
  },
  syncFolder,
};

let writer: AtomicWriter = nodeAtomicWriter;

/** The host's steps (the browser engine sets its own at boot); null puts Node's back. */
export function setAtomicWriter(next: AtomicWriter | null): void {
  writer = next ?? nodeAtomicWriter;
}

/**
 * Write `data` to `file` atomically, through the host's steps (#e9hs2zgq, #q528r8s4): every
 * replacement of a whole file in the vault goes through here. If a step fails, the temp is removed
 * at once (not left for the sweep) and the original error is thrown.
 */
export async function writeAtomic(file: string, data: string | Uint8Array, options: AtomicWriteOptions = {}): Promise<void> {
  const steps = writer;
  await steps.write(file, data, options);
  if (options.folders) options.folders.add(file);
  else await steps.syncFolder(dirname(file));
}

/**
 * #gnfwib93: the folders a batch of `writeAtomic`s (each with `folders`) renamed into, synced once
 * each by `flush`. A folder whose sync fails is logged with its code (§1.2) and its files are
 * returned, so the caller reports those writes as failed, as a write's own folder sync would.
 */
export class FolderSyncs {
  private readonly pending = new Map<string, string[]>();

  add(file: string): void {
    const dir = dirname(file);
    const files = this.pending.get(dir);
    if (files) files.push(file);
    else this.pending.set(dir, [file]);
  }

  /** Syncs each folder once; returns the files in the folders that couldn't be synced. */
  async flush(): Promise<string[]> {
    const failed: string[] = [];
    for (const [dir, files] of this.pending) {
      try {
        await writer.syncFolder(dir);
      } catch (error) {
        console.warn(`[gumply] fs_folder_sync:${String((error as NodeJS.ErrnoException | null)?.code)}:${files.length}`);
        failed.push(...files);
      }
    }
    return failed;
  }
}

/** True for a name `tempPathBeside` makes. */
export function isGumplyTempName(name: string): boolean {
  return TEMP_NAME.test(basename(name));
}

/**
 * Remove Gumply's own temp files older than `maxAgeMs` (a day): in the vault's
 * page folders (dot-folders and `node_modules` aside, as the scan does), in
 * `.gumply/` at any depth, and at the top of `.obsidian/`. Only regular files
 * with exactly the temp name; never a symlink, never another tool's file.
 * Best effort: errors are ignored (the next start tries again).
 */
export async function sweepTempFiles(root: string, now = Date.now(), maxAgeMs = DAY_MS): Promise<string[]> {
  const removed: string[] = [];
  const sweepDir = async (dir: string, descend: (name: string) => boolean): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (descend(entry.name)) await sweepDir(path, descend);
        continue;
      }
      if (!entry.isFile() || !TEMP_NAME.test(entry.name)) continue;
      try {
        const stats = await lstat(path);
        if (!stats.isFile() || now - stats.mtimeMs <= maxAgeMs) continue;
        await rm(path, { force: true });
        removed.push(path);
      } catch {
        // Gone already, or not ours to fail on.
      }
    }
  };
  await sweepDir(root, (name) => !name.startsWith(".") && name !== "node_modules");
  await sweepDir(join(root, ".gumply"), () => true);
  await sweepDir(join(root, ".obsidian"), () => false);
  return removed;
}
