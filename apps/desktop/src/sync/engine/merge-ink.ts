/**
 * Ink merge (`spec/sync-manifest` §7.3, `ink` row): strokes by id, written with
 * core's `serializePageInk` (`packages/core/src/page-ink.ts`). A stroke deleted
 * on one side and changed on the other is kept. Valid input never fails; two
 * edits to one stroke keep the remote version (R), and `version` is the higher
 * number. Invalid JSON fails closed. Pure.
 */
import { PAGE_INK_VERSION, serializePageInk, type PageInkDocument } from "@gumply/core";
import type { MergeResult } from "./merge-page.js";
import { deepEqual, mergeText } from "./merge-support.js";

type JsonObject = Record<string, unknown>;
type Side = { set: boolean; value: unknown };

const side = (object: JsonObject, key: string): Side =>
  Object.hasOwn(object, key) ? { set: true, value: object[key] } : { set: false, value: undefined };

/**
 * One value from B, L, R, never failing: a change on one side wins; a delete
 * against a change keeps the change; two different changes keep R.
 */
function pick(base: Side, local: Side, remote: Side): Side {
  const lSame = local.set === base.set && deepEqual(local.value, base.value);
  const rSame = remote.set === base.set && deepEqual(remote.value, base.value);
  if (lSame && rSame) return base;
  if (lSame) return remote;
  if (rSame) return local;
  if (!local.set && !remote.set) return { set: false, value: undefined };
  if (!local.set) return remote;
  if (!remote.set) return local;
  if (deepEqual(local.value, remote.value)) return local;
  return remote;
}

function objectOf(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

function strokeId(value: unknown): string | null {
  const object = objectOf(value);
  return object && typeof object.id === "string" ? object.id : null;
}

/** A stroke id not used by any side, so L's conflicting version can be kept. */
function freshId(id: string, used: Set<string>): string {
  let candidate = `${id}-local`;
  for (let n = 2; used.has(candidate); n += 1) candidate = `${id}-local-${n}`;
  used.add(candidate);
  return candidate;
}

function mergeStrokes(base: unknown[], local: unknown[], remote: unknown[]): unknown[] {
  const ids: string[] = [];
  for (const list of [base, local, remote]) {
    for (const stroke of list) {
      const id = strokeId(stroke);
      if (id !== null && !ids.includes(id)) ids.push(id);
    }
  }
  const used = new Set(ids);
  const out: unknown[] = [];
  for (const id of ids) {
    let b: Side = { set: false, value: undefined };
    let l: Side = { set: false, value: undefined };
    let r: Side = { set: false, value: undefined };
    for (const stroke of base) if (strokeId(stroke) === id) { b = { set: true, value: stroke }; break; }
    for (const stroke of local) if (strokeId(stroke) === id) { l = { set: true, value: stroke }; break; }
    for (const stroke of remote) if (strokeId(stroke) === id) { r = { set: true, value: stroke }; break; }
    // Same id changed on both sides (or added differently): keep R's stroke
    // under the id and L's version under a fresh id; ink never fails.
    if (b.set && l.set && r.set && !deepEqual(l.value, b.value) && !deepEqual(r.value, b.value) && !deepEqual(l.value, r.value)) {
      out.push(r.value);
      const object = objectOf(l.value);
      if (object) out.push({ ...object, id: freshId(id, used) });
      continue;
    }
    if (!b.set && l.set && r.set && !deepEqual(l.value, r.value)) {
      out.push(r.value);
      const object = objectOf(l.value);
      if (object) out.push({ ...object, id: freshId(id, used) });
      continue;
    }
    const chosen = pick(b, l, r);
    if (chosen.set) out.push(chosen.value);
  }
  return out;
}

function mergeInkText(baseRaw: string, localRaw: string, remoteRaw: string): string | null {
  const base = JSON.parse(baseRaw) as unknown;
  const local = JSON.parse(localRaw) as unknown;
  const remote = JSON.parse(remoteRaw) as unknown;
  const b = objectOf(base);
  const l = objectOf(local);
  const r = objectOf(remote);
  if (!b || !l || !r) return null;
  if (!Array.isArray(b.strokes) || !Array.isArray(l.strokes) || !Array.isArray(r.strokes)) return null;

  const merged: JsonObject = {};
  const keys: string[] = [];
  for (const object of [b, l, r]) {
    for (const key of Object.keys(object)) if (key !== "strokes" && !keys.includes(key)) keys.push(key);
  }
  for (const key of keys) {
    if (key === "version") continue;
    const chosen = pick(side(b, key), side(l, key), side(r, key));
    if (chosen.set) merged[key] = chosen.value;
  }
  const versions = [b.version, l.version, r.version].filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0,
  );
  merged.version = versions.length > 0 ? Math.max(PAGE_INK_VERSION, ...versions) : PAGE_INK_VERSION;
  merged.strokes = mergeStrokes(b.strokes, l.strokes, r.strokes);
  return serializePageInk(merged as unknown as PageInkDocument);
}

export function mergeInk(base: Uint8Array, local: Uint8Array, remote: Uint8Array): MergeResult {
  return mergeText(base, local, remote, mergeInkText);
}
