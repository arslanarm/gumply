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
