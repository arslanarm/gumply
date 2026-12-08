/**
 * Settings merges (`spec/sync-manifest` §7.3, `settings` row). The shape is
 * recognised from the file name:
 * - `graph.json`: top-level keys, plus `filters` key by key and each group by
 *   its `query`;
 * - `types.json`: top-level keys;
 * - `sync-dismissed.json`: `notACopy` is a union;
 * - `rename-pending.json`: entries by `(oldId, instance)`;
 * - `demo-seeded.json`: either side.
 * A real conflict fails; the caller then takes R and keeps L's bytes. Pure.
 */
import type { MergeResult } from "./merge-page.js";
import { decode, deepEqual, mergeText } from "./merge-support.js";

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type Pick = { ok: true; set: boolean; value: unknown } | { ok: false };

/** One key's value from B, L, R; two different changes (or delete versus change) fail. */
function pick(base: JsonObject, local: JsonObject, remote: JsonObject, key: string): Pick {
  const bSet = Object.hasOwn(base, key);
  const lSet = Object.hasOwn(local, key);
  const rSet = Object.hasOwn(remote, key);
  const b = base[key];
  const l = local[key];
  const r = remote[key];
  if (!bSet) {
    if (lSet && rSet && !deepEqual(l, r)) return { ok: false };
    if (lSet) return { ok: true, set: true, value: l };
    if (rSet) return { ok: true, set: true, value: r };
    return { ok: true, set: false, value: undefined };
  }
  if (!lSet && !rSet) return { ok: true, set: false, value: undefined };
  if (!lSet) {
    if (!deepEqual(r, b)) return { ok: false };
    return { ok: true, set: false, value: undefined };
  }
  if (!rSet) {
    if (!deepEqual(l, b)) return { ok: false };
    return { ok: true, set: false, value: undefined };
  }
  if (deepEqual(l, b)) return { ok: true, set: true, value: r };
  if (deepEqual(r, b)) return { ok: true, set: true, value: l };
  if (deepEqual(l, r)) return { ok: true, set: true, value: l };
  return { ok: false };
}

function keysOf(...objects: JsonObject[]): string[] {
  const keys: string[] = [];
  for (const object of objects) for (const key of Object.keys(object)) if (!keys.includes(key)) keys.push(key);
  return keys;
}

function omit(object: JsonObject, keys: readonly string[]): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(object)) if (!keys.includes(key)) out[key] = value;
  return out;
}

/** Every key by `pick`; null on a conflict. */
function mergeMap(base: JsonObject, local: JsonObject, remote: JsonObject): JsonObject | null {
  const out: JsonObject = {};
  for (const key of keysOf(base, local, remote)) {
    const result = pick(base, local, remote, key);
    if (!result.ok) return null;
    if (result.set) out[key] = result.value;
  }
  return out;
}

/**
 * Merge an id-keyed list. A missing or duplicate id is invalid input. When
 * `ordered` (graph groups; first query wins), a reorder by one side is taken
 * from that side, and two different reorders fail.
 */
function mergeByKey<T>(
  base: readonly T[],
  local: readonly T[],
  remote: readonly T[],
  idOf: (item: T) => string | null,
  ordered = false,
): T[] | null {
  const ids: string[] = [];
  for (const list of [base, local, remote]) {
    const seen = new Set<string>();
    for (const item of list) {
      const id = idOf(item);
      if (id === null || seen.has(id)) return null;
      seen.add(id);
      if (!ids.includes(id)) ids.push(id);
    }
  }
  const find = (list: readonly T[], id: string): T | undefined => list.find((item) => idOf(item) === id);
  const merged = new Map<string, T>();
  for (const id of ids) {
    const b = find(base, id);
    const l = find(local, id);
    const r = find(remote, id);
    const lSame = deepEqual(l, b);
    const rSame = deepEqual(r, b);
    if (lSame && rSame) {
      if (b !== undefined) merged.set(id, b);
    } else if (lSame) {
      if (r !== undefined) merged.set(id, r);
    } else if (rSame) {
      if (l !== undefined) merged.set(id, l);
    } else if (l === undefined || r === undefined) {
      return null;
    } else if (deepEqual(l, r)) {
      merged.set(id, l);
    } else {
      return null;
    }
  }
  const baseIds = base.map((item) => idOf(item)!).filter((id) => merged.has(id));
  let order = baseIds;
  if (ordered) {
    const localIds = local.map((item) => idOf(item)!);
    const remoteIds = remote.map((item) => idOf(item)!);
    const common = baseIds.filter((id) => localIds.includes(id) && remoteIds.includes(id));
    const orderB = baseIds.filter((id) => common.includes(id));
    const orderL = localIds.filter((id) => common.includes(id));
    const orderR = remoteIds.filter((id) => common.includes(id));
    const lSame = orderL.join("\u0000") === orderB.join("\u0000");
    const rSame = orderR.join("\u0000") === orderB.join("\u0000");
    if (lSame && rSame) order = orderB;
    else if (lSame) order = orderR;
    else if (rSame) order = orderL;
    else if (orderL.join("\u0000") === orderR.join("\u0000")) order = orderL;
    else return null;
  }
  const added = ids.filter((id) => !baseIds.includes(id));
  return [...order, ...added].map((id) => merged.get(id)!).filter((item) => item !== undefined);
}

function mergeGroups(base: unknown, local: unknown, remote: unknown): unknown {
  if (!Array.isArray(base) || !Array.isArray(local) || !Array.isArray(remote)) return undefined;
  const list = mergeByKey(
    base,
    local,
    remote,
    (group) => (isObject(group) && typeof group.query === "string" ? group.query : null),
    true,
  );
  return list ?? undefined;
}

function mergeFilters(base: unknown, local: unknown, remote: unknown): unknown {
  if (!isObject(base) || !isObject(local) || !isObject(remote)) return undefined;
  return mergeMap(base, local, remote) ?? undefined;
}

/** Written by `writeGraphSettings` as `JSON.stringify(..., null, 2) + "\n"`
 * (`apps/server/src/graph-settings.ts`). */
function mergeGraph(base: JsonObject, local: JsonObject, remote: JsonObject): string | null {
  const out: JsonObject = {};
  for (const key of keysOf(base, local, remote)) {
    if (key === "groups" || key === "filters") {
      let special: unknown;
      const bSet = Object.hasOwn(base, key);
      const lSet = Object.hasOwn(local, key);
      const rSet = Object.hasOwn(remote, key);
      if (lSet && rSet) {
        special =
          key === "groups"
            ? mergeGroups(bSet ? base.groups : [], local.groups, remote.groups)
            : mergeFilters(bSet ? base.filters : {}, local.filters, remote.filters);
      } else {
        const result = pick(base, local, remote, key);
        if (!result.ok) return null;
        if (!result.set) continue;
        special = result.value;
      }
      if (special === undefined) return null;
      out[key] = special;
      continue;
    }
    const result = pick(base, local, remote, key);
    if (!result.ok) return null;
    if (result.set) out[key] = result.value;
  }
  return JSON.stringify(out, null, 2) + "\n";
}

/** A fresh `types.json` is written as pretty JSON plus a newline by
 * `addMissingTypes` (`apps/server/src/properties.ts`); existing edits keep bytes. */
function mergeTypes(base: JsonObject, local: JsonObject, remote: JsonObject): string | null {
  const out = mergeMap(base, local, remote);
  return out === null ? null : JSON.stringify(out, null, 2) + "\n";
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** `dismissPossibleCopy` writes `{ notACopy: sorted }` as pretty JSON plus a
 * newline (`apps/server/src/vault-store.ts`), so the union is sorted too. */
function mergeDismissed(base: JsonObject, local: JsonObject, remote: JsonObject): string | null {
  const merged = new Set([...stringList(base.notACopy), ...stringList(local.notACopy), ...stringList(remote.notACopy)]);
  const out = mergeMap(omit(base, ["notACopy"]), omit(local, ["notACopy"]), omit(remote, ["notACopy"]));
  if (out === null) return null;
  out.notACopy = [...merged].sort();
  return JSON.stringify(out, null, 2) + "\n";
}

function renameKey(entry: unknown): string | null {
  if (!isObject(entry) || typeof entry.oldId !== "string" || typeof entry.instance !== "string") return null;
  return `${entry.oldId}\u0000${entry.instance}`;
}

/** `RenameJournal.update` writes `{ version, renames }` as pretty JSON plus a
 * newline (`apps/server/src/rename-journal.ts`). */
function mergeRenamePending(base: JsonObject, local: JsonObject, remote: JsonObject): string | null {
  const renames = mergeByKey(
    Array.isArray(base.renames) ? base.renames : [],
    Array.isArray(local.renames) ? local.renames : [],
    Array.isArray(remote.renames) ? remote.renames : [],
    renameKey,
  );
  if (renames === null) return null;
  const rest = mergeMap(omit(base, ["renames"]), omit(local, ["renames"]), omit(remote, ["renames"]));
  if (rest === null) return null;
  const out: JsonObject = { ...rest, renames };
  return JSON.stringify(out, null, 2) + "\n";
}

/** `demo-seeded.json`: either side; two different values keep R. `writeDemoMarker`
 * writes pretty JSON without a trailing newline (`apps/server/src/vault-store.ts`). */
function mergeDemoSeeded(base: JsonObject, local: JsonObject, remote: JsonObject): string {
  const keys = keysOf(base, local, remote);
  const out: JsonObject = {};
  for (const key of keys) {
    const bSet = Object.hasOwn(base, key);
    const lSet = Object.hasOwn(local, key);
    const rSet = Object.hasOwn(remote, key);
    const lSame = lSet === bSet && deepEqual(local[key], base[key]);
    const rSame = rSet === bSet && deepEqual(remote[key], base[key]);
    if (lSame && rSame) {
      if (bSet) out[key] = base[key];
    } else if (lSame) {
      if (rSet) out[key] = remote[key];
    } else if (rSame) {
      if (lSet) out[key] = local[key];
    } else if (!lSet && !rSet) {
      continue;
    } else if (!lSet) {
      out[key] = remote[key];
    } else {
      out[key] = local[key];
    }
  }
  return JSON.stringify(out, null, 2);
}

type Shape = "graph" | "types" | "dismissed" | "rename" | "demo";

/** The rule comes from the manifest file name, never from the body. */
function shapeOfPath(path: string): Shape | null {
  switch (path.slice(path.lastIndexOf("/") + 1)) {
    case "graph.json":
      return "graph";
    case "types.json":
      return "types";
    case "sync-dismissed.json":
      return "dismissed";
    case "rename-pending.json":
      return "rename";
    case "demo-seeded.json":
      return "demo";
    default:
      return null;
  }
}

const hasGraph = (object: JsonObject) =>
  ["groups", "filters", "forces", "weightless"].some((key) => Object.hasOwn(object, key));

/** The expected shape's marker is present and no other shape's marker is. */
function matchesShape(shape: Shape, objects: JsonObject[]): boolean {
  const graph = objects.some(hasGraph);
  const types = objects.some((object) => isObject(object.types));
  const dismissed = objects.some((object) => Array.isArray(object.notACopy));
  const rename = objects.some((object) => Array.isArray(object.renames));
  const demo = objects.some((object) => typeof object.demoSeededAt === "string");
  switch (shape) {
    case "graph":
      return graph && !types && !dismissed && !rename && !demo;
    case "types":
      return types && !graph && !dismissed && !rename && !demo;
    case "dismissed":
      return dismissed && !graph && !types && !rename && !demo;
    case "rename":
      return rename && !graph && !types && !dismissed && !demo;
    case "demo":
      return demo && !graph && !types && !dismissed && !rename;
  }
}

function mergeByShape(shape: Shape, baseRaw: string, localRaw: string, remoteRaw: string): string | null {
  const base = JSON.parse(baseRaw) as unknown;
  const local = JSON.parse(localRaw) as unknown;
  const remote = JSON.parse(remoteRaw) as unknown;
  if (!isObject(base) || !isObject(local) || !isObject(remote)) return null;
  if (!matchesShape(shape, [base, local, remote])) return null;
  switch (shape) {
    case "graph":
      return mergeGraph(base, local, remote);
    case "types":
      return mergeTypes(base, local, remote);
    case "dismissed":
      return mergeDismissed(base, local, remote);
    case "rename":
      return mergeRenamePending(base, local, remote);
    case "demo":
      return mergeDemoSeeded(base, local, remote);
  }
}

/** S1: any id-keyed list in the file must have an id on every item and no duplicates. */
function validLists(shape: Shape, object: JsonObject): boolean {
  if (shape === "rename" && object.renames !== undefined) {
    if (!Array.isArray(object.renames)) return false;
    const seen = new Set<string>();
    for (const entry of object.renames) {
      const key = renameKey(entry);
      if (key === null || seen.has(key)) return false;
      seen.add(key);
    }
  }
  if (shape === "graph" && object.groups !== undefined) {
    if (!Array.isArray(object.groups)) return false;
    const seen = new Set<string>();
    for (const group of object.groups) {
      if (!isObject(group) || typeof group.query !== "string" || seen.has(group.query)) return false;
      seen.add(group.query);
    }
  }
  return true;
}

/** The text merge, for property tests; path decides the shape. */
export function mergeSettingsText(path: string, baseRaw: string, localRaw: string, remoteRaw: string): string | null {
  const shape = shapeOfPath(path);
  if (shape === null) return null;
  let base: unknown;
  let local: unknown;
  let remote: unknown;
  try {
    base = JSON.parse(baseRaw) as unknown;
    local = JSON.parse(localRaw) as unknown;
    remote = JSON.parse(remoteRaw) as unknown;
  } catch {
    return null;
  }
  if (!isObject(base) || !isObject(local) || !isObject(remote)) return null;
  if (!matchesShape(shape, [base, local, remote])) return null;
  if (![base, local, remote].every((object) => validLists(shape, object))) return null;
  return mergeByShape(shape, baseRaw, localRaw, remoteRaw);
}

export function mergeSettings(
  path: string,
  base: Uint8Array,
  local: Uint8Array,
  remote: Uint8Array,
): MergeResult {
  const shape = shapeOfPath(path);
  if (shape === null) return { ok: false };
  // The file name decides the rule, and a shape mismatch fails closed even
  // when the three sides are byte-identical (no shortcut around it).
  const objects: JsonObject[] = [];
  for (const bytes of [base, local, remote]) {
    const raw = decode(bytes);
    if (raw === null) return { ok: false };
    try {
      const value = JSON.parse(raw) as unknown;
      if (!isObject(value)) return { ok: false };
      objects.push(value);
    } catch {
      return { ok: false };
    }
  }
  if (!matchesShape(shape, objects)) return { ok: false };
  if (!objects.every((object) => validLists(shape, object))) return { ok: false };
  return mergeText(base, local, remote, (b, l, r) => mergeByShape(shape, b, l, r));
}
