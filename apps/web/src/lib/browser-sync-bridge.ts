/**
 * B10b: `window.gumplySync` for the browser build, backed by the Engine
 * Worker. The existing Sync UI (U1–U7) then works unchanged; the page never
 * receives keys or tokens.
 */
import { onWorkerSyncState, workerCommand, workerTransportEnabled } from "../api/worker-transport.js";
import { activeVaultId, listVaults } from "./vaults.js";
import { isSharedComputer } from "./browser-auth-session.js";
import { liveEditingOn } from "./live-editing-setting.js";

const ROOT = "/vault";

const UNSUPPORTED = new Set(["sync.setup", "sync.confirmWords", "sync.recover", "sync.recovery.new", "sync.recovery.confirm", "sync.recovery.cancel", "sync.signIn", "sync.signOut", "sync.listDevices", "sync.ensureDevice", "sync.revokeDevice"]);

function rewriteRoot(name: string, args: unknown): unknown {
  if (!name.startsWith("sync.vault.")) return args;
  if (!args || typeof args !== "object") return { root: ROOT };
  // The Worker can't see the registry of vaults, so the new synced vault's name goes along.
  const vaultName = name === "sync.vault.turnOn" ? listVaults().find((vault) => vault.id === activeVaultId())?.name : undefined;
  return { ...(args as Record<string, unknown>), root: ROOT, ...(vaultName ? { name: vaultName } : {}) };
}

export function installBrowserSyncBridge(): void {
  if (!workerTransportEnabled() || isSharedComputer() || typeof window === "undefined") return;
  const existing = (window as { gumplySync?: unknown }).gumplySync;
  if (existing) return;
  (window as { gumplySync?: unknown }).gumplySync = {
    onState(callback: (state: unknown) => void) {
      return onWorkerSyncState(callback);
    },
    async command(name: string, args?: unknown) {
      if (UNSUPPORTED.has(name)) {
        return { ok: false, error: "unsupported_command" };
      }
      // #rhvuk939: turned off in this browser: the page stays a normal page.
      if (name === "sync.live.open" && !liveEditingOn()) {
        return { ok: false, error: "not_live" };
      }
      try {
        const result = await workerCommand(name, rewriteRoot(name, args));
        return { ok: true, result };
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const refused = (error as { refused?: unknown }).refused === true;
        return { ok: false, error: typeof code === "string" ? code : "sync_command_failed", ...(refused ? { refused: true } : {}) };
      }
    },
  };
}
