/**
 * The vault-store port the engine needs (E5), defined without importing the
 * concrete `VaultStore` from `apps/server` so the engine package stays free of
 * app dependencies. The desktop's `VaultStore` satisfies `EngineVaultStore`
 * structurally; `createVaultStoreSyncPort` adapts it to `SyncVaultPort`.
 */
import type { SyncVaultPort, TrashRequest, WriteFromFileRequest, WriteRequest } from "./apply.js";
import type { FileKind } from "./types.js";

export interface EngineVaultStore {
  /** SHA-256 (lowercase hex) of plaintext bytes, as the store computes it. */
  contentHash(bytes: Uint8Array): string;
  /** True when the bytes at `relPath` are Gumply's own last write for an action. */
  isGumplysBytes(relPath: string, hash: string, action: "replace" | "move"): boolean;
  syncExists(path: string): Promise<boolean>;
  syncWrite(input: WriteRequest): Promise<void>;
  syncWriteFromFile(input: WriteFromFileRequest): Promise<void>;
  syncMove(from: string, to: string, event: "rename" | "move"): Promise<void>;
  /**
   * #kzkvfbg7: in the store's queue, read the file and write what `next` gives for its bytes (null:
   * leave it). Nothing else of the store's writes the file in between.
   */
  syncRewrite(path: string, kind: FileKind, next: (bytes: Uint8Array) => Uint8Array | null): Promise<void>;
  syncTrash(input: TrashRequest): Promise<void>;
  syncTrashWrite(input: { to: string; bytes: Uint8Array; fileId: string; client: string }): Promise<void>;
  syncRemoveTrash(path: string): Promise<void>;
  syncRemove(path: string): Promise<void>;
  syncMkdir(path: string): Promise<void>;
  syncRmdir(path: string): Promise<void>;
  syncWriteConflictCopy(path: string, bytes: Uint8Array): Promise<void>;
  syncWriteConflictBackup(path: string, kind: FileKind, bytes: Uint8Array, now?: Date): Promise<string>;
  /** #rf6fcmj9: renames and moves made through the store since a round took them (old → new path). */
  syncStoreMoves?(): ReadonlyMap<string, string>;
  /** #rf6fcmj9: the round is done with these hints (used, or not to be trusted). */
  syncForgetStoreMoves?(done: Iterable<readonly [string, string]>): void;
}

export function createVaultStoreSyncPort(store: EngineVaultStore): SyncVaultPort {
  return {
    exists: (path) => store.syncExists(path),
    write: (request) => store.syncWrite(request),
    writeFromFile: (request) => store.syncWriteFromFile(request),
    move: (from, to, event) => store.syncMove(from, to, event),
    trash: (request) => store.syncTrash(request),
    trashWrite: (request) => store.syncTrashWrite(request),
    trashRemove: (path) => store.syncRemoveTrash(path),
    remove: (path) => store.syncRemove(path),
    mkdir: (path) => store.syncMkdir(path),
    rmdir: (path) => store.syncRmdir(path),
    writeConflictCopy: (path, bytes) => store.syncWriteConflictCopy(path, bytes),
    writeConflictCopyFromFile: (path, sourcePath) =>
      store.syncWriteFromFile({ path, sourcePath, kind: "file", history: "none", client: "sync" }),
    writeConflictBackup: (path, kind, bytes, now) => store.syncWriteConflictBackup(path, kind, bytes, now),
  };
}
