/**
 * L-W1 session-start rule (`plan/sync-live` L-W1): a fresh joiner whose local file is **not**
 * the manifest version must keep its own bytes before the live document replaces it — History
 * `before-sync` plus a visible **sync conflict copy** beside the page (D43's name) — and the
 * copy's vault-relative path is what the `diverged` event names.
 *
 * A file that is already the manifest version (its index row's scan hash equals the base) is
 * clean: nothing is written. An unknown row is treated as differing (never lose bytes).
 */
import { dirname, join } from "../platform-path.js";
import { conflictCopyName } from "../conflict-copy.js";

export interface BindIndexRow {
  fileId: string;
  localPath: string;
  path: string;
  kind?: string;
  scanHash?: string | null;
  base?: string | null;
}

export interface BindSnapshotDeps {
  bindingDir: string;
  root: string;
  path: string;
  fileId: string;
  deviceName: string;
  now?: () => Date;
  loadIndexFile: (file: string) => Promise<{ rows: BindIndexRow[] } | null>;
  readBytes: (absolutePath: string) => Promise<Uint8Array | null>;
  /** Existing file names in the page's folder, so the conflict name doesn't collide. */
  listTaken: (folder: string) => Promise<string[]>;
  /** Record the local bytes as History `before-sync` (the store writes the file; bytes are equal). */
  writeHistory: (bytes: Uint8Array) => Promise<void>;
  /** Write the conflict copy at `copyPath` (vault-relative) with the local bytes. */
  writeCopy: (copyPath: string, bytes: Uint8Array) => Promise<void>;
  log?: (code: string) => void;
}

/** Returns the conflict copy's vault-relative path when the local file differs, else null. */
export async function snapshotDifferingJoiner(deps: BindSnapshotDeps): Promise<string | null> {
  const index = await deps.loadIndexFile(join(deps.bindingDir, "index.json")).catch(() => null);
  const row = index?.rows.find(
    (entry) => entry.fileId === deps.fileId || entry.localPath === deps.path || entry.path === deps.path,
  );
  // Clean: we know the local file is exactly the manifest version.
  if (row && typeof row.scanHash === "string" && typeof row.base === "string" && row.scanHash === row.base) {
    return null;
  }
  const bytes = await deps.readBytes(join(deps.root, deps.path)).catch(() => null);
  if (!bytes) return null;
  await deps.writeHistory(bytes);
  const folder = dirname(deps.path) === "." ? "" : dirname(deps.path);
  const taken = await deps.listTaken(folder).catch(() => []);
  const copyPath = conflictCopyName(deps.path, deps.deviceName, deps.now?.() ?? new Date(), taken);
  await deps.writeCopy(copyPath, bytes);
  deps.log?.(`live_bind_diverged:${deps.fileId}`);
  return copyPath;
}
