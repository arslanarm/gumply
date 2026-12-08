/** W3: the vault-open trigger for the long-lived engine host. */
import type { SyncEngineHost } from "./engine-host.js";
import { closeWithBound } from "./quit.js";

export async function runOpenVaultRound(deps: {
  ready: Promise<void> | null;
  host: () => SyncEngineHost | null;
  openPath: () => string | null;
  log: (code: string) => void;
}): Promise<void> {
  await deps.ready;
  const host = deps.host();
  const open = deps.openPath();
  if (!host || !open) return;
  const binding = await host.bindingFor(open).catch(() => undefined);
  if (!binding) return;
  host.open(binding);
  await host.run(binding).catch((error: unknown) => deps.log(`sync-host: ${String((error as { code?: unknown })?.code ?? "failed")}`));
}

/** Close the old vault's binding before a switch; the long-lived host stays. */
export async function closeOldVault(host: SyncEngineHost, root: string): Promise<void> {
  const binding = await host.bindingFor(root).catch(() => undefined);
  if (binding) await host.close(binding).catch(() => undefined);
}

/** A switch closes the old binding with the quit bound and keeps the host. */
export function closeOpenBinding(host: SyncEngineHost, root: string, log: (code: string) => void, ms = 5000): Promise<void> {
  return closeWithBound(() => closeOldVault(host, root), log, ms);
}
