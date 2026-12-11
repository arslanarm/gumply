/**
 * #kwiis9tp: untouched blocks keep their exact source through a live session.
 *
 * A list item's spacing after its marker (`*    item`, `1.   item`, `-   [ ] task`) was never
 * recorded, so any re-serialisation wrote one space: after a live session's end commit, and
 * equally after a single-device edit to another paragraph. It is now kept on the item and
 * travels through Yjs like the other node attrs.
 */
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";

beforeAll(() => setupDom());

/** Non-canonical blocks nobody touches, then the two paragraphs the peers edit. */
const PAGE = [
  "*    spaced list item",
  "",
  "-  two-space item",
  "",
  "+ plus item",
  "",
  "1.   spaced ordered",
  "2.   second",
  "",
  "-   [ ] spaced task",
  "",
  "*    outer",
  "",
  "     *    inner",
  "",
  "Setext heading",
  "==============",
  "",
  "Hard break  ",
  "next line",
  "",
  "~~~",
  "code",
  "~~~",
  "",
  "Alpha paragraph.",
  "",
  "Beta paragraph.",
].join("\n");

function positionAfter(doc: import("@tiptap/pm/model").Node, text: string): number {
  let at = -1;
  doc.descendants((node, pos) => {
    if (node.isText && node.text === text) at = pos + text.length;
    return true;
  });
  if (at < 0) throw new Error(`no text ${text}`);
  return at;
}

function yParagraph(fragment: Y.XmlFragment, text: string): Y.XmlElement {
  for (let i = 0; i < fragment.length; i += 1) {
    const child = fragment.get(i);
    if (child instanceof Y.XmlElement && child.toString().replace(/<[^>]+>/g, "").includes(text)) return child;
  }
  throw new Error(`no paragraph with ${text}`);
}

describe("list marker spacing survives re-serialisation (#kwiis9tp)", () => {
  it("a single-device edit elsewhere keeps every untouched block byte-for-byte", () => {
    const editor = makeEditor(PAGE);
    editor.view.dispatch(editor.state.tr.insertText(" A", positionAfter(editor.state.doc, "Alpha paragraph.")));
    expect(readMarkdown(editor)).toBe(PAGE.replace("Alpha paragraph.", "Alpha paragraph. A"));
  });

  it("two Y peers: one edits another paragraph, both write every untouched block byte-for-byte", () => {
    const editor = makeEditor(PAGE);
    const base = prosemirrorToYDoc(editor.state.doc, "prosemirror");
    const a = new Y.Doc();
    const b = new Y.Doc();
    Y.applyUpdate(a, Y.encodeStateAsUpdate(base));
    // B joins from the room's state, never from its own parse.
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

    const beta = yParagraph(b.getXmlFragment("prosemirror"), "Beta paragraph.");
    const text = beta.get(beta.length - 1) as Y.XmlText;
    text.insert(text.length, " B");
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));

    const expected = PAGE.replace("Beta paragraph.", "Beta paragraph. B");
    for (const peer of [a, b]) {
      const doc = editor.schema.nodeFromJSON(yDocToProsemirrorJSON(peer, "prosemirror"));
      expect(readMarkdown(editor, doc)).toBe(expected);
    }
  });

  it("an item's own text edit keeps its spacing, and nesting keeps its meaning", () => {
    const page = "*    outer\n\n     *    inner\n\nPara.";
    const editor = makeEditor(page);
    editor.view.dispatch(editor.state.tr.insertText(" edited", positionAfter(editor.state.doc, "inner")));
    const out = readMarkdown(editor);
    expect(out).toBe("*    outer\n\n     *    inner edited\n\nPara.");
    // Read back: still one outer item holding a nested list.
    const reread = makeEditor(out).state.doc;
    const outer = reread.firstChild!;
    expect(outer.type.name).toBe("bulletList");
    expect(outer.childCount).toBe(1);
    expect(outer.firstChild!.lastChild!.type.name).toBe("bulletList");
  });

  it("a page's own wider nesting indent is kept (Obsidian's 4 spaces)", () => {
    const page = "-  item\n    - nested\n\nPara.";
    const editor = makeEditor(page);
    editor.view.dispatch(editor.state.tr.insertText(" X", positionAfter(editor.state.doc, "Para.")));
    expect(readMarkdown(editor)).toBe("-  item\n    - nested\n\nPara. X");
  });

  it("an item nested on its parent's line never takes the parent's spacing", () => {
    const doc = makeEditor("*    * inner on the same line\n\nPara.").state.doc;
    const gaps: Array<number | null> = [];
    doc.descendants((node) => {
      if (node.type.name === "listItem") gaps.push(node.attrs.markdownMarkerGap ?? null);
      return true;
    });
    expect(gaps).toEqual([4, null]);
  });

  it("a new item split off a spaced one keeps its spacing (Enter at the end, then type)", () => {
    const editor = makeEditor("-  item\n\nPara.");
    editor.commands.setTextSelection(positionAfter(editor.state.doc, "item"));
    expect(editor.commands.splitListItem("listItem")).toBe(true);
    editor.commands.insertContent("new");
    expect(readMarkdown(editor)).toBe("-  item\n-  new\n\nPara.");
  });

  it("canonical lists serialise byte-for-byte as before (one space; 2- and 3-space nesting)", () => {
    const pages = [
      "- plain item\n  - nested\n\nPara.",
      "* star item\n  * nested star\n\nPara.",
      "1. one\n   1. nested one\n2. two\n\nPara.",
      "1. one\n   - nested\n\nPara.",
      "- [ ] task\n  - [x] nested done\n\nPara.",
      "- loose one\n\n- loose two\n\nPara.",
    ];
    for (const page of pages) {
      expect(readMarkdown(makeEditor(page))).toBe(page);
      const editor = makeEditor(page);
      editor.view.dispatch(editor.state.tr.insertText(" X", positionAfter(editor.state.doc, "Para.")));
      expect(readMarkdown(editor)).toBe(page.replace("Para.", "Para. X"));
      // Nothing is recorded for one space, so a canonical list carries no new attribute.
      editor.state.doc.descendants((node) => {
        if (node.type.name === "listItem" || node.type.name === "taskItem") expect(node.attrs.markdownMarkerGap).toBeNull();
        return true;
      });
    }
  });
});
