/**
 * #2e82b7a7/#5m3rijrf: an untouched paragraph or heading — top-level, or nested in a quote, list
 * item or callout — is written back from its exact source.
 *
 * D37 byte safety used to depend on every inline construct having its own source attribute (escapes,
 * links, hard breaks, …). Any construct without one — an angle autolink inside `**…**`, `__bold__`,
 * `*` vs `_` emphasis — was canonicalised on the next save, even in a block the user never touched.
 *
 * ProseMirror nodes are immutable: editing one block replaces that block and its ancestors, and
 * every untouched sibling keeps the same node object. So the parsed source is remembered by node
 * identity, as untouched table rows already are (#7witbbun): the same object ⇒ write its source;
 * an edited block is a new object ⇒ normal serialization.
 *
 * The pairing is by a marker the parser puts on each paragraph/heading (`data-md-source-id`), not by
 * document order: a source block that becomes two nodes, or disappears (an empty line, an embed),
 * would otherwise shift every later slice onto its neighbour and write the wrong text. A tight list
 * item hides its `<p>`, so its marker travels on the `<li>`.
 */
import { Extension } from "@tiptap/core";
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { BLOCK_SOURCE_ATTR, blockSourcesForGeneration, type ParsedBlockSource } from "./markdown-plugin.js";
import { sha256_128Hex } from "./sha256.js";
import type { AttrBatch } from "./attr-batch.js";

const blockSources = new WeakMap<PMNode, string>();

/** The node's own carry attrs, never part of its content fingerprint. */
// #smcensum: a quote's recorded line spacing and its stamp are carry attrs too.
const OWN_SOURCE_KEYS = new Set(["blockSource", "blockSourceHash", "blockSourceId", "source", "sourceHash", "markdownQuoteLines", "markdownQuoteHash"]);

/**
 * A short, deterministic fingerprint of a node's content and attrs.
 *
 * Only the node's **own** source attrs are excluded. `content.toJSON()` and the marks are
 * included unfiltered: raw inline nodes (`rawInline`), colour marks and table cells keep editable
 * content in an attribute named `source`, so filtering by key at every depth would miss an edit
 * inside them and let a stale block source overwrite it.
 */
const CARRY_TYPES = new Set(["paragraph", "heading", "listItem", "taskItem", "table", "blockquote"]);

/**
 * Strip carry attrs from block nodes, at any depth, while leaving inline nodes and marks alone.
 * A table's cells may hold stamped paragraphs, and a table edit clears a cell's source; ignoring
 * nested block carry attrs keeps that from changing the table's own fingerprint.
 */
function stripNestedCarry(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNestedCarry);
  if (!value || typeof value !== "object") return value;
  const obj = value as Record<string, unknown>;
  const type = typeof obj.type === "string" ? obj.type : undefined;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(obj)) {
    if (key === "attrs" && type && CARRY_TYPES.has(type)) {
      const attrs: Record<string, unknown> = {};
      for (const [attrKey, attrValue] of Object.entries(child as Record<string, unknown>)) {
        if (!OWN_SOURCE_KEYS.has(attrKey)) attrs[attrKey] = attrValue;
      }
      out.attrs = attrs;
    } else {
      out[key] = stripNestedCarry(child);
    }
  }
  return out;
}

/**
 * #acx8dmzx: fingerprints by node. A ProseMirror node never changes, and an untouched block
 * keeps its node from one state to the next, so each block is hashed once, not on every
 * save of the page (which hashed every block of a 1 MB page on every keystroke).
 */
const fingerprints = new WeakMap<PMNode, string>();

export function nodeFingerprint(node: PMNode): string {
  const known = fingerprints.get(node);
  if (known !== undefined) return known;
  const fingerprint = computeFingerprint(node);
  fingerprints.set(node, fingerprint);
  return fingerprint;
}

function computeFingerprint(node: PMNode): string {
  const json = JSON.stringify(
    stripNestedCarry({
      type: node.type.name,
      attrs: node.attrs,
      content: node.content.toJSON(),
      marks: node.marks.map((mark) => ({ type: mark.type.name, attrs: mark.attrs })),
    }),
  );
  // Truncated SHA-256-128 (32 hex chars), per @lead's ruling (#3pzxtcp9): a stronger fingerprint
  // than the spike's 64-bit FNV pair, so a collision cannot write a stale block's bytes.
  return sha256_128Hex(json);
}

/**
 * The marker attribute. `renderHTML` emits nothing, so copy/paste and the DOM never carry it.
 * Only `parseHTML` reads it, for the initial and merged documents; a pasted slice is stripped in
 * `stripBlockSourceMarkers`.
 */
export const MarkdownBlockSource = Extension.create({
  name: "markdownBlockSource",
  addGlobalAttributes() {
    return [
      {
        types: ["paragraph", "heading", "listItem", "taskItem"],
        attributes: {
          blockSourceId: {
            default: null,
            // Never copy the marker onto a paragraph Enter splits off: that would be a second claim.
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => element.getAttribute(BLOCK_SOURCE_ATTR),
            renderHTML: () => ({}),
          },
          /**
           * L-E1 (`plan/sync` §15.3): the block's source bytes travel with the document, so a
           * peer that receives a Yjs update can still write untouched blocks byte-for-byte (D37).
           * `blockSourceHash` is a fingerprint of the node; the source is trusted only while it
           * still matches, so an edit (local, remote or concurrent) can never write stale bytes.
           */
          blockSource: {
            default: null,
            keepOnSplit: false,
            // Never from HTML: stampBlockSources sets it after the parse. A pasted element must not
            // smuggle hidden bytes in (the hash is not a secret).
            parseHTML: () => null,
            renderHTML: () => ({}),
          },
          blockSourceHash: {
            default: null,
            keepOnSplit: false,
            parseHTML: () => null,
            renderHTML: () => ({}),
          },
        },
      },
    ];
  },
});

/** A link written as a reference (`[x][ref]`, `[ref][]`, `[ref]`): its definition is a separate block. */
function hasReferenceLink(node: PMNode): boolean {
  let found = false;
  node.descendants((child) => {
    for (const mark of child.marks) {
      if (mark.type.name !== "link" || typeof mark.attrs.markdownSource !== "string") continue;
      try {
        const tail = String((JSON.parse(mark.attrs.markdownSource) as { tail?: string }).tail ?? "");
        if (tail === "" || tail === "[]" || tail.startsWith("[")) found = true;
      } catch {
        // A malformed source never counts as a reference form.
      }
    }
    return !found;
  });
  return found;
}

/**
 * Whitespace is not comparable across the two sides: the HTML parse collapses runs of spaces and
 * turns a tab into an atom with no text, so a double space or a tab would otherwise look like a
 * different block. Removing it is safe because the marker pairs by index (never by search), and a
 * slice is only written while the node object is untouched, so a slice can never land on a block
 * whose content the user changed (#hk7x32zt).
 */
function comparableText(text: string): string {
  return text.replace(/\s+/g, "");
}

/** The structurally safe part: the marker names a slice of the same parse. */
function markerSlice(
  raw: unknown,
  sources: readonly ParsedBlockSource[] | undefined,
): { parsed: ParsedBlockSource; index: number } | null {
  const [generationRaw, indexRaw] = String(raw).split(":");
  const generation = Number(generationRaw);
  const index = Number(indexRaw);
  // The slice comes from the parse the marker was made by, not from a "latest" module slot.
  const table = sources ?? blockSourcesForGeneration(generation);
  const parsed = table && Number.isInteger(index) ? table[index] : undefined;
  if (!parsed || parsed.generation !== generation || !Number.isInteger(index)) return null;
  return { parsed, index };
}

/**
 * Pair each marked block with the slice its marker names (#2e82b7a7, #5m3rijrf, #hk7x32zt).
 *
 * **Structural doubt registers nothing** — an unknown index, a marker from another parse, two
 * blocks claiming one slice, a list item whose first child isn't a paragraph, or a text mismatch
 * that remains *after* whitespace is set aside (nothing should explain it; safety wins over hit
 * rate). **A per-block doubt only drops that block's slice** — a kind mismatch, a reference-form
 * link, an empty paragraph. That block serialises as before; every other untouched block keeps its
 * bytes, so one odd block no longer switches byte safety off.
 *
 * A tight list item hides its `<p>` in the DOM, so its first paragraph's marker arrives on the
 * `<li>`; that marker pairs the item's first child paragraph. A later hidden paragraph gets its
 * own real `<p>` (see rawBlocksRule), so it is paired like any other block.
 */
export function registerBlockSources(doc: PMNode, sources?: readonly ParsedBlockSource[]): void {
  const pairs: Array<[PMNode, string]> = [];
  const seen = new Set<number>();
  let valid = true;

  const pair = (block: PMNode, kind: "paragraph" | "heading", raw: unknown): void => {
    if (!valid) return;
    const found = markerSlice(raw, sources);
    if (!found || seen.has(found.index)) {
      // Structural doubt: a missing/foreign marker or two blocks claiming one slice.
      valid = false;
      return;
    }
    seen.add(found.index);
    const { parsed } = found;
    // A text mismatch after whitespace is set aside has no known cause: stay with the old defence
    // in depth and register nothing for the page (rc: safety wins over hit rate).
    if (comparableText(parsed.text) !== comparableText(block.textContent)) {
      valid = false;
      return;
    }
    // Per-block skip: this block serialises normally; the rest of the page keeps its slices.
    if (parsed.kind !== kind) return;
    if (hasReferenceLink(block)) return;
    pairs.push([block, parsed.source]);
  };

  const walk = (node: PMNode): void => {
    if (!valid) return;
    if (node.type.name === "paragraph" || node.type.name === "heading") {
      // An empty paragraph is written by empty-lines.ts by its context; a slice would freeze one form.
      if (!(node.type.name === "paragraph" && node.childCount === 0)) {
        const raw = node.attrs.blockSourceId;
        if (raw !== null && raw !== undefined) pair(node, node.type.name, raw);
      }
    } else if (node.type.name === "listItem" || node.type.name === "taskItem") {
      const raw = node.attrs.blockSourceId;
      if (raw !== null && raw !== undefined) {
        const first = node.firstChild;
        // A tight item's marker belongs to the paragraph on its marker line.
        if (!first || first.type.name !== "paragraph") {
          valid = false;
          return;
        }
        if (first.childCount > 0) pair(first, "paragraph", raw);
      }
    }
    node.forEach((child) => walk(child));
  };

  walk(doc);
  if (!valid) return;
  for (const [node, source] of pairs) blockSources.set(node, source);
}

/** Types whose `blockSourceId` marker is internal bookkeeping, not content. */
function markedType(node: PMNode): boolean {
  return (
    node.type.name === "paragraph" ||
    node.type.name === "heading" ||
    node.type.name === "listItem" ||
    node.type.name === "taskItem"
  );
}

/**
 * A copy of a node tree with every `blockSourceId` cleared (#2e82b7a7, #5m3rijrf). The editor's
 * nodes carry the marker of the parse they came from; a fresh parse of the same source has a new
 * generation. Any "is this node unchanged?" comparison (callout source reuse, the rename merge
 * diff) must ignore the marker, or every untouched block looks edited. Node sizes are unchanged.
 */
export function withoutBlockSourceMarkers(node: PMNode): PMNode {
  if (node.isText || node.isLeaf) return node;
  const children: PMNode[] = [];
  node.forEach((child) => children.push(withoutBlockSourceMarkers(child)));
  const content = node.content.size > 0 ? Fragment.fromArray(children) : node.content;
  const attrs = markedType(node)
    ? { ...node.attrs, blockSourceId: null, blockSource: null, blockSourceHash: null }
    : node.attrs;
  if (content === node.content && attrs === node.attrs) return node;
  return node.type.create(attrs, content, node.marks);
}

/**
 * The block's source when the same node object is still in the document. Do not add an
 * attrs-only path (e.g. rewriting every block with `setNodeMarkup`): identity means the content is
 * the parsed content only while no attribute or child changed; such a transaction makes new nodes.
 */
export function keptBlockSource(node: PMNode): string | null {
  const carried = node.attrs.blockSource;
  if (typeof carried === "string") {
    // L-E1: the source travels in the node. It is trusted only while the block's content
    // still matches the fingerprint taken when the source was stored, so a local, remote or
    // concurrent edit can never write stale bytes over the new text.
    const hash = node.attrs.blockSourceHash;
    return typeof hash === "string" && hash === nodeFingerprint(node) ? carried : null;
  }
  return blockSources.get(node) ?? null;
}

/**
 * L-E1: copy each freshly parsed block's source (and a fingerprint of its content) onto its
 * node attrs, so the source travels through Yjs to other devices. Call once after a page's parse;
 * `setNodeMarkup` only changes attrs, so node sizes and positions stay put.
 *
 * A block is stamped **only from the current parse's WeakMap**. A node that already carries a
 * source but not a full source+hash pair is unverifiable (it may have come from Yjs); re-hashing
 * its current content would turn a possibly stale source into a trusted one, so it is cleared.
 */
export function stampBlockSources(batch: AttrBatch): boolean {
  const stamp: Array<[number, PMNode, string]> = [];
  const clear: Array<[number, PMNode]> = [];
  batch.doc.descendants((node, pos) => {
    if (node.type.name !== "paragraph" && node.type.name !== "heading") return true;
    const hasSource = typeof node.attrs.blockSource === "string";
    const hasHash = typeof node.attrs.blockSourceHash === "string";
    if (hasSource && hasHash) return true;
    const parsed = blockSources.get(node);
    if (typeof parsed === "string") {
      stamp.push([pos, node, parsed]);
    } else if (hasSource || hasHash) {
      clear.push([pos, node]);
    }
    return true;
  });
  for (const [pos, node, source] of stamp) {
    // Fingerprint the node without the source attrs, so the value is stable.
    batch.set(pos, { blockSource: source, blockSourceHash: nodeFingerprint(node) });
  }
  for (const [pos] of clear) batch.set(pos, { blockSource: null, blockSourceHash: null });
  return stamp.length > 0 || clear.length > 0;
}

/**
 * Clear stale carried block sources only inside the given new-document ranges
 * (the deferred composition sweep, O(changed)).
 */
export function clearStaleBlockSourcesAtRanges(
  ranges: ReadonlyArray<readonly [number, number]>,
  tr: Transaction,
): boolean {
  const stale = new Set<number>();
  for (const [from, to] of ranges) {
    const start = Math.max(0, from - 1);
    const end = Math.min(tr.doc.content.size, to + 1);
    if (end <= start) continue;
    tr.doc.nodesBetween(start, end, (node, pos) => {
      if (node.type.name !== "paragraph" && node.type.name !== "heading") return true;
      if (typeof node.attrs.blockSource === "string" && node.attrs.blockSourceHash !== nodeFingerprint(node)) {
        stale.add(pos);
      }
      return true;
    });
  }
  for (const pos of stale) {
    const node = tr.doc.nodeAt(pos);
    if (!node) continue;
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, blockSource: null, blockSourceHash: null });
  }
  return stale.size > 0;
}

/**
 * The new-document ranges a set of transactions changed (S1: clear only what changed).
 * Ranges from each step are mapped forward through the later steps of the same dispatch.
 */
export function changedRanges(transactions: readonly Transaction[]): Array<[number, number]> {
  const maps = transactions.flatMap((tr) => (tr.docChanged ? tr.mapping.maps : []));
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < maps.length; i += 1) {
    maps[i]!.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      let from = newStart;
      let to = newEnd;
      for (let j = i + 1; j < maps.length; j += 1) {
        from = maps[j]!.map(from, -1);
        to = maps[j]!.map(to, 1);
      }
      ranges.push([from, to]);
    });
  }
  return ranges;
}

/**
 * L-E1: drop a carried source whose fingerprint no longer matches the block (an edited block).
 * The source is already ignored by `keptBlockSource`; clearing it keeps the CRDT from carrying
 * stale bytes. Returns whether anything was cleared.
 *
 * S1: only blocks inside the transaction's changed ranges are visited, so a keystroke costs
 * O(changed blocks), not O(page).
 */
export function clearStaleBlockSources(transactions: readonly Transaction[], tr: Transaction): boolean {
  const stale = new Set<number>();
  for (const [from, to] of changedRanges(transactions)) {
    // A pure deletion gives an empty range; widen by one so the enclosing block is visited.
    const start = Math.max(0, from - 1);
    const end = Math.min(tr.doc.content.size, to + 1);
    if (end <= start) continue;
    tr.doc.nodesBetween(start, end, (node, pos) => {
      if (node.type.name !== "paragraph" && node.type.name !== "heading") return true;
      if (typeof node.attrs.blockSource === "string" && node.attrs.blockSourceHash !== nodeFingerprint(node)) {
        stale.add(pos);
      }
      return true;
    });
  }
  for (const pos of stale) {
    const node = tr.doc.nodeAt(pos);
    if (!node) continue;
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, blockSource: null, blockSourceHash: null });
  }
  return stale.size > 0;
}

/**
 * Nit 5 (#2e82b7a7 review): `normalizeEditorMarkdown` turns every `\[\[` into `[[` after the
 * whole document is serialized. A slice is meant to be byte-exact, so an escaped literal `\[\[`
 * in it is protected with sentinels around that post-pass and restored straight after.
 */
export const SLICE_ESCAPED_OPEN = "\u0000gumply-slice-open\u0000";
export const SLICE_ESCAPED_CLOSE = "\u0000gumply-slice-close\u0000";

export function protectSliceEscapes(source: string): string {
  return source.replace(/\\\[\\\[/g, SLICE_ESCAPED_OPEN).replace(/\\\]\\\]/g, SLICE_ESCAPED_CLOSE);
}

export function restoreSliceEscapes(markdown: string): string {
  return markdown.replaceAll(SLICE_ESCAPED_OPEN, "\\[\\[").replaceAll(SLICE_ESCAPED_CLOSE, "\\]\\]");
}

/**
 * Strip the marker from a pasted slice (both HTML and Markdown pastes run the same parser). Kept
 * out of `parseHTML`, because a load-time flag in React is unreliable under StrictMode/concurrent
 * renders and the tiptap `immediatelyRender: false` constructor effect.
 */
export function stripBlockSourceMarkers(slice: Slice): Slice {
  const stripFragment = (fragment: Fragment): Fragment => {
    const nodes: PMNode[] = [];
    fragment.forEach((node) => nodes.push(stripNode(node)));
    return Fragment.fromArray(nodes);
  };
  const stripNode = (node: PMNode): PMNode => {
    // Text and leaf atoms never carry the marker; rebuilding a text node is not possible this way.
    if (node.isText || node.isLeaf) return node;
    const content = node.content.size > 0 ? stripFragment(node.content) : node.content;
    const marked = markedType(node);
    const attrs = marked ? { ...node.attrs, blockSourceId: null } : node.attrs;
    if (content === node.content && attrs === node.attrs) return node;
    return node.type.create(attrs, content, node.marks);
  };
  return new Slice(stripFragment(slice.content), slice.openStart, slice.openEnd);
}
