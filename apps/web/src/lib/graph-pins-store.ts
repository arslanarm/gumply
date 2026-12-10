/**
 * #9ig2rdw5: where the graph's pins are kept (this browser, per vault, for now) and how a rename or move carries
 * them: a pin is keyed by the page's id (its path), so `Old` → `New` moves its pin, and a folder page's move takes
 * its sub-pages' pins along. No React and no API here, so the API client can call it after a rename.
 */
import { startupVaultPath } from "./ui-state.js";

export type PinPosition = readonly [number, number];

export const pinsStorageKey = (vault: string): string => `gumply:graph-pins:${vault}`;

/** Parses stored pins; anything malformed is skipped, never thrown. */
export function parsePins(raw: string | null): Map<string, PinPosition> {
  const pins = new Map<string, PinPosition>();
  if (!raw) return pins;
  try {
    const data = JSON.parse(raw) as { pins?: Record<string, unknown> };
    for (const [id, value] of Object.entries(data.pins ?? {})) {
      if (Array.isArray(value) && value.length === 2 && value.every((n) => typeof n === "number" && Number.isFinite(n))) {
        pins.set(id, [value[0] as number, value[1] as number]);
      }
    }
  } catch {
    // A broken entry starts empty.
  }
  return pins;
}

export function serializePins(pins: ReadonlyMap<string, PinPosition>): string {
  const out: Record<string, [number, number]> = {};
  for (const [id, [x, y]] of pins) out[id] = [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
  return JSON.stringify({ version: 1, pins: out });
}

/**
 * Moves the pins of `from` (and of the pages under it, `from/…`) to `to`. Returns whether anything moved. Only
 * the pinned id itself changes; a pin already on the new id is kept (it's newer).
 */
export function movePinIds(pins: Map<string, PinPosition>, from: string, to: string): boolean {
  if (from === to) return false;
  let moved = false;
  for (const [id, at] of [...pins]) {
    const rest = id === from ? "" : id.startsWith(`${from}/`) ? id.slice(from.length) : null;
    if (rest === null) continue;
    pins.delete(id);
    const next = `${to}${rest}`;
    if (!pins.has(next)) pins.set(next, at);
    moved = true;
  }
  return moved;
}

/**
 * Drops the pins whose page no longer exists (`exists` says which ids do).
 * Tag and attachment nodes (`\u0001…`) aren't vault pages and are kept. Quiet:
 * no toast, the caller saves the result. Returns how many were dropped.
 */
export function pruneMissingPins(pins: Map<string, PinPosition>, exists: (id: string) => boolean): number {
  let removed = 0;
  for (const id of [...pins.keys()]) {
    if (id.startsWith("\u0001")) continue;
    if (!exists(id)) {
      pins.delete(id);
      removed += 1;
    }
  }
  return removed;
}

/** Open graph views, told about a rename so their pins (in memory, saved later) follow it. */
const liveViews = new Set<(from: string, to: string) => void>();

export function onPinsCarried(listener: (from: string, to: string) => void): () => void {
  liveViews.add(listener);
  return () => liveViews.delete(listener);
}

/** After a page is renamed or moved (`from` → `to`): its pins follow it, whether a graph is open or not. */
export function carryPins(from: string, to: string): void {
  if (from === to) return;
  if (liveViews.size > 0) {
    for (const listener of liveViews) listener(from, to);
    return;
  }
  const vault = startupVaultPath;
  if (vault === null) return;
  try {
    const key = pinsStorageKey(vault);
    const raw = window.localStorage.getItem(key);
    if (!raw) return;
    const pins = parsePins(raw);
    if (movePinIds(pins, from, to)) window.localStorage.setItem(key, serializePins(pins));
  } catch {
    // Private mode: nothing kept, nothing to carry.
  }
}
