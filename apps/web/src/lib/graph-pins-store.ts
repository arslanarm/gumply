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

/** #kb4dwzxq: one pin change a tab tells the other tabs/windows on the same vault. */
export type PinsChange =
  | { op: "pin"; id: string; x: number; y: number }
  | { op: "unpin"; id: string }
  | { op: "clear" }
  | { op: "restore"; pins: Array<[string, PinPosition]> }
  | { op: "prune"; ids: string[] }
  /** A rename/move carried a pin (and its sub-pages) to a new id. */
  | { op: "carry"; from: string; to: string };

export interface PinsMessage {
  /** The sending view; its own messages are ignored as a second echo guard. */
  source: string;
  change: PinsChange;
}

function isPosition(x: unknown, y: unknown): x is number {
  return typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y);
}

/** Apply a remote pin change to an in-memory map; returns whether it changed anything. */
export function applyPinsChange(pins: Map<string, PinPosition>, change: PinsChange): boolean {
  if (!change || typeof change !== "object") return false;
  switch (change.op) {
    case "pin":
      if (typeof change.id !== "string" || !isPosition(change.x, change.y)) return false;
      pins.set(change.id, [change.x, change.y]);
      return true;
    case "unpin":
      return typeof change.id === "string" ? pins.delete(change.id) : false;
    case "clear":
      if (pins.size === 0) return false;
      pins.clear();
      return true;
    case "restore": {
      if (!Array.isArray(change.pins)) return false;
      let changed = false;
      for (const entry of change.pins) {
        const [id, at] = Array.isArray(entry) ? entry : [];
        if (typeof id !== "string" || !Array.isArray(at) || at.length < 2 || !isPosition(at[0], at[1])) continue;
        pins.set(id, [at[0], at[1]]);
        changed = true;
      }
      return changed;
    }
    case "prune": {
      if (!Array.isArray(change.ids)) return false;
      let changed = false;
      for (const id of change.ids) if (typeof id === "string" && pins.delete(id)) changed = true;
      return changed;
    }
    case "carry":
      return typeof change.from === "string" && typeof change.to === "string" ? movePinIds(pins, change.from, change.to) : false;
    default:
      return false;
  }
}

/**
 * A BroadcastChannel message from another tab/window: ignored for our own
 * source (no echo) and for a malformed message.
 */
export function handlePinsMessage(pins: Map<string, PinPosition>, message: unknown, selfSource: string): boolean {
  if (!message || typeof message !== "object") return false;
  const value = message as { source?: unknown; change?: unknown };
  if (typeof value.source !== "string" || value.source === selfSource) return false;
  if (!value.change || typeof value.change !== "object") return false;
  return applyPinsChange(pins, value.change as PinsChange);
}

/** #h6pzsd34/#kb4dwzxq: a pin carried to a new id, until the graph model is fetched again. */
export interface CarriedPin {
  from: string;
  to: string;
}

/**
 * The carries still needing protection after a refetch: only the entries it
 * started with are covered; a carry that arrived while the fetch was in flight
 * stays protected (its graph may predate it).
 */
export function remainingCarried(current: readonly CarriedPin[], covered: readonly CarriedPin[]): CarriedPin[] {
  const done = new Set(covered);
  return current.filter((carry) => !done.has(carry));
}

/**
 * Whether a carried pin now lives under `to` (or one of a folder's sub-pages):
 * true before the graph model has heard of the new id, so the stale model's
 * existence check must not drop it (and the pinned count still counts it).
 */
export function carriedPinLive(id: string, carries: readonly CarriedPin[]): boolean {
  for (const { to } of carries) {
    if (id === to || id.startsWith(`${to}/`)) return true;
  }
  return false;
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

// --- #h6pzsd34: renames and moves the app did not make itself -----------------

export interface MovesFeedMove {
  /** Monotonic within one server `epoch`. */
  seq: number;
  from: string;
  id: string;
  at?: string;
}

/** `GET /api/moves`: the server's recent renames and moves since a cursor. */
export interface MovesFeedResponse {
  epoch: string;
  /** The newest seq; a reset response sets the cursor here without applying moves. */
  seq: number;
  moves: MovesFeedMove[];
  /** The cursor was too old, from another epoch, or absent: re-check pins by existence, apply nothing. */
  reset: boolean;
}

export interface MovesCursor {
  epoch: string;
  lastSeq: number;
}

/** Where the last applied server move is remembered, per vault (pins are per vault too). */
export const movesCursorKey = (vault: string): string => `gumply:graph-moves:${vault}`;

/**
 * The moves this client should carry, oldest first. A reset applies nothing:
 * the client cannot know the gap, so it keeps its pins and lets the graph drop
 * the ones whose page no longer exists.
 */
export function pendingMoves(feed: MovesFeedResponse, cursor: MovesCursor | null): MovesFeedMove[] {
  if (feed.reset) return [];
  const last = cursor !== null && cursor.epoch === feed.epoch ? cursor.lastSeq : 0;
  return feed.moves.filter((move) => move.seq > last).sort((a, b) => a.seq - b.seq);
}

/** The cursor after seeing a snapshot; even a gap advances it, so nothing is replayed. */
export function nextCursor(feed: MovesFeedResponse): MovesCursor {
  return { epoch: feed.epoch, lastSeq: feed.seq };
}

/**
 * Query for the next poll. `baseline` (pins went 0 → 1, or no cursor yet) asks
 * without a cursor: the server answers `reset`, so the current seq is taken as
 * the baseline and moves made while nothing was pinned are never replayed onto
 * a reused id such as "Untitled".
 */
export function movesQuery(cursor: MovesCursor | null, baseline: boolean): { since?: number; epoch?: string } {
  if (baseline || cursor === null) return {};
  return { since: cursor.lastSeq, epoch: cursor.epoch };
}

/** Whether a pin-count change must re-baseline: nothing was pinned and now something is. */
export function baselineAfterPin(previousCount: number, nextCount: number): boolean {
  return previousCount === 0 && nextCount > 0;
}

/** The saved cursor, or null for a fresh one (the next request then asks for a baseline). */
export function readMovesCursor(vault: string): MovesCursor | null {
  try {
    const data = JSON.parse(window.localStorage.getItem(movesCursorKey(vault)) ?? "null") as Partial<MovesCursor> | null;
    if (data && typeof data.epoch === "string" && typeof data.lastSeq === "number" && Number.isFinite(data.lastSeq)) {
      return { epoch: data.epoch, lastSeq: data.lastSeq };
    }
  } catch {
    // A broken cursor starts over; the server answers reset and nothing is replayed.
  }
  return null;
}

function writeCursor(vault: string, cursor: MovesCursor): void {
  try {
    window.localStorage.setItem(movesCursorKey(vault), JSON.stringify(cursor));
  } catch {
    // Private mode: the next poll starts over.
  }
}

/** Drop the saved cursor before a baseline request, so nothing can replay the gap meanwhile. */
export function clearMovesCursor(vault: string): void {
  try {
    window.localStorage.removeItem(movesCursorKey(vault));
  } catch {
    // Private mode: there was nothing to drop.
  }
}

/**
 * Apply the server's moves feed to the pins, in `seq` order, so a chain A→B→C
 * lands on C. Idempotent: a pin already on the new id, or none on `from`, does
 * nothing. A rename seen while no graph view is open is written to storage; an
 * open view is told through `carryPins` and saves its own copy. Returns how
 * many moves ran.
 *
 * A `reset` (no cursor yet, a stale epoch, or a gap in the ring) sets the
 * cursor to the server's `seq` and applies nothing: the first poll must take a
 * baseline, never replay the ring onto ids that may since be reused. Keep that
 * if the ring ever becomes persistent.
 */
export function applyMovesFeed(feed: MovesFeedResponse, vault: string | null = startupVaultPath): number {
  if (vault === null) return 0;
  const cursor = readMovesCursor(vault);
  const moves = pendingMoves(feed, cursor);
  for (const move of moves) carryPins(move.from, move.id);
  writeCursor(vault, nextCursor(feed));
  return moves.length;
}

export interface MovesPoller {
  /** Normal page-list poll: resume after the saved cursor. */
  poll(): void;
  /** The view's pin count: a 0 → 1 change takes the baseline at once (see `baseline`). */
  pins(count: number): void;
  /** Pins came back after none: drop the cursor and ask at once. A request already in flight queues it. */
  baseline(): void;
  /** A moves request is in flight (a page-list update may prune pins before its carry arrives). */
  busy(): boolean;
}

/**
 * Drives the moves request on the page-list cadence with one in flight at a
 * time. Fetch and apply are injected, so the timing (baseline immediately on
 * the 0 → 1 pin change, a queued baseline) is unit-tested without React.
 */
export function createMovesPoller(deps: {
  vault: () => string | null;
  fetch: (query: { since?: number; epoch?: string }) => Promise<MovesFeedResponse>;
  apply: (feed: MovesFeedResponse, vault: string) => void;
  onError?: () => void;
  /** Runs after each request settles (a prune held back while it was in flight can go now). */
  onIdle?: () => void;
}): MovesPoller {
  let inFlight = false;
  let baselineQueued = false;
  let pollQueued = false;
  let shownPins: number | null = null;
  const send = (baseline: boolean): void => {
    const folder = deps.vault();
    if (folder === null) return;
    inFlight = true;
    if (baseline) clearMovesCursor(folder);
    const query = movesQuery(baseline ? null : readMovesCursor(folder), baseline);
    void deps.fetch(query).then(
      (feed) => {
        const current = deps.vault();
        if (current !== null) deps.apply(feed, current);
      },
      () => deps.onError?.(),
    ).finally(() => {
      inFlight = false;
      // Work that arrived while this request was in flight runs now; the held
      // prune waits for the last of it (its carry may only be in the newer answer).
      if (baselineQueued) {
        baselineQueued = false;
        send(true);
      } else if (pollQueued) {
        pollQueued = false;
        send(false);
      } else {
        deps.onIdle?.();
      }
    });
  };
  const baseline = () => {
    if (inFlight) baselineQueued = true;
    else send(true);
  };
  return {
    poll: () => {
      if (inFlight) pollQueued = true;
      else send(false);
    },
    pins: (count) => {
      const previous = shownPins;
      shownPins = count;
      // The first count is the load: a view opened with pins resumes its cursor.
      if (previous !== null && baselineAfterPin(previous, count)) baseline();
    },
    baseline,
    busy: () => inFlight,
  };
}
