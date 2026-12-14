import type { Node as PMNode } from "@tiptap/pm/model";
import { Mapping, StepMap } from "@tiptap/pm/transform";

/**
 * The top-level blocks a change touched (#eps9wgvi, wiki design/huge-pages (d)).
 *
 * Found by comparing the two documents, never from a transaction's step maps: y-prosemirror
 * applies every remote edit as one step over the whole document, so a step-map range would make
 * every plugin rescan everything on a live page. The comparison is cheap: unchanged top-level
 * blocks keep their identity (ProseMirror's own transforms and y-prosemirror's node cache both
 * reuse them), so it compares them by reference, from both ends. A block that is equal but a new
 * object counts as changed: a wider rescan, never a missed one.
 *
 * Everything before `from` and from `toOld` (old doc) / `toNew` (new doc) on is the same, block
 * for block; plugins rescan `from..toNew` in the new doc and shift what lies after by
 * `toNew - toOld`.
 */
export interface ChangedBlocks {
  /** Start of the first changed top-level block, the same position in both documents. */
  from: number;
  /** End of the last changed top-level block in the old document. */
  toOld: number;
  /** End of the last changed top-level block in the new document. */
  toNew: number;
}

// Several plugins ask about the same pair of documents in one transaction: answer once. Keyed by
// the old document; documents are immutable, so a pair's answer never changes.
const lastAnswer = new WeakMap<PMNode, { newDoc: PMNode; change: ChangedBlocks | null }>();

/** `null` when the documents' top-level blocks are the same objects. */
export function changedBlocks(oldDoc: PMNode, newDoc: PMNode): ChangedBlocks | null {
  const known = lastAnswer.get(oldDoc);
  if (known && known.newDoc === newDoc) return known.change;
  const found = compare(oldDoc, newDoc);
  const change = found && Object.freeze(found);
  lastAnswer.set(oldDoc, { newDoc, change });
  return change;
}

function compare(oldDoc: PMNode, newDoc: PMNode): ChangedBlocks | null {
  const a = oldDoc.content;
  const b = newDoc.content;
  if (a === b) return null;
  const shorter = Math.min(a.childCount, b.childCount);
  let head = 0;
  let from = 0;
  while (head < shorter && a.child(head) === b.child(head)) {
    from += a.child(head).nodeSize;
    head += 1;
  }
  if (head === a.childCount && head === b.childCount) return null;
  let tail = 0;
  let toOld = a.size;
  let toNew = b.size;
  while (tail < shorter - head && a.child(a.childCount - 1 - tail) === b.child(b.childCount - 1 - tail)) {
    toOld -= a.child(a.childCount - 1 - tail).nodeSize;
    toNew -= b.child(b.childCount - 1 - tail).nodeSize;
    tail += 1;
  }
  return { from, toOld, toNew };
}

/**
 * A mapping from the old document to the new one that replaces only the changed blocks: what a
 * plugin maps its decorations through. Decorations inside the changed blocks are dropped (rescan
 * them), the ones after shift.
 */
export function changedBlocksMapping(change: ChangedBlocks): Mapping {
  return new Mapping([new StepMap([change.from, change.toOld - change.from, change.toNew - change.from])]);
}
