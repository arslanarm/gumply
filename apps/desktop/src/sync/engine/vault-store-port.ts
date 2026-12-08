/** E5's `SyncVaultPort` bound to the in-process `VaultStore` (no raw fs here). */
import type { VaultStore } from "../../../../server/src/vault-store.js";
import type { SyncVaultPort } from "./apply.js";

export function createVaultStoreSyncPort(store: VaultStore): SyncVaultPort {
  return {
    exists: (path) => store.syncExists(path),
    write: (request) => store.syncWrite(request),
    move: (from, to, event) => store.syncMove(from, to, event),
    trash: (request) => store.syncTrash(request),
    remove: (path) => store.syncRemove(path),
    writeConflictCopy: (path, bytes) => store.syncWriteConflictCopy(path, bytes),
    writeConflictBackup: (fileId, kind, bytes, now) => store.syncWriteConflictBackup(fileId, kind, bytes, now),
  };
}
