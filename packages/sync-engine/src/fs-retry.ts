/**
 * #4agaezh5: on Windows a `rename` or `unlink` fails with EPERM/EBUSY/EACCES for a moment while
 * Defender, an indexer or OneDrive holds the file. Such a step is tried again a few times with a
 * short wait (5 tries in about 1.1 s); anything else, and the last failure, is thrown as it came.
 * Only `rename`/`unlink`: an `open` refused on a read-only folder fails at once.
 */
import { open, rename, unlink } from "./platform-fs.js";

const LOCK_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
/** Waits before the 2nd…5th try. */
export const FS_RETRY_WAITS_MS: readonly number[] = [100, 200, 300, 500];

let retryLog: ((line: string) => void) | null = null;
let wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Where `fs_retry:<syscall>:<code>:<attempt>` lines go (the desktop's log); none by default. */
export function setFsRetryLog(log: ((line: string) => void) | null): void {
  retryLog = log;
}

/** Test seam: how a retry waits. */
export function setFsRetryWait(next: ((ms: number) => Promise<void>) | null): void {
  wait = next ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
}

function lockCode(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && LOCK_CODES.has(code) ? code : null;
}

/** Runs `step` (a `rename` or an `unlink`), again after a short wait while the file is locked. */
export async function withFsRetry<T>(syscall: "rename" | "unlink", step: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      const code = lockCode(error);
      const pause = FS_RETRY_WAITS_MS[attempt - 1];
      if (!code || pause === undefined) throw error;
      retryLog?.(`fs_retry:${syscall}:${code}:${attempt}`);
      await wait(pause);
    }
  }
}

export function renameWithRetry(from: string, to: string): Promise<void> {
  return withFsRetry("rename", () => rename(from, to));
}

export function unlinkWithRetry(file: string): Promise<void> {
  return withFsRetry("unlink", () => unlink(file));
}

/** What a directory's open or fsync gives where it isn't supported: Windows opens a folder but can't flush it. */
const NO_DIRECTORY_SYNC: ReadonlySet<string> = new Set(["EPERM", "EISDIR", "EINVAL", "EACCES", "ENOTSUP", "EBADF"]);
const noDirectorySync = (error: unknown) => NO_DIRECTORY_SYNC.has(String((error as NodeJS.ErrnoException | null)?.code));

/**
 * #4agaezh5: makes a rename just done in `dir` durable, where the system can. On Windows the folder
 * opens but its fsync fails with EPERM every time; the rename is already done (NTFS journals it), so
 * that is no failure of the write. Without this, every `vaults.json` write on Windows threw EPERM
 * after it had worked: link, turn off, download and opening a shared vault all failed.
 * Only the folder's open and fsync are forgiven, never the rename before it.
 */
export async function syncDirectory(dir: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(dir, "r");
  } catch (error) {
    if (noDirectorySync(error)) return;
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    if (!noDirectorySync(error)) throw error;
  } finally {
    await handle.close().catch(() => undefined);
  }
}
