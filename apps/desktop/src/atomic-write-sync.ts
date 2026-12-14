/**
 * #q528r8s4 (docs/engineering.md §6): the synchronous twin of the sync engine's `atomicWrite`, for
 * the desktop writers that must stay synchronous (`saveSettings` runs from window and menu handlers
 * that return at once, the window's close included). The same steps: a new temp beside the file
 * (`wx`), the bytes, fsync, the rename (again for a moment while Windows holds the file), then the
 * folder's fsync where the system can. Any failure up to and including the rename removes the temp
 * and leaves the old file as it was. Its async twins: `atomicWrite` (`packages/sync-engine/src/fs-retry.ts`)
 * and the server's `writeAtomic` (`apps/server/src/temp-files.ts`); the steps and their failures are the
 * same, tested in `apps/desktop/test/atomic-write-sync.test.ts` (it can't run the async matrix).
 */
import * as nodeFs from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

export type AtomicSyncFs = Pick<typeof nodeFs, "mkdirSync" | "openSync" | "writeSync" | "fsyncSync" | "closeSync" | "renameSync" | "rmSync">;

/** #4agaezh5's codes: Windows refuses a rename for a moment while another program holds the file. */
const LOCK_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
/** Waits before the 2nd…5th try of a refused rename (about 1.1 s in all). */
export const RENAME_RETRY_WAITS_MS: readonly number[] = [100, 200, 300, 500];
/** What a folder's open or fsync gives where it can't be flushed (Windows opens it but refuses the fsync). */
const NO_FOLDER_SYNC: ReadonlySet<string> = new Set(["EPERM", "EISDIR", "EINVAL", "EACCES", "ENOTSUP", "EBADF"]);

const codeOf = (error: unknown) => String((error as NodeJS.ErrnoException | null)?.code);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface AtomicWriteSyncOptions {
  /** The new file's permissions (default 0o600: app data is the person's alone). */
  mode?: number;
  /** Test seams: the file system, and how a refused rename waits. */
  fs?: AtomicSyncFs;
  wait?: (ms: number) => void;
}

/** Makes the rename just done in `dir` durable where the system can; only the folder's open and fsync are forgiven. */
export function syncFolderSync(dir: string, fs: Pick<AtomicSyncFs, "openSync" | "fsyncSync" | "closeSync"> = nodeFs): void {
  let fd: number;
  try {
    fd = fs.openSync(dir, "r");
  } catch (error) {
    if (NO_FOLDER_SYNC.has(codeOf(error))) return;
    throw error;
  }
  try {
    fs.fsyncSync(fd);
  } catch (error) {
    if (!NO_FOLDER_SYNC.has(codeOf(error))) throw error;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // the flush above is what counts
    }
  }
}

export function atomicWriteSync(file: string, data: string | Uint8Array, options: AtomicWriteSyncOptions = {}): void {
  const fs = options.fs ?? nodeFs;
  const wait = options.wait ?? sleepSync;
  const dir = dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.~gumply-${randomBytes(8).toString("hex")}.tmp`);
  try {
    const fd = fs.openSync(temp, "wx", options.mode ?? 0o600);
    try {
      const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      let at = 0;
      while (at < bytes.length) at += fs.writeSync(fd, bytes, at, bytes.length - at);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        fs.renameSync(temp, file);
        break;
      } catch (error) {
        const pause = RENAME_RETRY_WAITS_MS[attempt - 1];
        if (!LOCK_CODES.has(codeOf(error)) || pause === undefined) throw error;
        console.warn(`[gumply-desktop] fs_retry:rename:${codeOf(error)}:${attempt}`);
        wait(pause);
      }
    }
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // the error that stopped the write is the one to report
    }
    throw error;
  }
  syncFolderSync(dir, fs);
}
