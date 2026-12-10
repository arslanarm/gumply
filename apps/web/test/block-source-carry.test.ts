/**
 * L-E1: the carried block source must never hide an edit to content held in an
 * attribute (`rawInline`, colour marks, table cells), and carried attrs must never be
 * read from pasted HTML.
 */
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { keptBlockSource, nodeFingerprint } from "../src/editor/raw-markdown/block-source.js";

beforeAll(() => setupDom());

function firstNode(editor: ReturnType<typeof makeEditor>, name: string): { pos: number; node: import("@tiptap/pm/model").Node } {
  let found: { pos: number; node: import("@tiptap/pm/model").Node } | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (!found && node.type.name === name) found = { pos, node };
    return !found;
  });
  if (!found) throw new Error(`no ${name}`);
  return found;
}

function yElement(doc: Y.Doc, name: string): Y.XmlElement {
  let found: Y.XmlElement | null = null;
  const walk = (node: Y.XmlFragment | Y.XmlElement | Y.XmlText) => {
    if (found) return;
    if (node instanceof Y.XmlElement) {
      if (node.nodeName === name) {
        found = node;
        return;
      }
    }
    if (!(node instanceof Y.XmlText)) for (let i = 0; i < node.length; i += 1) walk(node.get(i)!);
  };
  walk(doc.getXmlFragment("prosemirror"));
  if (!found) {
    const names: string[] = [];
    const dump = (node: Y.XmlFragment | Y.XmlElement | Y.XmlText) => {
      if (node instanceof Y.XmlElement) names.push(node.nodeName);
      if (!(node instanceof Y.XmlText)) for (let i = 0; i < node.length; i += 1) dump(node.get(i)!);
    };
    dump(doc.getXmlFragment("prosemirror"));
    throw new Error(`no Y ${name}; saw ${names.join(",")}`);
  }
  return found;
}

describe("an attribute-held edit is never hidden by a carried source (must 1)", () => {
  it("a local rawInline edit in a paragraph is written", () => {
    const editor = makeEditor("Press <kbd>x</kbd> here.\n\nUntouched __bold__ block.");
    const { pos, node } = firstNode(editor, "rawInline");
    editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, source: "<kbd>y</kbd>" }));
    const out = readMarkdown(editor);
    expect(out).toContain("<kbd>y</kbd>");
    expect(out).not.toContain("<kbd>x</kbd>");
    // The other block still keeps its exact bytes.
    expect(out).toContain("Untouched __bold__ block.");
  });

  it("the same edit arriving through Yjs is written", () => {
    const editor = makeEditor("Press <kbd>x</kbd> here.\n\nUntouched __bold__ block.");
    const doc = prosemirrorToYDoc(editor.state.doc, "prosemirror");
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
    yElement(remote, "rawInline").setAttribute("source", "<kbd>y</kbd>");

    const json = yDocToProsemirrorJSON(remote, "prosemirror");
    const out = readMarkdown(editor, editor.schema.nodeFromJSON(json));
    expect(out).toContain("<kbd>y</kbd>");
    expect(out).not.toContain("<kbd>x</kbd>");
    expect(out).toContain("Untouched __bold__ block.");
  });

  it("a rawInline inside a table cell is written", () => {
    const editor = makeEditor("| A | B |\n|---|---|\n| <kbd>x</kbd> | b |");
    const { pos, node } = firstNode(editor, "rawInline");
    editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, source: "<kbd>y</kbd>" }));
    const out = readMarkdown(editor);
    expect(out).toContain("<kbd>y</kbd>");
    expect(out).not.toContain("<kbd>x</kbd>");
    expect(out).toContain("|");
  });

  it("a colour mark whose source changes is written, not the old source", () => {
    const editor = makeEditor("A red word.");
    const markType = editor.schema.marks.textColor;
    expect(markType).toBeDefined();
    const mark = (source: string) =>
      markType!.create({ color: "red", source, close: "</span>" }).toJSON();
    const paragraph = (source: string): Record<string, unknown> => ({
      type: "paragraph",
      attrs: { blockSource: 'A <span style="color: red;">red</span> word.', blockSourceHash: null, blockSourceId: null },
      content: [
        { type: "text", text: "A " },
        { type: "text", text: "red", marks: [mark(source)] },
        { type: "text", text: " word." },
      ],
    });
    // The hash is taken with the red source, so only the mark's source may change later.
    const before = paragraph('<span style="color: red;">');
    const stamped = { ...before, attrs: { ...(before.attrs as Record<string, unknown>) } } as typeof before;
    const hash = nodeFingerprint(editor.schema.nodeFromJSON(before));
    stamped.attrs = { ...(before.attrs as Record<string, unknown>), blockSourceHash: hash };

    const asDoc = (node: typeof stamped) => editor.schema.nodeFromJSON({ type: "doc", content: [node] });
    expect(keptBlockSource(asDoc(stamped).firstChild!)).toContain("color: red");
    const kept = readMarkdown(editor, asDoc(stamped));
    expect(kept).toContain("color: red");

    const after = paragraph('<span style="color: blue;">');
    after.attrs = { ...(before.attrs as Record<string, unknown>), blockSourceHash: hash };
    const out = readMarkdown(editor, asDoc(after));
    expect(out).toContain("color: blue");
    expect(out).not.toContain("color: red");
    expect(out).toContain("word.");
  });
});

describe("stale sources are cleared in the same dispatch (review must)", () => {
  const paragraphs = (editor: ReturnType<typeof makeEditor>) => {
    const result: Array<{ pos: number; node: import("@tiptap/pm/model").Node }> = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "paragraph") result.push({ pos, node });
      return true;
    });
    return result;
  };
  const textPos = (editor: ReturnType<typeof makeEditor>, text: string): number => {
    let at = -1;
    editor.state.doc.descendants((node, pos) => {
      if (at < 0 && node.isText && node.text?.includes(text)) at = pos + (node.text.indexOf(text) + text.length);
      return at < 0;
    });
    if (at < 0) throw new Error(`no text ${text}`);
    return at;
  };

  it("a typed edit clears the edited paragraph and keeps the untouched one", () => {
    const editor = makeEditor("First __bold__ block.\n\nSecond __italic__ block.");
    expect(paragraphs(editor).every(({ node }) => typeof node.attrs.blockSource === "string")).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText(" X", textPos(editor, "block.")));
    const [first, second] = paragraphs(editor);
    expect(first!.node.attrs.blockSource).toBeNull();
    expect(typeof second!.node.attrs.blockSource).toBe("string");
  });

  it("a deletion-only edit still clears the edited paragraph", () => {
    const editor = makeEditor("First __bold__ block.\n\nSecond block.");
    const end = textPos(editor, "First");
    editor.view.dispatch(editor.state.tr.delete(end - 1, end));
    const [first, second] = paragraphs(editor);
    expect(first!.node.attrs.blockSource).toBeNull();
    expect(typeof second!.node.attrs.blockSource).toBe("string");
  });

  it("a multi-step transaction (replace a selection) clears it", () => {
    const editor = makeEditor("First __bold__ block.\n\nSecond block.");
    const at = textPos(editor, "First");
    const tr = editor.state.tr.delete(at - 5, at).insertText("Replaced", at - 5);
    editor.view.dispatch(tr);
    const [first, second] = paragraphs(editor);
    expect(first!.node.attrs.blockSource).toBeNull();
    expect(typeof second!.node.attrs.blockSource).toBe("string");
  });

  it("an edit inside a table cell clears the table source and keeps outside paragraphs", () => {
    const editor = makeEditor("Before __bold__.\n\n| A | B |\n|---|---|\n| one | two |\n\nAfter _italic_.");
    let tableSource: unknown = "missing";
    editor.state.doc.descendants((node) => {
      if (node.type.name === "table") tableSource = node.attrs.source;
      return true;
    });
    expect(typeof tableSource).toBe("string");
    editor.view.dispatch(editor.state.tr.insertText(" X", textPos(editor, "one")));
    let afterSource: unknown = "missing";
    editor.state.doc.descendants((node) => {
      if (node.type.name === "table") afterSource = node.attrs.source;
      return true;
    });
    expect(afterSource).toBeNull();
    const stripped = paragraphs(editor).filter(({ node }) => node.textContent === "Before bold." || node.textContent === "After italic.");
    expect(stripped.length).toBeGreaterThan(0);
    for (const { node } of stripped) expect(typeof node.attrs.blockSource).toBe("string");
  });
});

describe("carried attrs never come from HTML (must 2)", () => {
  it("a pasted paragraph or table cannot smuggle a source", () => {
    const editor = makeEditor("Start.");
    editor.view.pasteHTML(
      '<p data-md-source="FORGED-PARAGRAPH" data-md-source-hash="0000000000000000">Pasted</p>' +
        '<table data-md-table-source="FORGED-TABLE" data-md-table-source-hash="0000000000000000"><tbody><tr><th><p>H</p></th></tr><tr><td><p>C</p></td></tr></tbody></table>',
    );
    let tableSource: unknown = "missing";
    editor.state.doc.descendants((node) => {
      if (node.type.name === "table") tableSource = node.attrs.source;
      return true;
    });
    expect(tableSource).toBeNull();
    const out = readMarkdown(editor);
    expect(out).not.toContain("FORGED");
    expect(out).toContain("Pasted");
    expect(out).toContain("| H |");
  });
});

describe("IME composition (L-E1 regression: image-blocks-format)", () => {
  function firstParagraph(editor: ReturnType<typeof makeEditor>) {
    let found: import("@tiptap/pm/model").Node | null = null;
    let at = -1;
    editor.state.doc.descendants((node, pos) => {
      if (!found && node.type.name === "paragraph" && node.textContent.startsWith("First")) {
        found = node;
        at = pos;
      }
      return !found;
    });
    if (!found) throw new Error("no paragraph");
    return { node: found as import("@tiptap/pm/model").Node, pos: at };
  }

  it("does not add an attribute step on a composition transaction, then clears on the next edit", () => {
    const editor = makeEditor("First __bold__ block.\n\nSecond block.");
    const before = firstParagraph(editor);
    expect(typeof before.node.attrs.blockSource).toBe("string");

    // A composition transaction carries the `composition` meta; the carry plugin must not add a
    // step during it (an extra step aborts the image block's cancelled-composition handling).
    const pos = before.pos + before.node.content.size;
    editor.view.dispatch(editor.state.tr.insertText("x", pos).setMeta("composition", 1));
    const during = firstParagraph(editor);
    expect(typeof during.node.attrs.blockSource).toBe("string");

    // A normal edit clears the now-stale source in the same dispatch, as before.
    const nextPos = during.pos + during.node.content.size;
    editor.view.dispatch(editor.state.tr.insertText("y", nextPos));
    expect(firstParagraph(editor).node.attrs.blockSource).toBeNull();
  });
});
