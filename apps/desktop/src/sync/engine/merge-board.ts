/**
 * Board merge (`spec/sync-manifest` §7.3, `board` row): JSON Canvas nodes and
 * edges by id. Read through core's `parseCanvas`, write through its canvas
 * writer: `patchCanvasFile` (`packages/core/src/canvas-patch.ts`) when the
 * change is a minimal one, else `serializeCanvas` (`packages/core/src/canvas.ts`).
 * Pure.
 */
import {
  emptyCanvas,
  parseCanvas,
  patchCanvasFile,
  serializeCanvas,
  type CanvasBoard,
} from "@gumply/core";
import type { MergeResult } from "./merge-page.js";
import { deepEqual, mergeText } from "./merge-support.js";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse without silently dropping anything: `parseCanvas` repairs bad geometry
 * and drops unreadable nodes/edges, so a file it would change is not merged.
 */
function parseBoard(source: string): CanvasBoard | null {
  if (source.trim().length === 0) return emptyCanvas();
  try {
    const data: unknown = JSON.parse(source);
    if (!isObject(data)) return null;
    const board = parseCanvas(source);
    return deepEqual(data, board) ? board : null;
  } catch {
    return null;
  }
}

function byId(items: readonly unknown[], id: string): JsonObject | undefined {
  return items.find((item) => isObject(item) && item.id === id) as JsonObject | undefined;
}

function idsOf(items: readonly unknown[]): string[] {
  const ids: string[] = [];
  for (const item of items) if (isObject(item) && typeof item.id === "string" && !ids.includes(item.id)) ids.push(item.id);
  return ids;
}

/** Merge one id-keyed list (nodes or edges); null on a real conflict. */
function mergeById(base: readonly unknown[], local: readonly unknown[], remote: readonly unknown[]): unknown[] | null {
  const baseIds = idsOf(base);
  const localIds = idsOf(local);
  const remoteIds = idsOf(remote);
  const seen = new Set(baseIds);
  const out: unknown[] = [];

  for (const id of baseIds) {
    const b = byId(base, id);
    const l = byId(local, id);
    const r = byId(remote, id);
    const lSame = deepEqual(l, b);
    const rSame = deepEqual(r, b);
    if (lSame && rSame) out.push(b);
    else if (lSame) {
      if (r !== undefined) out.push(r);
    } else if (rSame) {
      if (l !== undefined) out.push(l);
    } else if (l === undefined || r === undefined) {
      // Deleted on one side and changed on the other: no safe merge.
      return null;
    } else if (deepEqual(l, r)) out.push(l);
    else return null;
  }

  // Additions: local order first, then remote-only ones in remote order.
  for (const source of [localIds, remoteIds]) {
    for (const id of source) {
      if (seen.has(id)) continue;
      seen.add(id);
      const l = byId(local, id);
      const r = byId(remote, id);
      if (l !== undefined && r !== undefined && !deepEqual(l, r)) return null;
      out.push(l ?? r);
    }
  }
  return out;
}

/** Merge the board's other top-level keys, one JSON value at a time. */
function mergeTopLevel(base: JsonObject, local: JsonObject, remote: JsonObject): JsonObject | null {
  const keys: string[] = [];
  for (const key of [...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]) {
    if (key !== "nodes" && key !== "edges" && !keys.includes(key)) keys.push(key);
  }
  const out: JsonObject = {};
  for (const key of keys) {
    const bSet = Object.hasOwn(base, key);
    const lSet = Object.hasOwn(local, key);
    const rSet = Object.hasOwn(remote, key);
    const b = base[key];
    const l = local[key];
    const r = remote[key];
    if (!bSet) {
      if (lSet && rSet && !deepEqual(l, r)) return null;
      if (lSet) out[key] = l;
      else if (rSet) out[key] = r;
    } else if (!lSet && !rSet) {
      continue;
    } else if (!lSet) {
      if (!deepEqual(r, b)) return null;
    } else if (!rSet) {
      if (!deepEqual(l, b)) return null;
    } else if (deepEqual(l, b)) out[key] = r;
    else if (deepEqual(r, b)) out[key] = l;
    else if (deepEqual(l, r)) out[key] = l;
    else return null;
  }
  return out;
}

function mergeBoards(baseRaw: string, localRaw: string, remoteRaw: string): string | null {
  const base = parseBoard(baseRaw);
  const local = parseBoard(localRaw);
  const remote = parseBoard(remoteRaw);
  if (!base || !local || !remote) return null;
  const top = mergeTopLevel(base, local, remote);
  if (!top) return null;
  const nodes = mergeById(base.nodes, local.nodes, remote.nodes);
  const edges = mergeById(base.edges, local.edges, remote.edges);
  if (!nodes || !edges) return null;
  const merged = { ...top, nodes, edges } as CanvasBoard;
  const patched = patchCanvasFile(baseRaw, base, merged);
  if (patched !== null) return patched;
  return serializeCanvas(merged);
}

export function mergeBoard(base: Uint8Array, local: Uint8Array, remote: Uint8Array): MergeResult {
  return mergeText(base, local, remote, mergeBoards);
}
