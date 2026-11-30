/**
 * Block anchoring for page ink (step 3, plan/page-ink). A stroke stays at
 * absolute points in the content column but remembers the top-level block it
 * was drawn over and that block's top-left at the time. When the block moves
 * (an edit above it, a resize), the stroke moves by the same delta.
 */
import type { PageInkRange } from "@gumply/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Mapping } from "@tiptap/pm/transform";

export interface InkBlock {
  /** The block's top-left in the ink layer's coordinates. */
  left: number;
  top: number;
  /** The block's plain text, for re-finding it after an edit. */
  text: string;
}

/** The index of the block a stroke belongs to: its stored index while the text matches, else the nearest same text. */
export function matchBlockIndex(blocks: readonly InkBlock[], range: PageInkRange | undefined): number | null {
  if (!range || range.blockIndex === undefined) return null;
  const at = blocks[range.blockIndex];
  if (at && (range.blockText === undefined || at.text === range.blockText)) return range.blockIndex;
  if (range.blockText !== undefined) {
    // Repeated lines and empty paragraphs share text: pick the one nearest the
    // stored index, not the first match anywhere in the note.
    let best: number | null = null;
    let bestDistance = Infinity;
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      if (!block || block.text !== range.blockText) continue;
      const distance = Math.abs(index - range.blockIndex);
      if (distance < bestDistance) {
        best = index;
        bestDistance = distance;
      }
    }
    if (best !== null) return best;
  }
  return null;
}

/** The block a stroke belongs to. */
export function matchBlock(blocks: readonly InkBlock[], range: PageInkRange | undefined): InkBlock | null {
  const index = matchBlockIndex(blocks, range);
  return index === null ? null : (blocks[index] ?? null);
}

/** How far a stroke moves when its block moved (none when it has no anchor). */
export function anchorDelta(range: PageInkRange | undefined, block: InkBlock | null): [number, number] {
  if (!range || range.blockIndex === undefined || range.anchorX === undefined || range.anchorY === undefined || !block) return [0, 0];
  return [block.left - range.anchorX, block.top - range.anchorY];
}

/** The top-level block's index for a document position, or null for an empty document. */
export function topLevelIndex(doc: ProseMirrorNode, pos: number): number | null {
  if (doc.childCount === 0) return null;
  const $pos = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  return Math.max(0, Math.min($pos.index(0), doc.childCount - 1));
}

/** The position just before a top-level child (the argument `nodeDOM` takes). */
export function startOfChild(doc: ProseMirrorNode, index: number): number {
  let pos = 0;
  for (let child = 0; child < index; child += 1) pos += doc.child(child).nodeSize;
  return pos;
}

/** The plain offset inside the top-level block at `blockStart` for a document position. */
export function plainOffsetOf(doc: ProseMirrorNode, blockStart: number, pos: number): number {
  const node = doc.nodeAt(blockStart);
  if (!node) return 0;
  const end = blockStart + node.nodeSize;
  const clamped = Math.max(blockStart, Math.min(pos, end));
  return doc.textBetween(blockStart, clamped, "", "").length;
}

/** The document position inside the top-level block at `blockStart` for a plain offset. */
export function pmPosForOffset(doc: ProseMirrorNode, blockStart: number, offset: number): number {
  const node = doc.nodeAt(blockStart);
  if (!node) return blockStart;
  let remaining = Math.max(0, offset);
  let found: number | null = null;
  doc.nodesBetween(blockStart, blockStart + node.nodeSize, (child, pos) => {
    if (found !== null) return false;
    if (!child.isText) return true;
    const text = child.text ?? "";
    // At a node boundary, continue into the next text node: in a list that is
    // the next item's line, not the end of the previous one.
    if (remaining < text.length) {
      found = pos + remaining;
      return false;
    }
    remaining -= text.length;
    return true;
  });
  return found ?? blockStart + 1 + node.textContent.length;
}

/**
 * Keep a stored text range on the same words through one ProseMirror change.
 * The positions go through `mapping` with assoc 1 / -1, then become plain
 * offsets again. A range whose text was deleted is clamped to the block.
 */
export function remapRange(
  before: ProseMirrorNode,
  after: ProseMirrorNode,
  mapping: Mapping,
  range: PageInkRange,
): Partial<PageInkRange> | null {
  if (range.blockIndex === undefined || range.from === undefined || range.to === undefined) return null;
  // Resolve a stale index by the same nearest-text match the renderer uses.
  // If nothing matches, leave the range untouched rather than rewrite it.
  const textAt = (index: number) => (before.child(index).textContent ?? "").slice(0, 200);
  let index = range.blockIndex;
  const indexMatches = index < before.childCount && (range.blockText === undefined || textAt(index) === range.blockText);
  if (!indexMatches) {
    if (range.blockText === undefined) return null;
    let best: number | null = null;
    let bestDistance = Infinity;
    for (let candidate = 0; candidate < before.childCount; candidate += 1) {
      if (textAt(candidate) !== range.blockText) continue;
      const distance = Math.abs(candidate - index);
      if (distance < bestDistance) {
        best = candidate;
        bestDistance = distance;
      }
    }
    if (best === null) return null;
    index = best;
  }
  const oldStart = startOfChild(before, index);
  const start = mapping.map(pmPosForOffset(before, oldStart, range.from), 1);
  const end = mapping.map(pmPosForOffset(before, oldStart, range.to), -1);
  const newIndex = topLevelIndex(after, start);
  if (newIndex === null) return null;
  const newStart = startOfChild(after, newIndex);
  const text = after.child(newIndex).textContent ?? "";
  let from = Math.min(plainOffsetOf(after, newStart, start), text.length);
  let to = Math.min(plainOffsetOf(after, newStart, end), text.length);
  if (from > to) [from, to] = [to, from];
  return {
    blockIndex: newIndex,
    blockText: text.slice(0, 200),
    ...(to > from ? { from, to, text: text.slice(from, to) } : {}),
  };
}
