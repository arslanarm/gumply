/**
 * Dev-only sync preload (C5/C3). Loaded only when sync dev mode is on. It exposes
 * state events and a fixed command channel; no keys, tokens, nonces or ciphertext.
 */
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("gumplySync", {
  onState(callback: (state: unknown) => void): () => void {
    const listener = (_event: unknown, state: unknown) => callback(state);
    ipcRenderer.on("gumply-sync:state", listener);
    return () => ipcRenderer.removeListener("gumply-sync:state", listener);
  },
  command(name: string, args?: unknown): Promise<unknown> {
    return ipcRenderer.invoke("gumply-sync:command", name, args);
  },
});
