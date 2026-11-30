import { describe, expect, it } from "vitest";
import { anchorDelta, matchBlock, type InkBlock } from "../src/components/page-ink-anchor.js";

const blocks: InkBlock[] = [
  { left: 0, top: 0, text: "First" },
  { left: 0, top: 40, text: "Second" },
  { left: 0, top: 80, text: "Third" },
];

describe("page ink block anchoring", () => {
  it("finds the block by index while its text still matches", () => {
    expect(matchBlock(blocks, { blockIndex: 1, blockText: "Second", anchorX: 0, anchorY: 40 })).toEqual(blocks[1]);
  });

  it("re-finds a moved block by its text when the index changed", () => {
    const shifted: InkBlock[] = [{ left: 0, top: 0, text: "New" }, ...blocks];
    expect(matchBlock(shifted, { blockIndex: 1, blockText: "Second", anchorX: 0, anchorY: 40 })).toEqual(
      shifted.find((block) => block.text === "Second"),
    );
  });

  it("falls back to the block at the stored index when the text is gone", () => {
    expect(matchBlock(blocks, { blockIndex: 1, blockText: "Gone", anchorX: 0, anchorY: 40 })).toEqual(blocks[1]);
  });

  it("has no block without an anchor", () => {
    expect(matchBlock(blocks, undefined)).toBeNull();
    expect(matchBlock(blocks, { anchorX: 0, anchorY: 0 })).toBeNull();
  });

  it("moves a stroke by the block's delta, and not without an anchor", () => {
    const moved = { ...blocks[1]!, top: 90 };
    expect(anchorDelta({ blockIndex: 1, blockText: "Second", anchorX: 0, anchorY: 40 }, moved)).toEqual([0, 50]);
    expect(anchorDelta({ anchorX: 0, anchorY: 40 }, moved)).toEqual([0, 0]);
    expect(anchorDelta({ blockIndex: 1, anchorX: 0, anchorY: 40 }, null)).toEqual([0, 0]);
  });
});
