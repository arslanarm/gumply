import { Schema } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import { keptBlockSource, registerBlockSources } from "../src/editor/raw-markdown/block-source.js";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*", toDOM: () => ["p", 0] },
    heading: { group: "block", content: "inline*", attrs: { level: { default: 1 } }, toDOM: () => ["h1", 0] },
    text: { group: "inline" },
  },
});

const paragraph = (text: string) => schema.node("paragraph", null, text ? [schema.text(text)] : []);
const heading = (text: string) => schema.node("heading", { level: 2 }, [schema.text(text)]);

describe("untouched blocks keep their source (#2e82b7a7)", () => {
  it("remembers a block by its node object", () => {
    const first = paragraph("**<https://x.com>**");
    const second = paragraph("plain");
    const doc = schema.node("doc", null, [first, heading("Head"), second]);
    registerBlockSources(doc, [
      { kind: "paragraph", source: "**<https://x.com>**" },
      { kind: "heading", source: "## Head" },
      { kind: "paragraph", source: "plain" },
    ]);
    expect(keptBlockSource(first)).toBe("**<https://x.com>**");
    expect(keptBlockSource(second)).toBe("plain");
  });

  it("an edited block is a new node and is re-serialized; untouched siblings still keep theirs", () => {
    const first = paragraph("**<https://x.com>**");
    const second = paragraph("plain");
    registerBlockSources(schema.node("doc", null, [first, second]), [
      { kind: "paragraph", source: "**<https://x.com>**" },
      { kind: "paragraph", source: "plain" },
    ]);
    const edited = paragraph("edited");
    const next = schema.node("doc", null, [first, edited]);
    expect(keptBlockSource(edited)).toBeNull();
    expect(keptBlockSource(first)).toBe("**<https://x.com>**");
    expect(keptBlockSource(next.child(0))).toBe("**<https://x.com>**");
  });

  it("does nothing when the block counts don't pair", () => {
    const only = paragraph("x");
    registerBlockSources(schema.node("doc", null, [only]), []);
    expect(keptBlockSource(only)).toBeNull();
  });

  it("registers nothing when a kind doesn't pair (no near-pairing guess)", () => {
    const first = paragraph("a");
    const second = paragraph("b");
    registerBlockSources(schema.node("doc", null, [first, second]), [
      { kind: "paragraph", source: "a" },
      { kind: "heading", source: "## b" },
    ]);
    // Not even the first, matching entry is registered.
    expect(keptBlockSource(first)).toBeNull();
    expect(keptBlockSource(second)).toBeNull();
  });
});
