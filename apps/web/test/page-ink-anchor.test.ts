import { describe, expect, it } from "vitest";
import { defaultMarkdownParser } from "prosemirror-markdown";
import {
  anchorDelta,
  matchBlock,
  matchDocumentBlock,
  plainOffsetOf,
  pmPosForOffset,
  startOfChild,
  topLevelIndex,
  type InkBlock,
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
    expect(matchBlock(shifted, { blockIndex: 1, blockText: long, anchorX: 0, anchorY: 0 })).toEqual(shifted[1]);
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

  it("matches the document block by nearest text when the index moved", () => {
    const doc = defaultMarkdownParser.parse("- one\n- two\n\nAfter\n");
    expect(matchDocumentBlock(doc, { blockIndex: 0, blockText: "onetwo", anchorX: 0, anchorY: 0 })).toBe(0);
    expect(matchDocumentBlock(doc, { blockIndex: 1, blockText: "Gone", anchorX: 0, anchorY: 0 })).toBeNull();
  });
});
