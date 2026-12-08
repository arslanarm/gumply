/**
 * The linking plan for an existing folder (`spec/sync-manifest` §10).
 * Pure: hashes and paths only; no vault writes, no network.
 */
import { conflictCopyName } from "./conflict-copy.js";
import { manifestPath, type Manifest, type ManifestEntry } from "./types.js";

export type LinkAction =
  | { action: "adopt"; path: string; localPath: string; fileId: string }
  | { action: "download"; path: string; remote: ManifestEntry }
  | { action: "upload"; path: string; localHash: string }
  | { action: "conflict-copy"; path: string; localPath: string; remote: ManifestEntry; copyPath: string };

export interface LinkPlan {
  actions: LinkAction[];
  summary: { same: number; download: number; upload: number; differ: number };
}

const fold = (path: string) => path.normalize("NFC").toLowerCase();

/** Build the per-path plan; `taken` seeds E5's collision names with the local tree. */
export function planLink(input: {
  local: ReadonlyMap<string, string>;
  remote: Manifest;
  deviceName: string;
  now?: Date;
  taken?: readonly string[];
}): LinkPlan {
  const now = input.now ?? new Date();
  // Keep every local spelling: two locals that fold to one key must both
  // survive; the second is uploaded (and renamed by E6), never dropped.
  const local = [...input.local].map(([path, hash]) => ({ key: fold(path), path, hash }));
  const remote = new Map<string, ManifestEntry>();
  for (const entry of input.remote.files.values()) remote.set(fold(entry.path), entry);

  const actions: LinkAction[] = [];
  const summary = { same: 0, download: 0, upload: 0, differ: 0 };
  const taken = [...(input.taken ?? [])];

  const matched = new Set<string>();
  for (const localFile of local) {
    const entry = remote.get(localFile.key);
    if (!entry || matched.has(localFile.key)) {
      actions.push({ action: "upload", path: manifestPath(localFile.path), localHash: localFile.hash });
      summary.upload += 1;
      continue;
    }
    matched.add(localFile.key);
    if (entry.hash === localFile.hash) {
      actions.push({ action: "adopt", path: entry.path, localPath: localFile.path, fileId: entry.fileId });
      summary.same += 1;
      continue;
    }
    const copyPath = conflictCopyName(entry.path, input.deviceName, now, taken);
    taken.push(copyPath.slice(copyPath.lastIndexOf("/") + 1));
    actions.push({
      action: "conflict-copy",
      path: entry.path,
      localPath: localFile.path,
      remote: entry,
      copyPath,
    });
    summary.differ += 1;
  }

  for (const [key, entry] of remote) {
    if (matched.has(key)) continue;
    actions.push({ action: "download", path: entry.path, remote: entry });
    summary.download += 1;
  }

  return { actions, summary };
}

/** plan/sync §8's sentence, for the UI. */
export function linkSummaryText(summary: LinkPlan["summary"]): string {
  return `Linking: ${summary.same} the same, ${summary.download} will download, ${summary.upload} will upload, ${summary.differ} differ (kept as copies).`;
}
