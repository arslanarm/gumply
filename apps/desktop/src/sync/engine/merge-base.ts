/**
 * Base merge (`spec/sync-manifest` §7.3, `base` row): YAML nodes by top-level
 * key, through the `yaml` Document API the app's node-level writer uses
 * (`packages/core/src/bases/format.ts`). A changed node is taken whole from the
 * side that changed it, so its comments and unknown keys travel with it; a key
 * changed on both sides fails. Pure.
 */
import { isMap, parseDocument, stringify, type Node } from "yaml";
import type { MergeResult } from "./merge-page.js";
import { mergeText } from "./merge-support.js";

const YAML_OPTIONS = { prettyErrors: false, uniqueKeys: false } as const;
const STRINGIFY_OPTIONS = { lineWidth: 0, minContentWidth: 0, flowCollectionPadding: false } as const;

type Doc = ReturnType<typeof parseDocument>;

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

function nodeAt(doc: Doc, key: string): Node | undefined {
  if (!isMap(doc.contents)) return undefined;
  return doc.contents.get(key, true) as Node | undefined;
}

/**
 * A node's canonical text, comments included: a comment-only edit is a change
 * too, so it is never silently dropped by a merge.
 */
function valueOf(node: Node | undefined): string | undefined {
  return node === undefined ? undefined : stringify(node);
}

function pairKey(pair: unknown): string {
  return String(((pair as { key?: { value?: unknown } }).key?.value) ?? "");
}

function pairAt(doc: Doc, key: string): unknown {
  if (!isMap(doc.contents)) return undefined;
  return doc.contents.items.find((pair) => pairKey(pair) === key);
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

function mergeDocs(baseRaw: string, base: Doc, local: Doc, remote: Doc): string | null {
  const result = parseDocument(base.toString(STRINGIFY_OPTIONS), YAML_OPTIONS);
  if (result.errors.length || !ensureMap(result)) return null;
  const keys: string[] = [];
  for (const doc of [base, local, remote]) {
    if (!isMap(doc.contents)) continue;
    for (const pair of doc.contents.items) {
      const key = String((pair.key as { value?: unknown } | null)?.value ?? pair.key);
      if (!keys.includes(key)) keys.push(key);
    }
  }

  for (const key of keys) {
    const b = nodeAt(base, key);
    const l = nodeAt(local, key);
    const r = nodeAt(remote, key);
    const bv = valueOf(b);
    const lv = valueOf(l);
    const rv = valueOf(r);
    const bSet = b !== undefined;
    const lSet = l !== undefined;
    const rSet = r !== undefined;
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

  const eol = baseRaw.includes("\r\n") ? "\r\n" : "\n";
  const out = splicePrinted(base.toString(STRINGIFY_OPTIONS), result.toString(STRINGIFY_OPTIONS), baseRaw, eol);
  if (out === null) return null;
  const check = parseDocument(out, YAML_OPTIONS);
  return check.errors.length === 0 ? out : null;
}

/**
 * The same line splice `updateBaseSource` uses (`packages/core/src/bases/format.ts`):
 * lines the edit didn't touch come from the base file byte for byte, only
 * changed lines are printed. Here a mismatch fails closed rather than falling
 * back to printed text, so an unchanged node never loses its quoting or layout.
 */
function splicePrinted(before: string, after: string, source: string, eol: string): string | null {
  const sourceLines = source.replace(/\r\n/g, "\n").split("\n");
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  if (sourceLines.length !== beforeLines.length) return null;
  const n = beforeLines.length;
  const m = afterLines.length;
  if (n * m > 4_000_000) return null;
  const table = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * (m + 1) + j] =
        beforeLines[i] === afterLines[j]
          ? table[(i + 1) * (m + 1) + j + 1]! + 1
          : Math.max(table[(i + 1) * (m + 1) + j]!, table[i * (m + 1) + j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && beforeLines[i] === afterLines[j]) {
      out.push(sourceLines[i]!);
      i += 1;
      j += 1;
    } else if (j < m && (i >= n || table[i * (m + 1) + j + 1]! >= table[(i + 1) * (m + 1) + j]!)) {
      out.push(afterLines[j]!);
      j += 1;
    } else {
      i += 1;
    }
  }
  return out.join("\n").replace(/\r?\n/g, eol);
}

export function mergeBase(base: Uint8Array, local: Uint8Array, remote: Uint8Array): MergeResult {
  return mergeText(base, local, remote, (b, l, r) => {
    const baseDoc = read(b);
    const localDoc = read(l);
    const remoteDoc = read(r);
    if (!baseDoc || !localDoc || !remoteDoc) return null;
    if (!ensureMap(baseDoc) || !ensureMap(localDoc) || !ensureMap(remoteDoc)) return null;
    return mergeDocs(b, baseDoc, localDoc, remoteDoc);
  });
}
