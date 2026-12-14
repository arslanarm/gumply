/**
 * #eps9wgvi: renumbering an ordered list after an edit (#h5s68fvz) looks only at the top-level
 * blocks the edit changed, found by comparing the documents, not at every list in the page.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { renumberAfterEdit } from "../src/editor/raw-markdown/list-source.js";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { blocksExcept, probeBlocks, wholeDocReplace } from "./support/visit-probe.js";

beforeAll(() => setupDom());

/** Lists numbered in sequence and out of it (on purpose), between paragraphs. */
const PAGE = Array.from({ length: 8 }, (_, i) => `Para ${i}\n\n1. a${i}\n2. b${i}\n3. c${i}\n\nBetween ${i}\n\n1. gap${i}\n10. ten${i}`).join("\n\n");

const indexOf = (doc: PMNode, text: string) => {
  let found = -1;
  doc.forEach((child, _offset, index) => {
    if (found < 0 && child.textContent.startsWith(text)) found = index;
  });
  if (found < 0) throw new Error(`no block ${text}`);
  return found;
};
const startOf = (doc: PMNode, index: number) => {
  let pos = 0;
  for (let i = 0; i < index; i += 1) pos += doc.child(i).nodeSize;
  return pos;
};

describe("ordered list renumbering after an edit (#eps9wgvi)", () => {
  let editor: Editor;
  beforeAll(() => {
    editor = makeEditor(PAGE);
  });
  // The page without plugins, so `apply` doesn't renumber before the call under test does.
  const bare = () => EditorState.create({ doc: editor.state.doc });

  it("a local edit in a paragraph looks at no list", () => {
    const state = bare();
    const at = indexOf(state.doc, "Para 3");
    const tr = state.tr.insertText("x", startOf(state.doc, at) + 2);
    const next = state.apply(tr);
    const probe = probeBlocks(blocksExcept(next.doc, at));
    expect(renumberAfterEdit([tr], state.doc, next.doc, next.tr)).toBe(false);
    expect(probe.count).toBe(0);
  });

  it("a local edit that breaks one list's sequence renumbers that list and looks at nothing else", () => {
    const state = bare();
    const list = indexOf(state.doc, "a2");
    // Delete the middle item: 1. 3. is out of sequence.
    const listPos = startOf(state.doc, list);
    const first = state.doc.child(list).child(0).nodeSize;
    const second = state.doc.child(list).child(1).nodeSize;
    const tr = state.tr.delete(listPos + 1 + first, listPos + 1 + first + second);
    const next = state.apply(tr);
    const probe = probeBlocks(blocksExcept(next.doc, list));
    const out = next.tr;
    expect(renumberAfterEdit([tr], state.doc, next.doc, out)).toBe(true);
    expect(probe.count).toBe(0);
    // Numbered again from its start; the gap list and every other list keep their numbers.
    const markdown = readMarkdown(editor, out.doc);
    expect(markdown).toContain("1. a2\n2. c2");
    expect(markdown).toContain("1. gap2\n10. ten2");
    expect(markdown).toContain("1. a5\n2. b5\n3. c5");
  });

  it("a remote edit (a whole-document replace from y-prosemirror) is left as it arrives", () => {
    const state = bare();
    const list = indexOf(state.doc, "a4");
    const shorter = state.doc.child(list).copy(state.doc.child(list).content.cut(0, state.doc.child(list).child(0).nodeSize).append(state.doc.child(list).content.cut(state.doc.child(list).child(0).nodeSize + state.doc.child(list).child(1).nodeSize)));
    const tr = wholeDocReplace(state, list, shorter);
    const next = state.apply(tr);
    const probe = probeBlocks(blocksExcept(next.doc));
    expect(renumberAfterEdit([tr], state.doc, next.doc, next.tr)).toBe(false);
    expect(probe.count).toBe(0);
  });
});
