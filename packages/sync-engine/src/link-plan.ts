/**
 * The linking plan for an existing folder (`spec/sync-manifest` §10).
 * Pure: hashes and paths only; no vault writes, no network.
 */
import { conflictCopyName } from "./conflict-copy.js";
import { VAULT_NAME_PATH } from "./vault-name.js";
import { isSyncedPath } from "./scan.js";
import { manifestPath, type Manifest, type ManifestEntry } from "./types.js";

export type LinkAction =
  | { action: "adopt"; path: string; localPath: string; fileId: string }
  | { action: "download"; path: string; remote: ManifestEntry }
  | { action: "upload"; path: string; localPath: string; localHash: string }
  | { action: "conflict-copy"; path: string; localPath: string; remote: ManifestEntry; copyPath: string }
  /** The folder's own old vault name; linking names nothing, so it is set aside. */
  | { action: "drop-name"; path: string; localPath: string }
  | { action: "upload-dir"; path: string }
  | { action: "download-dir"; path: string };

export interface LinkPlan {
  actions: LinkAction[];
  summary: { same: number; download: number; upload: number; differ: number };
}

const fold = (path: string) => path.normalize("NFC").toLowerCase();
const bare = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Build the per-path plan; `taken` seeds E5's collision names with the local tree. */
export function planLink(input: {
  local: ReadonlyMap<string, string>;
  remote: Manifest;
  deviceName: string;
  now?: Date;
  taken?: readonly string[];
  /** Empty local folders (their files, if any, are in `local`). */
  localFolders?: ReadonlySet<string>;
}): LinkPlan {
  const now = input.now ?? new Date();
  const taken = [...(input.taken ?? [])];

  const localByKey = new Map<string, Array<{ path: string; hash: string }>>();
  for (const [path, hash] of input.local) {
    const key = fold(path);
    const list = localByKey.get(key) ?? [];
    list.push({ path, hash });
    localByKey.set(key, list);
  }
  const remoteByKey = new Map<string, ManifestEntry[]>();
  for (const entry of input.remote.files.values()) {
    // A newer version's file is neither shown nor written here; the round keeps it in the index (#ygwdqiwm).
    if (!isSyncedPath(entry.path)) continue;
    const key = fold(entry.path);
    const list = remoteByKey.get(key) ?? [];
    list.push(entry);
    remoteByKey.set(key, list);
  }

  const actions: LinkAction[] = [];
  const summary = { same: 0, download: 0, upload: 0, differ: 0 };
  const keys = new Set([...localByKey.keys(), ...remoteByKey.keys()]);

  const copyName = (path: string): string => {
    let candidate = conflictCopyName(path, input.deviceName, now, taken);
    while (taken.includes(bare(candidate))) {
      taken.push(bare(candidate));
      candidate = conflictCopyName(path, input.deviceName, now, taken);
    }
    taken.push(bare(candidate));
    return candidate;
  };

  for (const key of keys) {
    const locals = localByKey.get(key) ?? [];
    const remotes = remoteByKey.get(key) ?? [];
    if (locals.length === 0) {
      // Remote-only: the first keeps its path; extra ids become copies.
      remotes.forEach((entry, index) => {
        const path = index === 0 ? entry.path : copyName(entry.path);
        actions.push({ action: "download", path, remote: entry });
        summary.download += 1;
      });
      continue;
    }
    if (key === VAULT_NAME_PATH && locals[0]!.hash !== remotes[0]?.hash) {
      // The vault keeps its own name, or none: never the folder's.
      const localPath = locals[0]!.path;
      actions.push({ action: "drop-name", path: localPath, localPath });
      if (remotes[0]) {
        actions.push({ action: "download", path: remotes[0].path, remote: remotes[0] });
        summary.download += 1;
      }
      continue;
    }
    if (remotes.length === 0) {
      // Local-only: the first uploads at its name; duplicates become copies.
      locals.forEach((file, index) => {
        const path = index === 0 ? manifestPath(file.path) : copyName(file.path);
        actions.push({ action: "upload", path, localPath: file.path, localHash: file.hash });
        summary.upload += 1;
      });
      continue;
    }

    // Both sides. Pick order (§10): the local file whose bytes equal the
    // remote's, else the exact spelling, else the first in sorted order.
    const sortedLocals = [...locals].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const sortedRemotes = [...remotes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    let primary: { path: string; hash: string } | undefined;
    let remoteEntry: ManifestEntry | undefined;
    for (const localFile of sortedLocals) {
      const equal = sortedRemotes.find((entry) => entry.hash === localFile.hash);
      if (equal) {
        primary = localFile;
        remoteEntry = equal;
        break;
      }
    }
    if (!primary || !remoteEntry) {
      const exactLocal = sortedLocals.find((file) => sortedRemotes.some((entry) => entry.path === file.path));
      if (exactLocal) {
        primary = exactLocal;
        remoteEntry = sortedRemotes.find((entry) => entry.path === exactLocal.path)!;
      } else {
        primary = sortedLocals[0]!;
        remoteEntry = sortedRemotes[0]!;
      }
    }

    if (primary.hash === remoteEntry.hash) {
      actions.push({ action: "adopt", path: remoteEntry.path, localPath: primary.path, fileId: remoteEntry.fileId });
      summary.same += 1;
    } else {
      actions.push({
        action: "conflict-copy",
        path: remoteEntry.path,
        localPath: primary.path,
        remote: remoteEntry,
        copyPath: copyName(remoteEntry.path),
      });
      summary.differ += 1;
    }
    // Extra local ids upload under conflict names; extra remote ids download as copies.
    locals.forEach((file) => {
      if (file === primary) return;
      actions.push({ action: "upload", path: copyName(file.path), localPath: file.path, localHash: file.hash });
      summary.upload += 1;
    });
    remotes.forEach((entry) => {
      if (entry === remoteEntry) return;
      actions.push({ action: "download", path: copyName(entry.path), remote: entry });
      summary.download += 1;
    });
  }

  // Empty folders that exist on one side only.
  const localFolders = input.localFolders ?? new Set<string>();
  const localFoldKeys = new Set([...localFolders].map(fold));
  const remoteFolderKeys = new Set<string>();
  for (const folder of input.remote.folders) {
    const key = fold(folder);
    remoteFolderKeys.add(key);
    if (!localFoldKeys.has(key)) actions.push({ action: "download-dir", path: manifestPath(folder) });
  }
  for (const folder of localFolders) {
    if (!remoteFolderKeys.has(fold(folder))) actions.push({ action: "upload-dir", path: manifestPath(folder) });
  }

  return { actions, summary };
}

/** plan/sync §8's sentence, for the UI. */
export function linkSummaryText(summary: LinkPlan["summary"]): string {
  return `Linking: ${summary.same} the same, ${summary.download} will download, ${summary.upload} will upload, ${summary.differ} differ (kept as copies).`;
}
