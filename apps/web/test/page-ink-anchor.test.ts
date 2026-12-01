import { describe, expect, it } from "vitest";
import { Transform } from "@tiptap/pm/transform";
import { defaultMarkdownParser } from "prosemirror-markdown";
import {
  anchorDelta,
  matchBlock,
  matchBlockIndex,
  plainOffsetOf,
  pmPosForOffset,
  remapRange,
  startOfChild,
  topLevelIndex,
  anchorLineIndex,
  type InkBlock,
  type InkLineBox,
} from "../src/components/page-ink-anchor.js";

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

  it("matches a long block by its capped text after an insertion above it", () => {
    const long = "a".repeat(240).slice(0, 200);
    const shifted: InkBlock[] = [{ left: 0, top: 0, text: "Inserted" }, { left: 0, top: 40, text: long }];
    expect(matchBlockIndex(shifted, { blockIndex: 1, blockText: long, anchorX: 0, anchorY: 0 })).toBe(1);
  });

  it("picks the nearest of repeated texts (empty paragraphs) to the stored index", () => {
    const repeated: InkBlock[] = [
      { left: 0, top: 0, text: "" },
      { left: 0, top: 40, text: "" },
      { left: 0, top: 80, text: "" },
      { left: 0, top: 120, text: "Last" },
    ];
    expect(matchBlock(repeated, { blockIndex: 2, blockText: "", anchorX: 0, anchorY: 80 })).toEqual(repeated[2]);
  });

  it("falls back to absolute (no block) when the text is gone and nothing matches", () => {
    expect(matchBlock(blocks, { blockIndex: 1, blockText: "Gone", anchorX: 0, anchorY: 40 })).toBeNull();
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

describe("top-level block indexing", () => {
  it("uses the list, not its item, for a position inside a list item", () => {
    const doc = defaultMarkdownParser.parse("- one\n- two\n\nAfter\n");
    const list = doc.child(0);
    const item = list.child(1);
    const insideSecondItem = startOfChild(doc, 0) + list.child(0).nodeSize + 2;
    expect(insideSecondItem).toBeLessThan(startOfChild(doc, 1));
    expect(topLevelIndex(doc, insideSecondItem)).toBe(0);
    expect(doc.child(0).textContent).toBe("onetwo");
    expect(item.textContent).toBe("two");
  });

  it("returns the top-level child start and clamps an end position", () => {
    const doc = defaultMarkdownParser.parse("Intro\n\n- one\n- two\n");
    expect(startOfChild(doc, 0)).toBe(0);
    expect(startOfChild(doc, 1)).toBe(doc.child(0).nodeSize);
    expect(topLevelIndex(doc, doc.content.size)).toBe(doc.childCount - 1);
    expect(topLevelIndex({ childCount: 0 } as unknown as Parameters<typeof topLevelIndex>[0], 0)).toBeNull();
  });
});

describe("plain text offsets in a top-level block", () => {
  const textPos = (doc: ReturnType<typeof defaultMarkdownParser.parse>, needle: string) => {
    let found = -1;
    doc.descendants((node, pos) => {
      if (found >= 0) return false;
      if (node.isText && node.text === needle) found = pos;
      return true;
    });
    if (found < 0) throw new Error(`not found: ${needle}`);
    return found;
  };

  it("maps a paragraph position both ways", () => {
    const doc = defaultMarkdownParser.parse("hello world\n");
    expect(plainOffsetOf(doc, 0, 6)).toBe(5);
    expect(pmPosForOffset(doc, 0, 5)).toBe(6);
  });

  it("maps a position inside a list item to the top-level list text", () => {
    const doc = defaultMarkdownParser.parse("- one\n- two\n\nAfter\n");
    const two = textPos(doc, "two");
    expect(plainOffsetOf(doc, 0, two + 2)).toBe(5);
    expect(pmPosForOffset(doc, 0, 5)).toBe(two + 2);
  });

  it("returns the matched block index, or null when no text matches", () => {
    expect(matchBlockIndex(blocks, { blockIndex: 1, blockText: "Second", anchorX: 0, anchorY: 0 })).toBe(1);
    expect(matchBlockIndex(blocks, { blockIndex: 1, blockText: "Gone", anchorX: 0, anchorY: 0 })).toBeNull();
  });
});

describe("remapRange through a document change", () => {
  const range = { blockIndex: 0, from: 11, to: 16, text: "gamma", anchorX: 0, anchorY: 0, charX: 0, charY: 0 };

  it("shifts the offsets when text is inserted before the word", () => {
    const doc = defaultMarkdownParser.parse("alpha beta gamma\n");
    const tr = new Transform(doc);
    tr.insert(1, doc.type.schema.text("ZZ "));
    expect(remapRange(doc, tr.doc, tr.mapping, range)).toMatchObject({ blockIndex: 0, from: 14, to: 19, text: "gamma" });
  });

  it("moves to the new block when the paragraph is split before the word", () => {
    const doc = defaultMarkdownParser.parse("alpha beta gamma\n");
    const gamma = startOfChild(doc, 0) + pmPosForOffset(doc, 0, 11);
    const tr = new Transform(doc);
    tr.split(gamma);
    expect(remapRange(doc, tr.doc, tr.mapping, range)).toMatchObject({ blockIndex: 1, from: 0, to: 5, text: "gamma" });
  });

  it("keeps the block but drops the range when its text is deleted", () => {
    const doc = defaultMarkdownParser.parse("alpha beta gamma\n");
    const gamma = startOfChild(doc, 0) + pmPosForOffset(doc, 0, 11);
    const tr = new Transform(doc);
    tr.delete(gamma, gamma + 5);
    const mapped = remapRange(doc, tr.doc, tr.mapping, range);
    expect(mapped?.blockIndex).toBe(0);
    expect(mapped?.from).toBeUndefined();
    expect(mapped?.text).toBeUndefined();
  });

  it("keeps the range when two blocks are joined", () => {
    const doc = defaultMarkdownParser.parse("one\n\ntwo\n");
    const startTwo = startOfChild(doc, 1);
    const tr = new Transform(doc);
    tr.join(startTwo);
    const mapped = remapRange(doc, tr.doc, tr.mapping, {
      blockIndex: 1,
      from: 0,
      to: 3,
      text: "two",
      anchorX: 0,
      anchorY: 0,
      charX: 0,
      charY: 0,
    });
    expect(mapped).toMatchObject({ blockIndex: 0, text: "two" });
  });
});

describe("choosing the word line a stroke marks", () => {
  // Three paragraphs as the editor lays them out: a 1.6 line-height (25.6 px)
  // and a ~4.8 px gap, so the line below starts before an underline 6 px under
  // the word has ended. "lighthouse" is in the middle paragraph.
  const lines: InkLineBox[] = [
    { top: 0, bottom: 25.6, blockIndex: 0 },
    { top: 30.4, bottom: 56, blockIndex: 1 },
    { top: 60.8, bottom: 86.4, blockIndex: 2 },
  ];
  const underlineAt = (below: number) => ({ top: 56 + below, bottom: 56 + below });

  for (const below of [0, 1, 2, 4, 6, 10]) {
    it(`anchors an underline ${below} px below the word to that paragraph's line`, () => {
      const index = anchorLineIndex(lines, underlineAt(below), 1);
      expect(index).not.toBeNull();
      expect(lines[index!]?.blockIndex).toBe(1);
    });
  }

  it("keeps a strike or a circle whose centre is inside the line", () => {
    expect(lines[anchorLineIndex(lines, { top: 36, bottom: 50 }, 1)!]?.blockIndex).toBe(1);
    expect(lines[anchorLineIndex(lines, { top: 30.4, bottom: 56 }, 1)!]?.blockIndex).toBe(1);
  });

  it("does not jump to the next paragraph's line when the underline dips into its box", () => {
    // 10 px under the word: past the next line's top (60.8), still the word above.
    const index = anchorLineIndex(lines, underlineAt(10), 1);
    expect(lines[index!]?.blockIndex).toBe(1);
  });

  it("prefers the block the stroke started in on a tie", () => {
    const overlapping: InkLineBox[] = [
      { top: 0, bottom: 40, blockIndex: 0 },
      { top: 0, bottom: 40, blockIndex: 1 },
    ];
    expect(anchorLineIndex(overlapping, { top: 50, bottom: 50 }, 1)).toBe(1);
    expect(anchorLineIndex(overlapping, { top: 50, bottom: 50 }, 0)).toBe(0);
  });

  it("returns null when no line is within the band", () => {
    expect(anchorLineIndex(lines, { top: 200, bottom: 200 }, null)).toBeNull();
    expect(anchorLineIndex([], { top: 0, bottom: 0 })).toBeNull();
  });
});
