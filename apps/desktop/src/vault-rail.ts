/**
 * Pure helpers for the desktop vault rail (#5iyfksze): what one entry shows,
 * how drag-reorder is validated, and how a sync state becomes the rail's dot.
 * No Electron import, so it is unit-tested directly.
 */
import { basename, resolve } from "node:path";

/** What the rail's status dot says for one vault. */
export type VaultRailStatus = "synced" | "syncing" | "attention" | "off";

export interface VaultRailEntry {
  /** The vault folder, as the desktop knows it. */
  path: string;
  /** The folder's own name, for the tooltip (the list is one rail, not the sidebar tree). */
  name: string;
  current: boolean;
  status: VaultRailStatus;
}

/** The folder name, or the whole path when it has no last segment. */
export function vaultRailName(path: string): string {
  const name = basename(resolve(path));
  return name || resolve(path);
}

/** The one glyph on the rail: the first character of the name, upper-cased. */
export function vaultRailInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : "•";
}

/** The same folder compares equal however it was spelled (`..`, trailing slash). */
export function sameVaultPath(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

/**
 * A drag result is only accepted when it is a full permutation of the current
 * list; anything else (a stale drag, a foreign path, duplicates) is ignored.
 */
export function reorderRecentVaults(recents: readonly string[], order: readonly string[]): string[] {
  if (order.length !== recents.length || new Set(order).size !== order.length) return [...recents];
  const current = new Set(recents.map((path) => resolve(path)));
  if (!order.every((path) => current.has(resolve(path)))) return [...recents];
  return [...order];
}

/** The rail dot for a binding's last state. */
export function vaultRailStatus(state: string | undefined, bound: boolean): VaultRailStatus {
  if (!bound) return "off";
  if (state === "syncing" || state === "pending") return "syncing";
  if (state === "brake" || state === "error" || state === "offline" || state === "paused") return "attention";
  return "synced";
}

/** What a rail entry's accessible/tooltip text adds to its folder name. */
export function vaultRailStatusKey(status: VaultRailStatus): string {
  return `vaultRail.status.${status}`;
}
