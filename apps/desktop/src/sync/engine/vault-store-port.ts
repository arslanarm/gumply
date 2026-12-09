/** E5's `SyncVaultPort` bound to the in-process `VaultStore` (no raw fs here). */
import type { VaultStore } from "../../../../server/src/vault-store.js";
import type { SyncVaultPort } from "./apply.js";

export function createVaultStoreSyncPort(store: VaultStore): SyncVaultPort {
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
