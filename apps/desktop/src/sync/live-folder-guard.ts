/**
 * #a5zrq658: the live bridge checks the folder id only when it starts. A folder replaced while a
 * page is open is found by the next round, which ends in `folder_replaced`; from then on live
 * frames must not reach the new folder's pages, so that state closes the bridge.
 */
import { FOLDER_REPLACED } from "./engine/folder-id.js";

export interface LiveFolderGuard {
  /** The bridge now open, and the vault it serves. */
  opened(vaultId: string): void;
  /** The bridge closed for any other reason. */
  closed(): void;
  /** Every host state goes through here. */
  onState(state: { vaultId: string; error?: string }): void;
}

export function createLiveFolderGuard(close: () => void): LiveFolderGuard {
  let open: string | null = null;
  return {
    opened(vaultId) {
      open = vaultId;
    },
    closed() {
      open = null;
    },
    onState(state) {
      if (open === null || state.vaultId !== open || state.error !== FOLDER_REPLACED) return;
      open = null;
      close();
    },
  };
}
