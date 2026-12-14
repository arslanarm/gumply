/**
 * #eps9wgvi: counts how often a plugin looks inside given top-level blocks.
 *
 * Every node inside the probed blocks (the block itself and all its descendants) gets instance
 * getters for `type` and `marks` that count reads (and a pinned `isLeaf`, see below). A scan that inspects a node reads one of them;
 * walking past an unchanged block by identity (what `findDiffStart`/`findDiffEnd` and position
 * arithmetic do) reads neither. So after an edit elsewhere, a plugin that rescans only the changed
 * blocks leaves the count at 0.
 *
 * Probe after building the transaction and reading `tr.selection`: mapping the selection reads
 * the nodes around it, which is ProseMirror's work, not the plugin's.
 */
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";

export interface VisitProbe {
  readonly count: number;
  reset(): void;
}

/**
 * `attrs` (#wxzrmm6h) counts reads of `attrs` only. Use it for a plugin that changes a top-level
 * block's attrs: ProseMirror then checks the whole document's content (`replace` → `close` →
 * `validContent`), which reads every top-level block's `type` (ProseMirror's work, not the
 * plugin's, and never `attrs`). A plugin checking a carried source must read the block's attrs.
 */
export function probeBlocks(blocks: readonly PMNode[], options: { attrs?: boolean } = {}): VisitProbe {
  let count = 0;
  const seen = new Set<PMNode>();
  const wrap = (node: PMNode) => {
    if (seen.has(node)) return;
    seen.add(node);
    const type = node.type;
    const marks = node.marks;
    const attrs = node.attrs;
    // `nodeSize` reads `isLeaf`, which reads `type`: pin it, so stepping over a block by its size
    // (position arithmetic, the identity comparison) is not a visit.
    Object.defineProperty(node, "isLeaf", { configurable: true, value: type.isLeaf });
    if (options.attrs) {
      Object.defineProperty(node, "attrs", { configurable: true, get: () => ((count += 1), attrs) });
      node.content.forEach(wrap);
      return;
    }
    Object.defineProperty(node, "type", { configurable: true, get: () => ((count += 1), type) });
    Object.defineProperty(node, "marks", { configurable: true, get: () => ((count += 1), marks) });
    // Read the children through the saved fragment so wrapping doesn't count itself.
    node.content.forEach(wrap);
  };
  blocks.forEach(wrap);
  return {
    get count() {
      return count;
    },
    reset() {
      count = 0;
    },
  };
}

/**
 * A remote edit as y-prosemirror 1.3.7 applies it (`_typeChanged`): one step replacing the whole
 * document, whose children are the same node objects except block `index`, now `next`. Marked
 * with y-prosemirror's meta key, as the real one is.
 */
export function wholeDocReplace(state: EditorState, index: number, next: PMNode): Transaction {
  const children: PMNode[] = [];
  state.doc.forEach((child, _offset, at) => children.push(at === index ? next : child));
  const tr = state.tr
    .replace(0, state.doc.content.size, new Slice(Fragment.from(children), 0, 0))
    .setMeta("y-sync$", { isChangeOrigin: true });
  void tr.selection;
  return tr;
}

/** The doc's top-level children except the ones at `skip`. */
export function blocksExcept(doc: PMNode, ...skip: number[]): PMNode[] {
  const out: PMNode[] = [];
  doc.forEach((child, _offset, index) => {
    if (!skip.includes(index)) out.push(child);
  });
  return out;
}
