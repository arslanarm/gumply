/**
 * Ink merge (`spec/sync-manifest` §7.3, `ink` row): strokes by id, written with
 * core's `serializePageInk` (`packages/core/src/page-ink.ts`). A stroke deleted
 * on one side and changed on the other is kept. Valid input never fails; two
 * edits to one stroke keep the remote version (R), and `version` is the higher
 * number. Invalid JSON fails closed. Pure.
 */
import { createHash } from "./platform-crypto.js";
import { PAGE_INK_VERSION, parsePageInk, serializePageInk, type PageInkDocument } from "@gumply/core";
import type { MergeResult } from "./merge-page.js";
import { decode, deepEqual, mergeText } from "./merge-support.js";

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

/** The agreed deterministic id for L's version of a conflicting stroke. */
function conflictId(id: string, stroke: unknown): string {
  const digest = createHash("sha256").update(JSON.stringify(stroke)).digest("hex").slice(0, 8);
  return `${id}~${digest}`;
}

/** Order from the one side that reordered; otherwise the current merge order. */
function orderedStrokes(strokes: unknown[], base: unknown[], local: unknown[], remote: unknown[]): unknown[] {
  const ids = (list: unknown[]) => list.map((stroke) => strokeId(stroke) ?? "").filter((id) => id !== "");
  const orderB = ids(base);
  const orderL = ids(local);
  const orderR = ids(remote);
  const join = (order: string[]) => order.join("\u0000");
  let order: string[] | null = null;
  if (join(orderL) === join(orderB) && join(orderR) === join(orderB)) return strokes;
  else if (join(orderL) === join(orderB)) order = orderR;
  else if (join(orderR) === join(orderB)) order = orderL;
  else if (join(orderL) === join(orderR)) order = orderL;
  if (order === null) return strokes;
  const remaining = [...strokes];
  const out: unknown[] = [];
  for (const id of order) {
    const at = remaining.findIndex((stroke) => strokeId(stroke) === id);
    if (at !== -1) out.push(remaining.splice(at, 1)[0]);
  }
  return [...out, ...remaining];
}

function mergeStrokes(base: unknown[], local: unknown[], remote: unknown[]): unknown[] {
  const ids: string[] = [];
  for (const list of [base, local, remote]) {
    for (const stroke of list) {
      const id = strokeId(stroke);
      if (id !== null && !ids.includes(id)) ids.push(id);
    }
  }
  const byId = new Map<string, unknown>();
  for (const list of [base, local, remote]) for (const stroke of list) {
    const id = strokeId(stroke);
    if (id !== null && !byId.has(id)) byId.set(id, stroke);
  }
  const out: unknown[] = [];
  const pairs = new Map<string, string>();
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
      if (object) {
        const id2 = conflictId(id, l.value);
        if (!byId.has(id2)) {
          byId.set(id2, l.value);
          pairs.set(id, id2);
          out.push({ ...object, id: id2 });
        }
      }
      continue;
    }
    if (!b.set && l.set && r.set && !deepEqual(l.value, r.value)) {
      out.push(r.value);
      const object = objectOf(l.value);
      if (object) {
        const id2 = conflictId(id, l.value);
        if (!byId.has(id2)) {
          byId.set(id2, l.value);
          pairs.set(id, id2);
          out.push({ ...object, id: id2 });
        }
      }
      continue;
    }
    const chosen = pick(b, l, r);
    if (chosen.set) out.push(chosen.value);
  }
  const ordered = orderedStrokes(out, base, local, remote);
  // Keep L's copy right after R's stroke, even when one side reordered.
  for (const [id, copyId] of pairs) {
    const at = ordered.findIndex((stroke) => strokeId(stroke) === copyId);
    if (at === -1) continue;
    const [copy] = ordered.splice(at, 1);
    const after = ordered.findIndex((stroke) => strokeId(stroke) === id);
    ordered.splice(after + 1, 0, copy);
  }
  return ordered;
}

/** The text merge, for property tests; `null` on a conflict or invalid ink. */
export function mergeInkText(baseRaw: string, localRaw: string, remoteRaw: string): string | null {
  const base = JSON.parse(baseRaw) as unknown;
  const local = JSON.parse(localRaw) as unknown;
  const remote = JSON.parse(remoteRaw) as unknown;
  const baseValue = objectOf(base);
  const localValue = objectOf(local);
  const remoteValue = objectOf(remote);
  if (!baseValue || !localValue || !remoteValue) return null;
  if (![baseValue, localValue, remoteValue].every(validInk)) return null;
  // Merge what the app parses, so the output is the bytes its writer saves.
  const b = parsePageInk(baseValue) as unknown as JsonObject;
  const l = parsePageInk(localValue) as unknown as JsonObject;
  const r = parsePageInk(remoteValue) as unknown as JsonObject;

  const versions = [b.version, l.version, r.version].filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0,
  );
  const merged: JsonObject = {
    version: versions.length > 0 ? Math.max(PAGE_INK_VERSION, ...versions) : PAGE_INK_VERSION,
  };
  const keys: string[] = [];
  for (const object of [b, l, r]) {
    for (const key of Object.keys(object)) {
      if (key !== "strokes" && key !== "version" && !keys.includes(key)) keys.push(key);
    }
  }
  for (const key of keys) {
    const chosen = pick(side(b, key), side(l, key), side(r, key));
    if (chosen.set) merged[key] = chosen.value;
  }
  merged.strokes = mergeStrokes(b.strokes as unknown[], l.strokes as unknown[], r.strokes as unknown[]);
  return serializePageInk(merged as unknown as PageInkDocument);
}

/** Valid ink input: current version, unique ids, nothing the parser would drop. */
function validInk(object: JsonObject): boolean {
  if (!Array.isArray(object.strokes)) return false;
  if (typeof object.version !== "number" || object.version > PAGE_INK_VERSION) return false;
  const ids = new Set<string>();
  for (const stroke of object.strokes) {
    const id = strokeId(stroke);
    if (id === null || ids.has(id)) return false;
    ids.add(id);
  }
  return deepEqual(parsePageInk(object), object);
}

export function mergeInk(base: Uint8Array, local: Uint8Array, remote: Uint8Array): MergeResult {
  // Validate before the byte shortcuts, so equal invalid bytes never pass.
  for (const bytes of [base, local, remote]) {
    const raw = decode(bytes);
    if (raw === null) return { ok: false };
    try {
      const object = objectOf(JSON.parse(raw) as unknown);
      if (!object || !validInk(object)) return { ok: false };
    } catch {
      return { ok: false };
    }
  }
  return mergeText(base, local, remote, mergeInkText);
}
