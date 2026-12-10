/** The desktop vault rail's renderer types and bridge calls (#5iyfksze). */
export type VaultRailStatus = "synced" | "syncing" | "attention" | "off";

export interface VaultRailEntry {
  path: string;
  name: string;
  current: boolean;
  status: VaultRailStatus;
}

export interface VaultRailBridge {
  onChanged(callback: (payload: { vaults: VaultRailEntry[] }) => void): () => void;
  command(name: string, args?: unknown): Promise<{ ok?: boolean; result?: { vaults: VaultRailEntry[] }; error?: string }>;
}

declare global {
  interface Window {
    gumplyVaults?: VaultRailBridge;
  }
}

export function vaultRailBridge(): VaultRailBridge | null {
  return typeof window === "undefined" ? null : (window.gumplyVaults ?? null);
}

export async function vaultRailCommand<T = { vaults: VaultRailEntry[] }>(name: string, args?: unknown): Promise<T> {
  const bridge = vaultRailBridge();
  if (!bridge) throw new Error("vault_rail_unavailable");
  const response = await bridge.command(name, args);
  if (!response.ok) throw Object.assign(new Error(response.error ?? "vault_rail_failed"), { code: response.error });
  return response.result as T;
}

/** The path of the vault the rail shows as current, if any. */
export function currentRailVault(vaults: readonly VaultRailEntry[]): string | null {
  return vaults.find((vault) => vault.current)?.path ?? null;
}

/**
 * #u2cjtuku: the rail's "Opening…" marker after a switch update. The generic
 * marker (`""` — the switch was started from the menu or Open recent) clears
 * once the update still shows the vault that was open before: the switch ended
 * without a window reload (for example the user chose "keep editing" in the
 * unsaved-changes confirm). A specific vault path stays until the page reloads.
 */
export function settleOpening(opening: string | null, beforeCurrent: string | null, vaults: readonly VaultRailEntry[]): string | null {
  if (opening !== "") return opening;
  return beforeCurrent !== null && currentRailVault(vaults) === beforeCurrent ? null : opening;
}

/** The first character shown on the rail; the same rule as the desktop helper. */
export function vaultRailInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : "•";
}

