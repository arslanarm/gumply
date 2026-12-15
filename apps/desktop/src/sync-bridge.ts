/** Electron wiring for the dev-only sync bridge. Pure validation lives in sync-bridge-core. */
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { isTrustedSyncSender, syncBadCommandLog, syncCommandFailureLog, validateSyncCommand } from "./sync-bridge-core.js";

export type SyncCommandHandler = (args: Record<string, unknown>) => Promise<unknown> | unknown;

export interface SyncBridgeOptions {
  /** Current app origin (the in-process server's origin), or null before it exists. */
  appOrigin: () => string | null;
  handlers: Partial<Record<string, SyncCommandHandler>>;
  log: (code: string) => void;
}

export function installSyncBridge(options: SyncBridgeOptions): void {
  ipcMain.handle("gumply-sync:command", async (event: IpcMainInvokeEvent, name: unknown, args: unknown) => {
    const trusted = isTrustedSyncSender({
      senderFrame: event.senderFrame as unknown as { url: string } | null,
      mainFrame: event.sender.mainFrame as unknown as { url: string },
      allowedOrigin: options.appOrigin(),
    });
    if (!trusted) {
      options.log("sync_bridge_refused");
      return { error: "refused" };
    }
    let parsed;
    try {
      parsed = validateSyncCommand(name, args);
    } catch {
      options.log(syncBadCommandLog(name));
      return { error: "bad_command" };
    }
    const handler = options.handlers[parsed.command];
    if (!handler) return { error: "not_ready" };
    try {
      return { ok: true, result: await handler(parsed.args as Record<string, unknown>) };
    } catch (error) {
      options.log(syncCommandFailureLog(parsed.command, error));
      const code = (error as { code?: unknown } | undefined)?.code;
      const vaultId = (error as { vaultId?: unknown } | undefined)?.vaultId;
      const refused = (error as { refused?: unknown } | undefined)?.refused === true;
      return { error: typeof code === "string" ? code : "failed", ...(refused ? { refused: true } : {}), ...(typeof vaultId === "string" ? { vaultId } : {}) };
    }
  });
}

/** Push public link state to one window. Never keys, tokens, nonces or ciphertext. */
export function publishSyncState(window: BrowserWindow, state: unknown): void {
  if (!window.isDestroyed()) window.webContents.send("gumply-sync:state", state);
}
