/**
 * Per-file decisions (`spec/sync-manifest` §7.1, §7.2). Pure: hashes only,
 * never mtimes. The caller executes the returned action (E5–E7).
 */
import { EngineError, type FileKind, type ManifestEntry } from "./types.js";

export interface LocalVersion {
  hash: string;
  path: string;
  kind: FileKind;
}

export type Decision =
  | { action: "none" }
  | { action: "upload"; base: string | null }
  | { action: "fast-forward"; remote: ManifestEntry }
  | { action: "record-base" }
  | { action: "merge"; remote: ManifestEntry }
  | { action: "conflict-copy"; remote: ManifestEntry }
  | { action: "upload-delete"; base: string }
  | { action: "restore-remote"; remote: ManifestEntry }
  | { action: "apply-delete"; remote: ManifestEntry | null }
  | { action: "keep-local-new-id"; local: LocalVersion }
  | { action: "move-to-remote"; remote: ManifestEntry };

export interface DecideInput {
  fileId: string;
  /** B: the last agreed hash, or null for a new file. */
  base: string | null;
  /** L: the local file now, or null when absent. */
  local: LocalVersion | null;
  /** R: the remote manifest entry at this file id, or null when absent. */
  remote: ManifestEntry | null;
  /** A long-absent device may not merge (§7.2). */
  longAbsent?: boolean;
}

export function decide(input: DecideInput): Decision {
  if (!input.fileId) throw new EngineError("bad_file_id");
  const { base: b, local: l, remote: r } = input;

  if (!l && !r) return { action: "none" };

  if (!l) {
    // Local delete, not yet uploaded.
    if (r && b !== null && r.hash === b) return { action: "upload-delete", base: b };
    if (r) return { action: "restore-remote", remote: r };
    return { action: "none" };
  }

  if (!r) {
    // Remote delete.
    if (l.hash === b) return { action: "apply-delete", remote: null };
    // Edit beats delete: keep L under a new file id so the remote trash stays whole.
    return { action: "keep-local-new-id", local: l };
  }

  // Both sides exist.
  const localChanged = l.hash !== b;
  const remoteChanged = r.hash !== b;

  if (!localChanged && !remoteChanged) return { action: "none" };
  if (localChanged && !remoteChanged) return { action: "upload", base: b };
  if (!localChanged && remoteChanged) return { action: "fast-forward", remote: r };

  // Both changed since B.
  if (l.hash === r.hash) {
    if (l.path !== r.path) return { action: "move-to-remote", remote: r };
    return { action: "record-base" };
  }
  if (input.longAbsent) return { action: "conflict-copy", remote: r };
  return { action: "merge", remote: r };
}

/** Same path, two new file ids (no base): adopt an equal hash, else copy the remote. */
export function decideSamePathNewFile(localHash: string, remoteHash: string): "adopt-remote-id" | "conflict-copy" {
  if (typeof localHash !== "string" || typeof remoteHash !== "string") throw new EngineError("bad_hash");
  return localHash === remoteHash ? "adopt-remote-id" : "conflict-copy";
}
