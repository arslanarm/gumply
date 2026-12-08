/** W3: sync may only write through the server's own store for the open vault. */
import type { VaultStore } from "../../../server/src/vault-store.js";

export interface StoreServer {
  store: VaultStore;
}

export function openVaultStore(getServer: () => StoreServer | null, getVaultPath: () => string | null): (folder: string) => VaultStore {
  return (folder) => {
    const server = getServer();
    const open = getVaultPath();
    if (!server || !open || folder !== open) {
      throw Object.assign(new Error("vault_not_open"), { code: "vault_not_open" });
    }
    return server.store;
  };
}
