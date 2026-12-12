/**
 * The executor (`spec/sync-manifest` §7.4): turns E2's `Decision` plus the
 * E3/E4 merge result into writes to the vault. It never touches the file
 * system itself; every write, move, Trash entry and History version goes
 * through `SyncVaultPort`, which E7 binds to the vault store's byte-safe
 * writers: `writePage`/`saveBoardRecord`/`writeBaseFile` (atomic temp + rename),
 * `markOwnWrite` (`apps/server/src/vault-store.ts:1658`) so the watcher does
 * not treat it as an outside edit, `saveVersion`, the Trash path and
 * `appendDeleteLog`.
 */
import type { Decision, BaseVersion, LocalVersion } from "./decide.js";
import { isTrashPath } from "./decide.js";
import type { FileKind, ManifestEntry } from "./types.js";
import { conflictCopyName } from "./conflict-copy.js";

const encoder = new TextEncoder();

/** The History a write must keep (page, board and base only; §7.4). */
export type HistoryMode = "none" | "sync-before" | "sync-new" | "merge";

export interface WriteRequest {
  path: string;
  bytes: Uint8Array;
  kind: FileKind;
  /** `sync-before`: old bytes before-sync, then the new `sync` version. */
  history: HistoryMode;
  /** The author device's name on `sync`/`merge` versions. */
  client: string;
}

/** E9b: write bytes already staged in a temp file onto the target, atomically. */
export interface WriteFromFileRequest {
  path: string;
  /** A fully written temp file; the store renames it onto `path`. */
  sourcePath: string;
  kind: FileKind;
  history: HistoryMode;
  client: string;
}

export interface TrashRequest {
  from: string;
  to: string;
  fileId: string;
  /** The deleting device's name, for History's `sync` versions. */
  client: string;
  /** The delete log's source (§13/D52); always `sync` here. */
  source: "sync";
}

/** The vault store's byte-safe writers (E7 supplies the implementation). */
export interface SyncVaultPort {
  exists(path: string): Promise<boolean>;
  write(request: WriteRequest): Promise<void>;
  /** E9b: rename a staged temp file onto the target through the store's writers. */
  writeFromFile(request: WriteFromFileRequest): Promise<void>;
  /** A rename (same folder) or move; the History folder follows the id. */
  move(from: string, to: string, event: "rename" | "move"): Promise<void>;
  /** A delete into `.trash/`: the Trash entry, History `trash`, and the delete log. */
  trash(request: TrashRequest): Promise<void>;
  /** Write bytes into a new Trash entry (E7e outside deletes). */
  trashWrite(request: { to: string; bytes: Uint8Array; fileId: string; client: string }): Promise<void>;
  remove(path: string): Promise<void>;
  /** W2c: undo a Trash entry this device just wrote after a stopped round. */
  trashRemove?(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  /** Write a conflict copy's bytes; it gets no History. */
  writeConflictCopy(path: string, bytes: Uint8Array): Promise<void>;
  /** E9b: a large attachment's conflict copy, written from the staged temp. */
  writeConflictCopyFromFile?(path: string, sourcePath: string): Promise<void>;
  /** `.gumply/conflicts/` with the store's existing naming, from the file's path. */
  writeConflictBackup(path: string, kind: FileKind, bytes: Uint8Array, now: Date): Promise<string>;
}

export interface ApplyInput {
  fileId: string;
  local: LocalVersion | null;
  base?: BaseVersion | null;
  remote?: ManifestEntry | null;
  /** R's bytes (download, fast-forward, restore, conflict copy). */
  remoteBytes?: Uint8Array;
  /** E9b: R's decrypted bytes staged in a temp file (a large attachment). */
  remoteFilePath?: string;
  /** The merged bytes when E3/E4 succeeded. Absent means the merge failed. */
  mergedBytes?: Uint8Array;
  /** L's exact bytes for a `.gumply/conflicts/` backup. */
  localBytes?: Uint8Array;
  /** The author device's name, used for History, copies and the came-back note. */
  remoteDeviceName: string;
  now?: Date;
  /**
   * A conflict copy of this page that already holds R's bytes (here, on the server, or written earlier
   * this round). A copy that would hold them too is not written (#md2pi5xe).
   */
  sameCopy?: string;
}

export interface SyncNote {
  kind: "came-back";
  fileId: string;
  path: string;
  device: string;
}

export interface ApplyResult {
  /** The write/move succeeded; the caller may record R as the base (E7). */
  recordBase: boolean;
  wrote?: string;
  trash?: string;
  conflictCopy?: string;
  /** The copy was not written: this existing copy already holds the same bytes. */
  sameCopy?: string;
  backup?: string;
  note?: SyncNote;
}

const TEXT_HISTORY: readonly FileKind[] = ["page", "board", "base"];

function historyFor(kind: FileKind, mode: HistoryMode): HistoryMode {
  return TEXT_HISTORY.includes(kind) ? mode : "none";
}

function folderOf(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}

function bytesOf(bytes: Uint8Array | undefined): Uint8Array {
  if (!bytes) throw new Error("sync_apply_missing_bytes");
  return bytes;
}

function entryOf(remote: ManifestEntry | null | undefined): ManifestEntry {
  if (!remote) throw new Error("sync_apply_missing_remote");
  return remote;
}

async function writeIncoming(
  vault: SyncVaultPort,
  path: string,
  bytes: Uint8Array,
  kind: FileKind,
  mode: HistoryMode,
  client: string,
): Promise<ApplyResult> {
  await vault.write({ path, bytes, kind, history: historyFor(kind, mode), client });
  return { recordBase: true, wrote: path };
}

async function writeIncomingFromFile(
  vault: SyncVaultPort,
  path: string,
  sourcePath: string,
  kind: FileKind,
  mode: HistoryMode,
  client: string,
): Promise<ApplyResult> {
  await vault.writeFromFile({ path, sourcePath, kind, history: historyFor(kind, mode), client });
  return { recordBase: true, wrote: path };
}

async function conflictCopy(
  vault: SyncVaultPort,
  localPath: string,
  bytes: Uint8Array | undefined,
  deviceName: string,
  now: Date,
  sourcePath?: string,
): Promise<ApplyResult> {
  const taken: string[] = [];
  let path = conflictCopyName(localPath, deviceName, now, taken);
  while (await vault.exists(path)) {
    taken.push(path.slice(path.lastIndexOf("/") + 1));
    path = conflictCopyName(localPath, deviceName, now, taken);
  }
  if (sourcePath && vault.writeConflictCopyFromFile) await vault.writeConflictCopyFromFile(path, sourcePath);
  else await vault.writeConflictCopy(path, bytesOf(bytes));
  return { recordBase: true, conflictCopy: path };
}

export async function applyDecision(
  vault: SyncVaultPort,
  decision: Decision,
  input: ApplyInput,
): Promise<ApplyResult> {
  const now = input.now ?? new Date();
  const device = input.remoteDeviceName;
  /** In-place actions keep the observed spelling; a new file uses the NFC path. */
  const inPlace = (remotePath: string): string =>
    input.local && input.local.path.normalize("NFC") === remotePath.normalize("NFC") ? input.local.path : remotePath;
  /**
   * New bytes go into the file where it is now. When the other side renamed it, the round has moved
   * it already; when it was renamed here, the server's path is its old name (#be38en24).
   */
  const ownFile = (remotePath: string): string =>
    input.local && !isTrashPath(input.local.path) && !isTrashPath(remotePath) ? input.local.path : inPlace(remotePath);

  switch (decision.action) {
    case "record-base":
      return { recordBase: true };

    case "download": {
      const remote = entryOf(decision.remote);
      if (input.remoteFilePath) {
        return writeIncomingFromFile(vault, remote.path, input.remoteFilePath, remote.kind, "sync-new", device);
      }
      return writeIncoming(vault, remote.path, bytesOf(input.remoteBytes), remote.kind, "sync-new", device);
    }

    case "fast-forward": {
      const remote = decision.remote;
      if (input.remoteFilePath) {
        return writeIncomingFromFile(vault, ownFile(remote.path), input.remoteFilePath, remote.kind, "sync-before", device);
      }
      return writeIncoming(vault, ownFile(remote.path), bytesOf(input.remoteBytes), remote.kind, "sync-before", device);
    }

    case "merge": {
      if (input.mergedBytes) {
        const path = input.local?.path ?? decision.remote.path;
        return writeIncoming(vault, path, input.mergedBytes, decision.remote.kind, "merge", device);
      }
      // §7.3's failure outcome: settings, ink and obsidian keep L's bytes in
      // .gumply/conflicts/ and take R; page, board and base get a copy of R.
      if (decision.remote.kind === "settings" || decision.remote.kind === "ink" || decision.remote.kind === "obsidian") {
        const backup = input.local && input.localBytes ? await vault.writeConflictBackup(decision.remote.path, decision.remote.kind, input.localBytes, now) : undefined;
        const written = await writeIncoming(vault, ownFile(decision.remote.path), bytesOf(input.remoteBytes), decision.remote.kind, "none", device);
        return backup ? { ...written, backup } : written;
      }
      if (input.sameCopy) return { recordBase: true, sameCopy: input.sameCopy };
      return conflictCopy(vault, input.local?.path ?? decision.remote.path, input.remoteBytes, device, now, input.remoteFilePath);
    }

    case "conflict-copy": {
      const local = input.local;
      if (!local) throw new Error("sync_apply_missing_local");
      if (input.sameCopy) return { recordBase: true, sameCopy: input.sameCopy };
      return conflictCopy(vault, local.path, input.remoteBytes, device, now, input.remoteFilePath);
    }

    case "remote-wins-keep-local": {
      const backup = input.local && input.localBytes ? await vault.writeConflictBackup(decision.remote.path, decision.remote.kind, input.localBytes, now) : undefined;
      const written = await writeIncoming(vault, ownFile(decision.remote.path), bytesOf(input.remoteBytes), decision.remote.kind, "none", device);
      return backup ? { ...written, backup } : written;
    }

    case "apply-move": {
      const local = input.local;
      if (!local) throw new Error("sync_apply_missing_local");
      const remote = decision.remote;
      if (isTrashPath(remote.path) && !isTrashPath(local.path)) {
        await vault.trash({ from: local.path, to: remote.path, fileId: remote.fileId, client: device, source: "sync" });
        return { recordBase: true, trash: remote.path };
      }
      await vault.move(local.path, remote.path, folderOf(local.path) === folderOf(remote.path) ? "rename" : "move");
      return { recordBase: true, wrote: remote.path };
    }

    case "move-to-remote": {
      const local = input.local;
      if (!local) throw new Error("sync_apply_missing_local");
      await vault.move(local.path, decision.remote.path, folderOf(local.path) === folderOf(decision.remote.path) ? "rename" : "move");
      return { recordBase: true, wrote: decision.remote.path };
    }

    case "apply-delete": {
      const local = input.local;
      if (!local) return { recordBase: true };
      if (decision.remote) {
        await vault.trash({ from: local.path, to: decision.remote.path, fileId: decision.remote.fileId, client: device, source: "sync" });
        return { recordBase: true, trash: decision.remote.path };
      }
      await vault.remove(local.path);
      return { recordBase: true };
    }

    case "restore-remote": {
      const remote = decision.remote;
      const result = input.remoteFilePath
        ? await writeIncomingFromFile(vault, remote.path, input.remoteFilePath, remote.kind, "sync-new", device)
        : await writeIncoming(vault, remote.path, bytesOf(input.remoteBytes), remote.kind, "sync-new", device);
      return {
        ...result,
        note: { kind: "came-back", fileId: input.fileId, path: remote.path, device },
      };
    }

    case "keep-local-new-id": {
      // The keeper's file never left, so the "came back from Trash" note
      // belongs to the deleting device (E7d, spec §7.1).
      return { recordBase: false };
    }

    case "upload":
    case "upload-move":
    case "upload-delete":
    case "upload-remove":
      return { recordBase: false };
  }
}

/** Encode text for a port call in tests and E7. */
export function syncBytes(text: string): Uint8Array {
  return encoder.encode(text);
}
