/**
 * C3 commands on the shared dev-only sync bridge. The renderer gets public
 * state and the one-time recovery words; keys and tokens stay in the main
 * process. Link commands are added by C5 on the same dispatcher.
 */
import type { SyncCommandHandler } from "../sync-bridge.js";
import type { SyncSetup } from "./setup.js";
import type { SyncEngineHost } from "./engine-host.js";
import type { SyncState } from "./types.js";

export function createC3Handlers(deps: { setup: SyncSetup; publish: (state: SyncState) => void; host?: SyncEngineHost; currentRoot?: () => string | null }): Record<string, SyncCommandHandler> {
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
    "sync.brake.review": async () => {
      const root = deps.currentRoot?.() ?? null;
      const binding = root && deps.host ? await deps.host.bindingFor(root) : undefined;
      return binding && deps.host ? deps.host.state(binding.vaultId) ?? null : null;
    },
    "sync.brake.continue": () => withBinding((binding) => deps.host!.continueBrake(binding)),
    "sync.brake.stop": () => withBinding((binding) => deps.host!.stop(binding)),
    "sync.resume": () => withBinding((binding) => deps.host!.resume(binding)),
    "sync.vault.turnOff": () => withBinding((binding) => deps.host!.turnOff(binding)),
  };

  async function withBinding(action: (binding: NonNullable<Awaited<ReturnType<SyncEngineHost["bindingFor"]>>>) => Promise<void>): Promise<{ ok: true }> {
    const root = deps.currentRoot?.() ?? null;
    const binding = root && deps.host ? await deps.host.bindingFor(root) : undefined;
    if (!binding || !deps.host) throw Object.assign(new Error("not_ready"), { code: "not_ready" });
    await action(binding);
    return { ok: true };
  }
}
