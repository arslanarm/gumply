/**
 * #smcensum: untouched text stays as written, after an edit elsewhere on the page.
 *
 * - Indented code inside a list item or a quote was always written back as a ``` fence (only
 *   top-level indented code was kept).
 * - The spaces after a quote's `>` were always written as one (`>  -  x` → `> -  x`,
 *   `>text` → `> text`).
 */
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";
import type { Editor } from "@tiptap/core";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { nodeFingerprint } from "../src/editor/raw-markdown/block-source.js";

beforeAll(() => setupDom());

/** Edit "Para." at the end of the page; every other block must come back byte-for-byte. */
function editElsewhere(editor: Editor): void {
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === "Para.") at = pos + "Para.".length;
    return true;
  });
  if (at < 0) throw new Error("no Para.");
  editor.view.dispatch(editor.state.tr.insertText(" X", at));
}

function keepsBytes(page: string): void {
  const editor = makeEditor(page);
  editElsewhere(editor);
  expect(readMarkdown(editor)).toBe(page.replace("Para.", "Para. X"));
}

describe("indented code inside a list item or quote (#smcensum)", () => {
  it("in a spaced list item", () => keepsBytes("*    item\n\n         code in item\n\nPara."));
  it("in a canonical list item", () => keepsBytes("- item\n\n      code in item\n\nPara."));
  it("with a blank line inside, in a list item", () => keepsBytes("- item\n\n      line one\n\n      line three\n\nPara."));
  it("in a quote, after its text", () => keepsBytes("> text\n>\n>     quoted code\n\nPara."));
  it("with a blank line inside, in a quote", () => keepsBytes("> text\n>\n>     a\n>\n>     b\n\nPara."));
  it("as a quote's first block", () => keepsBytes(">     only code\n\nPara."));

  it("stays a fence right under a block of a tight list item (it would read back as that block)", () => {
    const editor = makeEditor("- item\n- next\n\nPara.");
    const { schema } = editor;
    let itemEnd = -1;
    editor.state.doc.descendants((node, pos) => {
      if (itemEnd < 0 && node.type.name === "listItem") itemEnd = pos + node.nodeSize - 1;
      return true;
    });
    const code = schema.nodes.codeBlock!.create({ language: "", markdownFence: "indent" }, schema.text("added code"));
    editor.view.dispatch(editor.state.tr.insert(itemEnd, code));
    const out = readMarkdown(editor);
    expect(out).toContain("```");
    expect(out).toContain("added code");
  });
});

describe("the spaces after a quote's `>` (#smcensum)", () => {
  it("two spaces before a list", () => keepsBytes(">  -  x\n\nPara."));
  it("no space", () => keepsBytes(">text\n\nPara."));
  it("a gap quote holding text and code", () => keepsBytes(">  text\n>\n>      code in gap quote\n\nPara."));
  it("extra spaces before text are the text's own (not doubled)", () => keepsBytes(">   text\n>   more\n\nPara."));
  it("a quote inside a list item", () => keepsBytes("- item\n\n  >  quoted in item\n\nPara."));
  it("a gap before a nested quote", () => keepsBytes(">  > inner\n\nPara."));
  // @opus-reviewer's rows: the gap is written only where the source had it.
  it("a later paragraph keeps its own spacing (not the quote's gap added on top)", () =>
    keepsBytes(">  -  x\n>\n>  para after\n\nPara."));
  it("no space on the first line only: a canonical later line keeps its space", () => keepsBytes(">text\n> more\n\nPara."));
  it("a list keeps the gap on every one of its lines", () => keepsBytes(">  - a\n>  - b\n\nPara."));
});

describe("the spaces after `>` line by line, on an untouched quote (#smcensum review)", () => {
  // @opus-reviewer's rows at d4ba207e: a quote's first-line gap must never be put on other lines.
  it("`>text` then indented code: bytes kept, and it still reads back as code", () => {
    const page = ">text\n>\n>     code\n\nPara.";
    keepsBytes(page);
    const editor = makeEditor(page);
    editElsewhere(editor);
    const reread = makeEditor(readMarkdown(editor)).state.doc;
    const types: string[] = [];
    reread.firstChild!.forEach((child) => types.push(child.type.name));
    expect(types).toEqual(["paragraph", "codeBlock"]);
  });
  it("`>text` then a canonical list", () => keepsBytes(">text\n>\n> - x\n\nPara."));
  it("a gapped list item then a canonical one", () => keepsBytes(">  - a\n> - b\n\nPara."));
  it("a list item's lazy continuation line", () => keepsBytes(">  - a\n>    cont\n\nPara."));

  // Rows @opus-reviewer found stable at d4ba207e: they must stay that way.
  for (const page of [
    ">  text\n>\n>     code\n\nPara.",
    ">   text\n>\n> - x\n\nPara.",
    ">  - a\n>\n>  para\n>\n>  - b\n\nPara.",
    ">  > inner\n>  > more\n\nPara.",
    ">  # head\n>  text\n\nPara.",
    ">  1. a\n>  2. b\n\nPara.",
    ">  ```\n>  fenced\n>  ```\n\nPara.",
    ">text\n>\n>```\n>fenced\n>```\n\nPara.",
    "- item\n\n  >  quoted\n  >   more\n\nPara.",
  ]) it(JSON.stringify(page), () => keepsBytes(page));

  it("a lazy line (no `>`) inside a spaced quote is left as written", () => keepsBytes(">  text\nlazy line\n>  more\n\nPara."));
  it("a nested quote's own spacing, after the outer quote's marker on the same line", () => keepsBytes("> >  inner\n> >  more\n\nPara."));
  it("a nested quote's spaced list, which starts after the outer marker on its line", () =>
    keepsBytes("> >  - x\n> >  - y\n\nPara."));
  it("a `>>` quote's spaced list", () => keepsBytes(">>  - x\n>>  - y\n\nPara."));
  it("a tab after `>` isn't recorded: the quote is written canonically, as before", () => {
    const editor = makeEditor(">\ttab quote\n\nPara.");
    editElsewhere(editor);
    expect(readMarkdown(editor)).toBe("> tab quote\n\nPara. X");
  });
  it("a canonical quote records nothing", () => {
    const doc = makeEditor("> text\n> more\n>\n> - x\n\nPara.").state.doc;
    const recorded: unknown[] = [];
    doc.descendants((node) => {
      if (node.type.name === "blockquote") recorded.push(node.attrs.markdownQuoteLines, node.attrs.markdownQuoteHash);
      return true;
    });
    expect(recorded).toEqual([null, null]);
  });

  it("an edited quote is written canonically (its recorded spacing no longer applies)", () => {
    const editor = makeEditor(">  - a\n>  - b\n\nPara.");
    let at = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === "b") at = pos + 1;
      return true;
    });
    editor.view.dispatch(editor.state.tr.insertText("!", at));
    expect(readMarkdown(editor)).toBe("> - a\n> - b!\n\nPara.");
  });

  it("spacing for a different number of lines than the quote writes is never applied", () => {
    const editor = makeEditor("> one line\n\nPara.");
    let quotePos = -1;
    editor.state.doc.descendants((node, pos) => {
      if (quotePos < 0 && node.type.name === "blockquote") quotePos = pos;
      return true;
    });
    // Three recorded lines for a one-line quote, with a matching fingerprint.
    let tr = editor.state.tr.setNodeMarkup(quotePos, undefined, { ...editor.state.doc.nodeAt(quotePos)!.attrs, markdownQuoteLines: "3,3,3" });
    const quote = tr.doc.nodeAt(quotePos)!;
    tr = tr.setNodeMarkup(quotePos, undefined, { ...quote.attrs, markdownQuoteHash: nodeFingerprint(quote) });
    editor.view.dispatch(tr);
    expect(readMarkdown(editor)).toBe("> one line\n\nPara.");
  });
});

describe("canonical pages serialise exactly as before (#smcensum)", () => {
  const pages = [
    "> text\n> more\n\nPara.",
    "> > inner\n\nPara.",
    ">> inner\n\nPara.",
    "    top code\n\nPara.",
    "- item\n      not code, a lazy line\n- next\n\nPara.",
    "- plain item\n  - nested\n\nPara.",
    "1. one\n   - nested\n\nPara.",
    "- loose one\n\n- loose two\n\nPara.",
    "```\nfenced\n```\n\nPara.",
    "- item\n\n  ```\n  fenced in item\n  ```\n\nPara.",
  ];
  for (const page of pages) it(JSON.stringify(page), () => keepsBytes(page));
});

describe("through Yjs (#smcensum)", () => {
  it("a peer's edit elsewhere keeps nested indented code and the quote gap", () => {
    const page = "- item\n\n      code in item\n\n>  -  x\n\nPara.";
    const editor = makeEditor(page);
    const base = prosemirrorToYDoc(editor.state.doc, "prosemirror");
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(base));
    const doc = editor.schema.nodeFromJSON(yDocToProsemirrorJSON(peer, "prosemirror"));
    expect(readMarkdown(editor, doc)).toBe(page);
  });
});
