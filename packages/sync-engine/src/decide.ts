/**
 * Per-file decisions (`spec/sync-manifest` §7.1, §7.2). Pure: hashes and
 * paths only, never mtimes. Returns the actions the caller executes (E5–E7).
 * A file's path may change without its bytes changing (a rename, or a delete
 * into `.trash/<id>/`).
 */
import { EngineError, type FileKind, type ManifestEntry } from "./types.js";

export interface BaseVersion {
  hash: string;
  path: string;
}

export interface LocalVersion {
  hash: string;
  path: string;
  kind: FileKind;
}

export type Decision =
  | { action: "upload"; base: string | null; path?: string }
  | { action: "upload-move"; base: BaseVersion; path: string }
  | { action: "apply-move"; remote: ManifestEntry }
  | { action: "fast-forward"; remote: ManifestEntry }
  | { action: "record-base" }
  | { action: "merge"; remote: ManifestEntry }
  | { action: "conflict-copy"; remote: ManifestEntry }
  | { action: "remote-wins-keep-local"; remote: ManifestEntry }
  | { action: "upload-delete"; base: BaseVersion }
  | { action: "restore-remote"; remote: ManifestEntry }
  | { action: "apply-delete"; remote: ManifestEntry | null }
  | { action: "keep-local-new-id"; local: LocalVersion }
  | { action: "download"; remote: ManifestEntry }
  | { action: "move-to-remote"; remote: ManifestEntry }
  | { action: "upload-remove"; fileId: string };

export interface DecideInput {
  fileId: string;
  /** B: the last agreed version (hash and path), or null for a new file. */
  base: BaseVersion | null;
  /** L: the local file now, or null when absent. */
  local: LocalVersion | null;
  /** R: the remote manifest entry at this file id, or null when absent. */
  remote: ManifestEntry | null;
  /** A long-absent device may not merge (§7.2). */
  longAbsent?: boolean;
}

/** A path inside the vault's trash is a delete (§6.4). */
export function isTrashPath(path: string): boolean {
  return path === ".trash" || path.startsWith(".trash/");
}

/** §6.3: Unicode form alone is not a path change; case still differs. */
export function samePath(left: string, right: string): boolean {
  return left.normalize("NFC") === right.normalize("NFC");
}

export function decide(input: DecideInput): Decision[] {
  if (!input.fileId) throw new EngineError("bad_file_id");
  const { base: b, local: l, remote: r } = input;

  // Both absent: the manifest no longer has the id (another device already
  // removed it); a remove here would name an unknown file and poison the log.
  if (!l && !r) return [];

  // A file never synced before has no base: upload/download, never the
  // edit-beats-delete note.
  if (b === null) {
    if (l && !r) return [{ action: "upload", base: null }];
    if (!l && r) return [{ action: "download", remote: r }];
    // Both sides created this id: equal bytes mean nothing to do; a different
    // path/bytes is decided by the same-path helper at the caller.
    if (l && r) return l.hash === r.hash && samePath(l.path, r.path) ? [{ action: "record-base" }] : [{ action: "conflict-copy", remote: r }];
    return [];
  }

  const localEdited = l ? l.hash !== b.hash : false;
  const remoteEdited = r ? r.hash !== b.hash : false;
  const localMoved = l ? !samePath(l.path, b.path) : false;
  const remoteMoved = r ? !samePath(r.path, b.path) : false;

  // R absent means a remove (gone for good). The local copy survives unless
  // it is itself inside Trash; the vault must never lose its only live copy.
  if (!r && l) {
    if (isTrashPath(l.path) && !localEdited) return [{ action: "apply-delete", remote: null }];
    return [{ action: "keep-local-new-id", local: l }];
  }

  // Local absent: a remote restore (or edit) beats a local permanent delete;
  // otherwise a local permanent delete inside Trash spreads as a remove.
  if (!l && r) {
    if (b && isTrashPath(b.path)) {
      if (!isTrashPath(r.path) || remoteEdited) return [{ action: "restore-remote", remote: r }];
      return [{ action: "upload-remove", fileId: input.fileId }];
    }
    if (isTrashPath(r.path)) return [{ action: "apply-delete", remote: r }];
    // A remote edit beats the local delete, even if it also renamed.
    if (remoteEdited) return [{ action: "restore-remote", remote: r }];
    // Delete beats a rename-only remote change.
    return [{ action: "upload-delete", base: b }];
  }

  if (!l || !r) return [];

  // A remote delete into trash beats nothing: a local edit comes back.
  if (isTrashPath(r.path) && !isTrashPath(b.path)) {
    return localEdited ? [{ action: "keep-local-new-id", local: l }] : [{ action: "apply-move", remote: r }];
  }
  // A local delete into trash is uploaded as a move, unless the other side
  // edited the file: an edit beats that delete.
  if (isTrashPath(l.path) && !isTrashPath(b.path) && !localEdited) {
    if (remoteEdited) return [{ action: "restore-remote", remote: r }];
    return [{ action: "upload-move", base: b, path: l.path }];
  }

  if (localEdited && remoteEdited) {
    if (l.hash === r.hash) {
      if (samePath(l.path, r.path)) return [{ action: "record-base" }];
      // The same edit, and only this side renamed it: the rename stays. Another case
      // alone isn't one: a link leaves that difference, and the server's spelling wins.
      const otherCase = l.path.normalize("NFC").toLowerCase() === r.path.normalize("NFC").toLowerCase();
      if (!remoteMoved && !otherCase && !isTrashPath(l.path)) return [{ action: "record-base" }, { action: "upload-move", base: { hash: r.hash, path: r.path }, path: l.path }];
      return [{ action: "move-to-remote", remote: r }];
    }
    if (l.kind === "obsidian" || r.kind === "obsidian") {
      return [{ action: "remote-wins-keep-local", remote: r }];
    }
    if (input.longAbsent || l.kind === "file" || r.kind === "file") return [{ action: "conflict-copy", remote: r }];
    return [{ action: "merge", remote: r }];
  }

  if (localEdited) {
    // An edit plus a remote rename: upload the edit at the remote path.
    if (remoteMoved) return [{ action: "upload", base: b.hash, path: r.path }];
    return [{ action: "upload", base: b.hash }];
  }

  if (remoteEdited) {
    // A remote edit plus a local rename: apply the bytes and keep the rename.
    if (localMoved && !remoteMoved) {
      return [
        { action: "fast-forward", remote: r },
        { action: "upload-move", base: { hash: r.hash, path: r.path }, path: l.path },
      ];
    }
    return [{ action: "fast-forward", remote: r }];
  }

  // Path-only changes.
  if (localMoved && remoteMoved) {
    return samePath(l.path, r.path) ? [{ action: "record-base" }] : [{ action: "move-to-remote", remote: r }];
  }
  if (localMoved) return [{ action: "upload-move", base: b, path: l.path }];
  if (remoteMoved) return [{ action: "apply-move", remote: r }];
  return [];
}

/** Same path, two new file ids (no base): adopt an equal hash, else copy the remote. */
export function decideSamePathNewFile(localHash: string, remoteHash: string): "adopt-remote-id" | "conflict-copy" {
  if (typeof localHash !== "string" || typeof remoteHash !== "string") throw new EngineError("bad_hash");
  return localHash === remoteHash ? "adopt-remote-id" : "conflict-copy";
}
