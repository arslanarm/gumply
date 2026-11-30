/**
 * Block anchoring for page ink (step 3, plan/page-ink). A stroke stays at
 * absolute points in the content column but remembers the top-level block it
 * was drawn over and that block's top-left at the time. When the block moves
 * (an edit above it, a resize), the stroke moves by the same delta.
 */
import type { PageInkRange } from "@gumply/core";

export interface InkBlock {
  /** The block's top-left in the ink layer's coordinates. */
  left: number;
  top: number;
  /** The block's plain text, for re-finding it after an edit. */
  text: string;
}

/** The block a stroke belongs to: its stored index while the text still matches, else the text. */
export function matchBlock(blocks: readonly InkBlock[], range: PageInkRange | undefined): InkBlock | null {
  if (!range || range.blockIndex === undefined) return null;
  const at = blocks[range.blockIndex];
  if (at && (range.blockText === undefined || at.text === range.blockText)) return at;
  if (range.blockText !== undefined) {
    // Repeated lines and empty paragraphs share text: pick the one nearest the
    // stored index, not the first match anywhere in the note.
    let best: InkBlock | null = null;
    let bestDistance = Infinity;
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      if (!block || block.text !== range.blockText) continue;
      const distance = Math.abs(index - (range.blockIndex ?? 0));
      if (distance < bestDistance) {
        best = block;
        bestDistance = distance;
      }
    }
    if (best !== null) return best;
  }
  return null;
}

/** How far a stroke moves when its block moved (none when it has no anchor). */
export function anchorDelta(range: PageInkRange | undefined, block: InkBlock | null): [number, number] {
  if (!range || range.blockIndex === undefined || range.anchorX === undefined || range.anchorY === undefined || !block) return [0, 0];
  return [block.left - range.anchorX, block.top - range.anchorY];
}
