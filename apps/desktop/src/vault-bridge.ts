/** Electron wiring for the desktop vault rail (#5iyfksze). */
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { isTrustedSyncSender } from "./sync-bridge-core.js";
import { validateVaultRailCommand, vaultBridgeRejection, type VaultRailCommand } from "./vault-bridge-core.js";

export type VaultRailHandler = (args: Record<string, unknown>) => Promise<unknown> | unknown;

export interface VaultBridgeOptions {
  appOrigin: () => string | null;
  /** True while a vault switch runs, so an old page gets "switching", not "refused". */
  isSwitching?: () => boolean;
  /** The origin of the vault just closed, still shown by the page during a switch. */
  closedOrigin?: () => string | null;
  handlers: Partial<Record<VaultRailCommand, VaultRailHandler>>;
  log: (code: string) => void;
}

export function installVaultBridge(options: VaultBridgeOptions): void {
  ipcMain.handle("gumply-vaults:command", async (event: IpcMainInvokeEvent, name: unknown, args: unknown) => {
    const senderFrame = event.senderFrame as unknown as { url: string } | null;
    const mainFrame = event.sender.mainFrame as unknown as { url: string };
    const trusted = isTrustedSyncSender({ senderFrame, mainFrame, allowedOrigin: options.appOrigin() });
    const rejection = vaultBridgeRejection({
      trusted,
      senderFrame,
      mainFrame,
      switching: options.isSwitching?.() ?? false,
      closedOrigin: options.closedOrigin?.() ?? null,
    });
    if (rejection) {
      options.log(rejection === "switching" ? "vault_bridge_switching" : "vault_bridge_refused");
      return { error: rejection };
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
