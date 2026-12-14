/**
 * #eps9wgvi: finding a stroke's block from the document (no layout) gives exactly
 * matchBlockIndex's answer over every measured block, and reads only the blocks it passes.
 */
import { describe, expect, it } from "vitest";
import { schema } from "@tiptap/pm/schema-basic";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { PageInkRange } from "@gumply/core";
import { anchorText, matchBlockIndex, matchBlockIndexInDoc, type InkBlock } from "../src/components/page-ink-anchor.js";
import { blocksExcept, probeBlocks } from "./support/visit-probe.js";

const docOf = (texts: string[]) =>
  schema.node("doc", null, texts.map((text) => schema.node("paragraph", null, text ? [schema.text(text)] : [])));
/** The blocks measureBlocks used to build: every top-level block, with its capped text. */
const measured = (doc: PMNode): InkBlock[] => {
  const out: InkBlock[] = [];
  doc.forEach((child) => out.push({ left: 0, top: 0, text: anchorText(child) }));
  return out;
};

describe("matchBlockIndexInDoc (#eps9wgvi)", () => {
  it("equals matchBlockIndex on every stored index and text, with repeated and empty blocks, and indices past the end", () => {
    const texts = ["", "a", "b", "", "a", "c", "", "a", "b", "", "long ".repeat(60)];
    const doc = docOf(texts);
    const candidates = [...new Set([...texts.map((text) => text.slice(0, 200)), "gone", undefined])];
    let checked = 0;
    for (let blockIndex = 0; blockIndex < texts.length + 3; blockIndex += 1) {
      for (const blockText of candidates) {
        const range: PageInkRange = blockText === undefined ? { blockIndex } : { blockIndex, blockText };
        expect(matchBlockIndexInDoc(doc, range), `${blockIndex} ${JSON.stringify(blockText)}`).toBe(matchBlockIndex(measured(doc), range));
        checked += 1;
      }
    }
    expect(matchBlockIndexInDoc(doc, undefined)).toBe(matchBlockIndex(measured(doc), undefined));
    expect(matchBlockIndexInDoc(doc, {})).toBe(matchBlockIndex(measured(doc), {}));
    expect(checked).toBeGreaterThan(80);
  });

  it("reads only the blocks between the stored index and the match", () => {
    const texts = Array.from({ length: 200 }, (_, i) => `Line ${i}`);
    // A block inserted above moved "Line 100" from index 100 to 101.
    const doc = docOf([...texts.slice(0, 50), "new", ...texts.slice(50)]);
    const probe = probeBlocks(blocksExcept(doc, 99, 100, 101));
    expect(matchBlockIndexInDoc(doc, { blockIndex: 100, blockText: "Line 100" })).toBe(101);
    expect(probe.count).toBe(0);
  });
});
