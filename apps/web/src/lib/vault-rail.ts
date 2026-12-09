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

/** The first character shown on the rail; the same rule as the desktop helper. */
export function vaultRailInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : "•";
}

/** The Nth vault (0-based) by Ctrl/Cmd+Alt+1…9; main resolves the index atomically. */
export async function switchVaultAt(index: number): Promise<boolean> {
  await vaultRailCommand("vault.switchIndex", { index });
  return true;
}
