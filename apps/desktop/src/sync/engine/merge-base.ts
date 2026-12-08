/**
 * Base merge (`spec/sync-manifest` §7.3, `base` row): YAML top-level nodes,
 * through the `yaml` Document API the app's node-level writer uses
 * (`packages/core/src/bases/format.ts`). A changed node is taken whole from the
 * side that changed it, so its key/value comments and unknown keys travel with
 * it; a node changed on both sides fails. The result is written with core's
 * `spliceLines`, so untouched lines of B stay byte-identical. Pure.
 */
import { isMap, parseDocument, stringify, type Node } from "yaml";
import { spliceLines } from "@gumply/core";
import type { MergeResult } from "./merge-page.js";
import { mergeText } from "./merge-support.js";

const YAML_OPTIONS = { prettyErrors: false, uniqueKeys: false } as const;
const STRINGIFY_OPTIONS = { lineWidth: 0, minContentWidth: 0, flowCollectionPadding: false } as const;

type Doc = ReturnType<typeof parseDocument>;
type Pair = { key: Node; value: Node };

function read(raw: string): Doc | null {
  const doc = parseDocument(raw, YAML_OPTIONS);
  return doc.errors.length === 0 ? doc : null;
}

function ensureMap(doc: Doc): boolean {
  if (doc.contents === null) {
    (doc as { contents: Node }).contents = doc.createNode({}) as Node;
    return true;
  }
  return isMap(doc.contents);
}

function pairKey(pair: unknown): string {
  return String(((pair as { key?: { value?: unknown } }).key?.value) ?? "");
}

function pairAt(doc: Doc, key: string): Pair | undefined {
  if (!isMap(doc.contents)) return undefined;
  return doc.contents.items.find((pair) => pairKey(pair) === key) as Pair | undefined;
}

function removeKey(doc: Doc, key: string): void {
  if (!isMap(doc.contents)) return;
  const index = doc.contents.items.findIndex((pair) => pairKey(pair) === key);
  if (index !== -1) doc.contents.items.splice(index, 1);
}

/** Put `source`'s whole pair (key and value, comments included) in place in `result`. */
function putPair(result: Doc, key: string, source: Doc): boolean {
  if (!isMap(result.contents)) return false;
  const pair = pairAt(source, key);
  if (pair === undefined) return false;
  const index = result.contents.items.findIndex((item) => pairKey(item) === key);
  if (index === -1) result.contents.items.push(pair as never);
  else result.contents.items[index] = pair as never;
  return true;
}

type Comments = {
  commentBefore?: string | null;
  comment?: string | null;
  spaceBefore?: boolean;
};

/**
 * A pair's canonical text, comments included. The first key's `commentBefore`
 * is the document header and is merged separately, not as part of that key.
 */
function pairValue(pair: Pair | undefined, first: boolean): string | undefined {
  if (pair === undefined) return undefined;
  const key = pair.key as Node & Comments;
  const value = pair.value as Node & Comments;
  return JSON.stringify({
    key: (key as { value?: unknown }).value,
    keyComment: key.comment ?? null,
    keyBefore: first ? null : (key.commentBefore ?? null),
    keySpace: first ? null : Boolean(key.spaceBefore),
    value: stringify(value),
    valueCommentBefore: value.commentBefore ?? null,
    valueComment: value.comment ?? null,
    valueSpace: Boolean(value.spaceBefore),
  });
}

function firstKey(doc: Doc): Pair | undefined {
  return isMap(doc.contents) ? (doc.contents.items[0] as Pair | undefined) : undefined;
}

function header(doc: Doc): string | null | undefined {
  const first = firstKey(doc);
  return first === undefined ? (doc as unknown as Comments).commentBefore : ((first.key as Node & Comments).commentBefore ?? null);
}

function setHeader(doc: Doc, value: string | null | undefined): void {
  const first = firstKey(doc);
  if (first !== undefined) (first.key as Node & Comments).commentBefore = value;
}

function choose(base: string | null | undefined, local: string | null | undefined, remote: string | null | undefined): { ok: boolean; value?: string | null } {
  if (local === base && remote === base) return { ok: true, value: base };
  if (local === base) return { ok: true, value: remote };
  if (remote === base) return { ok: true, value: local };
  if (local === remote) return { ok: true, value: local };
  return { ok: false };
}

/** Three-way on a comment field; both sides changing it differently fails. */
function mergeComment(
  base: Doc,
  local: Doc,
  remote: Doc,
  result: Doc,
  get: (doc: Doc) => string | null | undefined,
  set: (doc: Doc, value: string | null | undefined) => void,
): boolean {
  const picked = choose(get(base), get(local), get(remote));
  if (!picked.ok) return false;
  set(result, picked.value ?? null);
  return true;
}

function mergeDocs(baseRaw: string, base: Doc, local: Doc, remote: Doc): string | null {
  const result = parseDocument(base.toString(STRINGIFY_OPTIONS), YAML_OPTIONS);
  if (result.errors.length || !ensureMap(result)) return null;
  const keys: string[] = [];
  for (const doc of [base, local, remote]) {
    if (!isMap(doc.contents)) continue;
    for (const pair of doc.contents.items) {
      const key = pairKey(pair);
      if (!keys.includes(key)) keys.push(key);
    }
  }
  const firstKeyName = keys[0];

  for (const key of keys) {
    const first = key === firstKeyName;
    const bv = pairValue(pairAt(base, key), first);
    const lv = pairValue(pairAt(local, key), first);
    const rv = pairValue(pairAt(remote, key), first);
    const bSet = bv !== undefined;
    const lSet = lv !== undefined;
    const rSet = rv !== undefined;
    if (!bSet) {
      if (lSet && rSet && lv !== rv) return null;
      if (lSet) {
        if (!putPair(result, key, local)) return null;
      } else if (rSet) {
        if (!putPair(result, key, remote)) return null;
      }
    } else if (!lSet && !rSet) {
      removeKey(result, key);
    } else if (!lSet) {
      if (rv !== bv) return null;
      removeKey(result, key);
    } else if (!rSet) {
      if (lv !== bv) return null;
      removeKey(result, key);
    } else if (lv === bv && rv === bv) {
      continue;
    } else if (lv === bv) {
      if (!putPair(result, key, remote)) return null;
    } else if (rv === bv) {
      if (!putPair(result, key, local)) return null;
    } else if (lv === rv) {
      if (!putPair(result, key, local)) return null;
    } else {
      return null;
    }
  }

  const comments: Array<{
    get: (doc: Doc) => string | null | undefined;
    set: (doc: Doc, value: string | null | undefined) => void;
  }> = [
    { get: header, set: setHeader },
    {
      get: (doc) => (doc as unknown as Comments).commentBefore,
      set: (doc, value) => {
        (doc as unknown as Comments).commentBefore = value ?? null;
      },
    },
    {
      get: (doc) => doc.comment,
      set: (doc, value) => {
        doc.comment = value ?? null;
      },
    },
    {
      get: (doc) => (isMap(doc.contents) ? ((doc.contents as unknown as Comments).commentBefore ?? null) : null),
      set: (doc, value) => {
        if (isMap(doc.contents)) (doc.contents as unknown as Comments).commentBefore = value ?? null;
      },
    },
    {
      get: (doc) => (isMap(doc.contents) ? ((doc.contents as unknown as Comments).comment ?? null) : null),
      set: (doc, value) => {
        if (isMap(doc.contents)) (doc.contents as unknown as Comments).comment = value ?? null;
      },
    },
  ];
  for (const field of comments) if (!mergeComment(base, local, remote, result, field.get, field.set)) return null;

  const eol = baseRaw.includes("\r\n") ? "\r\n" : "\n";
  const out = spliceLines(baseRaw, base.toString(STRINGIFY_OPTIONS), result.toString(STRINGIFY_OPTIONS)).replace(/\r?\n/g, eol);
  const check = parseDocument(out, YAML_OPTIONS);
  return check.errors.length === 0 ? out : null;
}

/** The text merge, for property tests; `null` on a conflict or invalid YAML. */
export function mergeBaseText(baseRaw: string, localRaw: string, remoteRaw: string): string | null {
  const base = read(baseRaw);
  const local = read(localRaw);
  const remote = read(remoteRaw);
  if (!base || !local || !remote) return null;
  if (!ensureMap(base) || !ensureMap(local) || !ensureMap(remote)) return null;
  return mergeDocs(baseRaw, base, local, remote);
}

export function mergeBase(base: Uint8Array, local: Uint8Array, remote: Uint8Array): MergeResult {
  return mergeText(base, local, remote, mergeBaseText);
}
