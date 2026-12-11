/**
 * The desktop window's fixed bridges (#5iyfksze, C5/C3). Context-isolated and
 * sandboxed; no keys, tokens, nonces or ciphertext cross either channel.
 *
 * - `gumplyVaults`: the vault rail's list, switching and menu actions.
 * - `gumplySync`: only when the sync dev bridge was enabled for this launch.
 */
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("gumplyVaults", {
  onChanged(callback: (payload: unknown) => void): () => void {
    const listener = (_event: unknown, payload: unknown) => callback(payload);
    ipcRenderer.on("gumply-vaults:changed", listener);
    return () => ipcRenderer.removeListener("gumply-vaults:changed", listener);
  },
  command(name: string, args?: unknown): Promise<unknown> {
    return ipcRenderer.invoke("gumply-vaults:command", name, args);
  },
});

if (process.argv.includes("--gumply-sync-bridge")) {
  contextBridge.exposeInMainWorld("gumplySync", {
    onState(callback: (state: unknown) => void): () => void {
      const listener = (_event: unknown, state: unknown) => callback(state);
      ipcRenderer.on("gumply-sync:state", listener);
      return () => ipcRenderer.removeListener("gumply-sync:state", listener);
    },
    command(name: string, args?: unknown): Promise<unknown> {
      return ipcRenderer.invoke("gumply-sync:command", name, args);
    },
    onPageUpdated(callback: (info: { id: string; updated: string }) => void): () => void {
      const listener = (_event: unknown, info: { id: string; updated: string }) => callback(info);
      ipcRenderer.on("gumply-sync:page-updated", listener);
      return () => ipcRenderer.removeListener("gumply-sync:page-updated", listener);
    },
  });
}
