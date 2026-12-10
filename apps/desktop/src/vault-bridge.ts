/** Electron wiring for the desktop vault rail (#5iyfksze). */
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { isTrustedSyncSender } from "./sync-bridge-core.js";
import { validateVaultRailCommand, type VaultRailCommand } from "./vault-bridge-core.js";

export type VaultRailHandler = (args: Record<string, unknown>) => Promise<unknown> | unknown;

export interface VaultBridgeOptions {
  appOrigin: () => string | null;
  handlers: Partial<Record<VaultRailCommand, VaultRailHandler>>;
  log: (code: string) => void;
}

export function installVaultBridge(options: VaultBridgeOptions): void {
  ipcMain.handle("gumply-vaults:command", async (event: IpcMainInvokeEvent, name: unknown, args: unknown) => {
    const trusted = isTrustedSyncSender({
      senderFrame: event.senderFrame as unknown as { url: string } | null,
      mainFrame: event.sender.mainFrame as unknown as { url: string },
      allowedOrigin: options.appOrigin(),
    });
    if (!trusted) {
      options.log("vault_bridge_refused");
      return { error: "refused" };
    }
    let parsed;
    try {
      parsed = validateVaultRailCommand(name, args);
    } catch {
      options.log("vault_bridge_bad_command");
      return { error: "bad_command" };
    }
    const handler = options.handlers[parsed.command];
    if (!handler) return { error: "not_ready" };
    try {
      return { ok: true, result: await handler(parsed.args as Record<string, unknown>) };
    } catch (error) {
      const code = (error as { code?: unknown } | undefined)?.code;
      return { error: typeof code === "string" ? code : "failed" };
    }
  });
}
