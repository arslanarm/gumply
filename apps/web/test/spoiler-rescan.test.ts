import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, type Plugin } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { Spoiler } from "../src/editor/spoiler.js";
import { blocksExcept, probeBlocks, wholeDocReplace } from "./support/visit-probe.js";

// #eps9wgvi: the spoiler reveal plugin rescans only the blocks an edit changed, found by comparing
// the documents, so a y-prosemirror remote edit (one step over the whole doc) doesn't rescan all.
const schema = getSchema([StarterKit, Spoiler]);
const spoiler = schema.marks.spoiler!;
const plugin = () => Spoiler.config.addProseMirrorPlugins!.call({} as never)[0] as Plugin<{ ranges: Array<[number, number]> }>;

function para(i: number): PMNode {
  if (i % 3 === 0) return schema.node("paragraph", null, [schema.text(`p${i} `), schema.text(`secret ${i}`, [spoiler.create()]), schema.text(" end")]);
  return schema.node("paragraph", null, [schema.text(`plain ${i}`)]);
}
function stateOf(count: number) {
  const docNode = schema.node("doc", null, Array.from({ length: count }, (_, i) => para(i)));
  const p = plugin();
  return { state: EditorState.create({ doc: docNode, plugins: [p] }), p };
}
/** What a full scan finds (a fresh state's init): the ranges must always equal it. */
function fresh(doc: PMNode) {
  const p = plugin();
  return (p.getState(EditorState.create({ doc, plugins: [p] })) as { ranges: Array<[number, number]> }).ranges;
}
const startOf = (doc: PMNode, index: number) => {
  let pos = 0;
  for (let i = 0; i < index; i += 1) pos += doc.child(i).nodeSize;
  return pos;
};

describe("spoiler ranges after an edit (#eps9wgvi)", () => {
  it("a whole-document replace (a remote edit) that changes one block rescans only that block", () => {
    const { state, p } = stateOf(30);
    const edited = schema.node("paragraph", null, [schema.text("new "), schema.text("hidden", [spoiler.create()])]);
    const tr = wholeDocReplace(state, 10, edited);
    const probe = probeBlocks(blocksExcept(state.doc, 10));
    const next = state.apply(tr);
    expect(probe.count).toBe(0);
    expect(p.getState(next)!.ranges).toEqual(fresh(next.doc));
  });

  it("a local insert rescans only that block", () => {
    const { state, p } = stateOf(30);
    const tr = state.tr.insertText("typed", startOf(state.doc, 4) + 3);
    void tr.selection;
    const probe = probeBlocks(blocksExcept(state.doc, 4));
    const next = state.apply(tr);
    expect(probe.count).toBe(0);
    expect(p.getState(next)!.ranges).toEqual(fresh(next.doc));
  });

  it("the ranges always equal a full scan: edits before, inside and after spoilers, block splits, joins and deletes", () => {
    let { state, p } = stateOf(12);
    const edits: Array<(s: EditorState) => EditorState> = [
      (s) => s.apply(s.tr.insertText("ab", startOf(s.doc, 0) + 2)),
      (s) => s.apply(s.tr.insertText("in", startOf(s.doc, 3) + 6)),
      (s) => s.apply(s.tr.split(startOf(s.doc, 6) + 4)),
      (s) => s.apply(s.tr.join(startOf(s.doc, 2))),
      (s) => s.apply(s.tr.delete(startOf(s.doc, 4), startOf(s.doc, 6))),
      (s) => s.apply(s.tr.addMark(startOf(s.doc, 1) + 1, startOf(s.doc, 1) + 4, spoiler.create())),
      (s) => s.apply(s.tr.removeMark(0, s.doc.content.size, spoiler)),
      (s) => s.apply(wholeDocReplace(s, 2, para(3))),
    ];
    for (const edit of edits) {
      state = edit(state);
      expect(p.getState(state)!.ranges).toEqual(fresh(state.doc));
    }
  });
});
