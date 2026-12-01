/**
 * #tzw8mjnd (P2): never write a lone delimiter for a mark that cannot be a valid pair.
 *
 * tiptap-markdown's `trimInline` collapses a mark covering one character when its delimiters
 * can't flank it, and the collapse takes the character too: bold on the `?` of `word?` was
 * written `word?**`. CommonMark cannot open `**` between a word and punctuation anyway, so the
 * honest result is to drop that mark and keep the text bytes as typed.
 *
 * The sanitized document is a throwaway copy used only for serialization. Nodes are reused when
 * unchanged, so the block-source slices (keyed by node identity) still apply to untouched blocks;
 * only the path to an affected paragraph is rebuilt.
 */
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";

/** Marks whose delimiting rule is flanking-sensitive; a code span's backticks are not. */
const FLANKED_MARKS = new Set(["bold", "italic", "strike", "highlight", "spoiler"]);

const PUNCTUATION = /[!-/:-@[-`{-~]/;

function unpairableMarks(node: PMNode, index: number, parent: PMNode): Set<string> {
  const drop = new Set<string>();
  if (!node.isText || node.text?.length !== 1 || !PUNCTUATION.test(node.text)) return drop;
  const previous = index > 0 ? parent.child(index - 1) : null;
  const next = index + 1 < parent.childCount ? parent.child(index + 1) : null;
  const before = previous?.isText ? previous.text!.slice(-1) : "";
  if (!/[\p{L}\p{N}]/u.test(before)) return drop;
  for (const mark of node.marks) {
    if (!FLANKED_MARKS.has(mark.type.name)) continue;
    // Only a mark whose whole range is this one character is unpairable; a mark continuing into
    // a neighbouring node is left to the normal serializer.
    const continuesBefore = previous?.marks.some((other) => other.eq(mark)) ?? false;
    const continuesAfter = next?.marks.some((other) => other.eq(mark)) ?? false;
    if (!continuesBefore && !continuesAfter) drop.add(mark.type.name);
  }
  return drop;
}

function sanitizeNode(node: PMNode): PMNode {
  if (node.isText) return node;
  let changed = false;
  const children: PMNode[] = [];
  node.forEach((child, _offset, index) => {
    if (child.isText) {
      const drop = unpairableMarks(child, index, node);
      if (drop.size === 0) {
        children.push(child);
        return;
      }
      changed = true;
      const marks = child.marks.filter((mark) => !drop.has(mark.type.name));
      children.push(node.type.schema.text(child.text ?? "", marks));
      return;
    }
    const clean = sanitizeNode(child);
    if (clean !== child) changed = true;
    children.push(clean);
  });
  if (!changed) return node;
  return node.copy(Fragment.fromArray(children));
}

/** A copy of the document for serialization only, with unpairable punctuation marks dropped. */
export function sanitizeMarksForMarkdown(doc: PMNode): PMNode {
  return sanitizeNode(doc);
}
