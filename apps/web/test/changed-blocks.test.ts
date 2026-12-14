import { schema } from "@tiptap/pm/schema-basic";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { changedBlocks, changedBlocksMapping } from "../src/editor/changed-blocks.js";
import { wholeDocReplace } from "./support/visit-probe.js";

const p = (text: string) => schema.node("paragraph", null, text ? [schema.text(text)] : []);
const stateOf = (...texts: string[]) => EditorState.create({ schema, doc: schema.node("doc", null, texts.map(p)) });
/** Start of top-level block `index`. */
const at = (state: EditorState, index: number) => {
  let pos = 0;
  for (let i = 0; i < index; i += 1) pos += state.doc.child(i).nodeSize;
  return pos;
};

describe("changedBlocks: the top-level blocks a change touched, from the documents (#eps9wgvi)", () => {
  it("a local insert: just that block", () => {
    const state = stateOf("one", "two", "three");
    const next = state.apply(state.tr.insertText("X", at(state, 1) + 2));
    expect(changedBlocks(state.doc, next.doc)).toEqual({ from: at(state, 1), toOld: at(state, 2), toNew: at(state, 2) + 1 });
  });

  it("a whole-document replace (a y-prosemirror remote edit) that changes one block: just that block", () => {
    const state = stateOf("one", "two", "three");
    const tr = wholeDocReplace(state, 1, p("twoX"));
    // The step map covers everything; the comparison doesn't.
    const step = tr.steps[0] as unknown as { from: number; to: number };
    expect([tr.steps.length, step.from, step.to]).toEqual([1, 0, state.doc.content.size]);
    const next = state.apply(tr);
    expect(changedBlocks(state.doc, next.doc)).toEqual({ from: at(state, 1), toOld: at(state, 2), toNew: at(state, 2) + 1 });
  });

  it("a repeated character in equal neighbours still covers just the edited block", () => {
    const state = stateOf("aa", "aa", "aa");
    const next = state.apply(state.tr.insertText("a", at(state, 1) + 1));
    expect(changedBlocks(state.doc, next.doc)).toEqual({ from: at(state, 1), toOld: at(state, 2), toNew: at(state, 2) + 1 });
  });

  it("an equal block that is a new object counts as changed (a wider rescan, never a missed one)", () => {
    const state = stateOf("one", "two", "three");
    const next = state.apply(wholeDocReplace(state, 1, p("two")));
    expect(changedBlocks(state.doc, next.doc)).toEqual({ from: at(state, 1), toOld: at(state, 2), toNew: at(state, 2) });
  });

  it("a block inserted or deleted between two others: an empty old or new range", () => {
    const state = stateOf("one", "three");
    const inserted = state.apply(state.tr.insert(at(state, 1), p("two")));
    expect(changedBlocks(state.doc, inserted.doc)).toEqual({ from: at(state, 1), toOld: at(state, 1), toNew: at(state, 1) + 5 });
    expect(changedBlocks(inserted.doc, state.doc)).toEqual({ from: at(state, 1), toOld: at(state, 1) + 5, toNew: at(state, 1) });
  });

  it("an edit that joins two blocks covers both", () => {
    const state = stateOf("one", "two", "three");
    const next = state.apply(state.tr.join(at(state, 2)));
    expect(changedBlocks(state.doc, next.doc)).toEqual({ from: at(state, 1), toOld: at(state, 3), toNew: at(state, 3) - 2 });
  });

  it("no change, or a selection-only transaction: null", () => {
    const state = stateOf("one", "two");
    expect(changedBlocks(state.doc, state.doc)).toBeNull();
    const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 2)));
    expect(changedBlocks(state.doc, selected.doc)).toBeNull();
  });

  it("everything replaced, or the document emptied: the whole range", () => {
    const state = stateOf("one", "two");
    const fresh = EditorState.create({ schema, doc: schema.node("doc", null, [p("one"), p("two")]) });
    expect(changedBlocks(state.doc, fresh.doc)).toEqual({ from: 0, toOld: 10, toNew: 10 });
    const emptied = state.apply(state.tr.delete(0, state.doc.content.size));
    const change = changedBlocks(state.doc, emptied.doc)!;
    expect([change.from, change.toOld]).toEqual([0, 10]);
  });

  it("answers a pair of documents once: plugins asking in the same transaction share the answer", () => {
    const state = stateOf("one", "two", "three");
    const next = state.apply(state.tr.insertText("X", at(state, 1) + 2));
    const first = changedBlocks(state.doc, next.doc);
    expect(changedBlocks(state.doc, next.doc)).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    // Another new document from the same old one is answered afresh.
    const other = state.apply(state.tr.insertText("Y", at(state, 2) + 2));
    expect(changedBlocks(state.doc, other.doc)).toEqual({ from: at(state, 2), toOld: at(state, 3), toNew: at(state, 3) + 1 });
  });

  it("its mapping drops positions inside the changed blocks and shifts the ones after", () => {
    const state = stateOf("one", "two", "three");
    const next = state.apply(wholeDocReplace(state, 1, p("twoXX")));
    const mapping = changedBlocksMapping(changedBlocks(state.doc, next.doc)!);
    expect(mapping.map(2)).toBe(2);
    expect(mapping.mapResult(at(state, 1) + 2).deleted).toBe(true);
    expect(mapping.map(at(state, 2) + 3)).toBe(at(state, 2) + 5);
  });
});
