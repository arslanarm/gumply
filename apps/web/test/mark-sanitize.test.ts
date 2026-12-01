import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vitest";
import { Highlight } from "../src/editor/highlight.js";
import { hasLoneSurrogate, refuseLoneSurrogate, sanitizeMarksForMarkdown, serializeMarkdownRefusingLoneSurrogate, stripFlankedMarksForAstral } from "../src/editor/raw-markdown/mark-sanitize.js";
import { Spoiler } from "../src/editor/spoiler.js";

const schema = getSchema([StarterKit, Highlight, Spoiler]);
const paragraph = (...content: ReturnType<typeof schema.text>[]) => schema.node("paragraph", null, content);
const text = (value: string, mark?: string) => schema.text(value, mark ? [schema.marks[mark]!.create()] : []);

function cleanedText(children: Array<{ text: string; mark?: string }>): string {
  const doc = schema.node("doc", null, [paragraph(...children.map((child) => text(child.text, child.mark)))]);
  return sanitizeMarksForMarkdown(doc).firstChild!.textContent;
}

describe("unpairable marks are dropped for serialization (#tzw8mjnd)", () => {
  it("drops ASCII punctuation alone after a word", () => {
    for (const mark of ["bold", "italic", "strike", "highlight", "spoiler"]) {
      expect(cleanedText([{ text: "word" }, { text: "?", mark }]), mark).toBe("word?");
    }
  });

  it("uses markdown-it's Unicode punctuation and symbol classes", () => {
    for (const [before, marked, mark] of [
      ["word", "…", "spoiler"],
      ["word", "—", "bold"],
      ["«цитата", "»", "spoiler"],
      ["price5", "€", "italic"],
    ] as const) {
      expect(cleanedText([{ text: before }, { text: marked, mark }]), `${before}${marked}`).toBe(`${before}${marked}`);
    }
  });

  it("keeps an emoji whole (no surrogate split) and drops the mark", () => {
    const doc = schema.node("doc", null, [paragraph(text("word"), text("😀", "spoiler"))]);
    const clean = sanitizeMarksForMarkdown(doc);
    expect(clean.firstChild!.textContent).toBe("word😀");
    expect([...clean.firstChild!.textContent!]).toEqual(["w", "o", "r", "d", "😀"]);
  });

  it("drops a run of punctuation/symbols right after a word (`?!`)", () => {
    expect(cleanedText([{ text: "word" }, { text: "?!", mark: "spoiler" }])).toBe("word?!");
  });

  it("keeps a mark at a line start or after a space, and keeps code", () => {
    expect(cleanedText([{ text: "?", mark: "bold" }])).toBe("?");
    expect(cleanedText([{ text: "a " }, { text: "?", mark: "bold" }])).toBe("a ?");
    expect(cleanedText([{ text: "word" }, { text: "?", mark: "code" }])).toBe("word?");
  });

  it("drops a run that ends on a symbol before a word (the closer cannot flank)", () => {
    for (const pair of [["hi😀", "bold"], ["😀", "bold"], ["hi😀", "spoiler"]] as const) {
      const doc = schema.node("doc", null, [paragraph(text("say "), text(pair[0], pair[1]), text("x"))]);
      const clean = sanitizeMarksForMarkdown(doc);
      expect(clean.firstChild!.textContent).toBe(`say ${pair[0]}x`);
      clean.firstChild!.forEach((child) => expect(child.marks, pair.join(" ")).toHaveLength(0));
    }
  });

  it("treats combining marks, ZWJ and other non-P/S as word-like (markdown-it flanking)", () => {
    expect(cleanedText([{ text: "cafe\u0301" }, { text: "😀", mark: "spoiler" }])).toBe("cafe\u0301😀");
    expect(cleanedText([{ text: "नमस्ते" }, { text: "?", mark: "bold" }])).toBe("नमस्ते?");
    expect(cleanedText([{ text: "x\u200d" }, { text: "?", mark: "bold" }])).toBe("x\u200d?");
  });

  it("keeps a mark that ends before a space", () => {
    const doc = schema.node("doc", null, [paragraph(text("say "), text("hi😀", "bold"), text(" x"))]);
    const clean = sanitizeMarksForMarkdown(doc);
    expect(clean.firstChild!.child(1).marks).toHaveLength(1);
  });

  it("treats U+FEFF as word-like (markdown-it's whitespace set, not JS \\s)", () => {
    expect(cleanedText([{ text: "a\uFEFF" }, { text: "😀", mark: "bold" }])).toBe("a\uFEFF😀");
  });

  it("reuses untouched nodes, so block-source slices still apply", () => {
    const affected = paragraph(text("word"), text("?", "bold"));
    const untouched = paragraph(text("plain"));
    const clean = sanitizeMarksForMarkdown(schema.node("doc", null, [affected, untouched]));
    expect(clean.child(1)).toBe(untouched);
  });
});

describe("lone-surrogate safety net (#tzw8mjnd)", () => {
  it("detects half a pair only", () => {
    expect(hasLoneSurrogate("word\uD83D||\uDE00||")).toBe(true);
    expect(hasLoneSurrogate("word😀")).toBe(false);
  });

  it("refuses to write a lone surrogate, but not a whole emoji", () => {
    expect(() => refuseLoneSurrogate("word\uD83D||\uDE00||")).toThrow();
    expect(() => refuseLoneSurrogate("word😀")).not.toThrow();
  });

  it("readMarkdown's serializer refuses with an injected serializer that still emits a lone surrogate", () => {
    const doc = schema.node("doc", null, [paragraph(text("word😀"))]);
    expect(() => serializeMarkdownRefusingLoneSurrogate(doc, () => "word\uD83D||\uDE00||")).toThrow();
    // A serializer that is clean on the second (astral) pass is accepted.
    let call = 0;
    const repaired = serializeMarkdownRefusingLoneSurrogate(doc, () => (call++ === 0 ? "word\uD83D" : "word😀"));
    expect(repaired).toBe("word😀");
  });

  it("drops flanked marks only in astral blocks, never across the whole page", () => {
    const astral = paragraph(text("hi😀", "bold"));
    const plain = paragraph(text("word?", "bold"));
    const doc = schema.node("doc", null, [astral, plain]);
    const once = stripFlankedMarksForAstral(doc);
    expect(once.child(0).child(0).marks).toHaveLength(0);
    expect(once.child(1).child(0).marks).toHaveLength(1);
  });
});
