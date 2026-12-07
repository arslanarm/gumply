/**
 * C3 commands on the shared dev-only sync bridge. The renderer gets public
 * state and the one-time recovery words; keys and tokens stay in the main
 * process. Link commands are added by C5 on the same dispatcher.
 */
import type { SyncCommandHandler } from "../sync-bridge.js";
import type { SyncSetup } from "./setup.js";
import type { SyncState } from "./types.js";

export function createC3Handlers(deps: { setup: SyncSetup; publish: (state: SyncState) => void }): Record<string, SyncCommandHandler> {
  const state = async () => {
    const next = await deps.setup.state();
    deps.publish(next);
    return next;
  };

  return {
    "sync.state": () => deps.setup.state(),
    "sync.signIn": async () => {
      const next = await deps.setup.signIn();
      deps.publish(next);
      return next;
    },
    "sync.signOut": async () => {
      const next = await deps.setup.signOut();
      deps.publish(next);
      return next;
    },
    "sync.setup": async () => {
      const result = await deps.setup.setup();
      deps.publish(result.state);
      // The words are returned once, for the setup screen only; never published.
      return result;
    },
    "sync.confirmWords": async (args) => {
      const { words } = args as { words: [string, string] };
      const next = await deps.setup.confirmRecovery(words);
      deps.publish(next);
      return next;
    },
    "sync.listDevices": () => deps.setup.devices(),
    "sync.ensureDevice": async () => {
      const next = await deps.setup.ensureDeviceForAccount();
      deps.publish(next);
      return next;
    },
    "sync.revokeDevice": async (args) => {
      const { deviceId } = args as { deviceId: string };
      await deps.setup.revoke(deviceId);
      await state();
      return { ok: true };
    },
  };
}
