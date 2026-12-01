import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vitest";
import { Highlight } from "../src/editor/highlight.js";
import { sanitizeMarksForMarkdown } from "../src/editor/raw-markdown/mark-sanitize.js";
import { Spoiler } from "../src/editor/spoiler.js";

const schema = getSchema([StarterKit, Highlight, Spoiler]);
const paragraph = (...content: ReturnType<typeof schema.text>[]) => schema.node("paragraph", null, content);
const text = (value: string, mark?: string) => schema.text(value, mark ? [schema.marks[mark]!.create()] : []);

describe("unpairable punctuation marks are dropped for serialization (#tzw8mjnd)", () => {
  it("drops bold/italic/highlight/spoiler on `?` after a word, keeping the bytes", () => {
    for (const mark of ["bold", "italic", "strike", "highlight", "spoiler"]) {
      const doc = schema.node("doc", null, [paragraph(text("word"), text("?", mark))]);
      const clean = sanitizeMarksForMarkdown(doc);
      const cleaned = clean.firstChild!;
      expect(cleaned.textContent, mark).toBe("word?");
      // Adjacent unmarked text joins into one node.
      expect(cleaned.childCount, mark).toBe(1);
      expect(cleaned.child(0).marks, mark).toHaveLength(0);
    }
  });

  it("keeps a mark that continues into a neighbouring node, and reuses untouched nodes", () => {
    const keep = paragraph(text("word"), text("?", "bold"), text("x", "bold"));
    const untouched = paragraph(text("plain"));
    const doc = schema.node("doc", null, [keep, untouched]);
    const clean = sanitizeMarksForMarkdown(doc);
    // The mark continues into `x`: the normal serializer handles it.
    expect(clean.firstChild!.child(1).marks).toHaveLength(1);
    // Untouched blocks keep their node object, so block-source slices still apply.
    expect(clean.child(1)).toBe(untouched);
  });

  it("keeps code on `?` (backticks are not flanking-sensitive)", () => {
    const doc = schema.node("doc", null, [paragraph(text("word"), text("?", "code"))]);
    const clean = sanitizeMarksForMarkdown(doc);
    expect(clean.firstChild!.child(1).marks).toHaveLength(1);
  });
});
