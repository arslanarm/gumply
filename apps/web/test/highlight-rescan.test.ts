import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import type { DecorationSet } from "@tiptap/pm/view";
import { beforeAll, describe, expect, it } from "vitest";
import { NotionCodeBlock } from "../src/editor/code-block.js";
import { findLanguage } from "../src/editor/code/languages.js";
import { codeHighlightKey, codeHighlightPlugin, loadGrammar } from "../src/editor/code/highlight-plugin.js";
import { blocksExcept, probeBlocks, wholeDocReplace } from "./support/visit-probe.js";

// #eps9wgvi: code highlighting recomputes only the blocks an edit changed, found by comparing the
// documents, so a y-prosemirror remote edit (one step over the whole doc) doesn't rescan all.
const schema = getSchema([StarterKit.configure({ codeBlock: false }), NotionCodeBlock]);

function block(i: number): PMNode {
  if (i % 4 === 0) return schema.node("codeBlock", { language: "ts" }, [schema.text(`const v${i}: number = ${i}; // c`)]);
  if (i % 4 === 2) {
    // A code block inside a list: nested, still inside one top-level block.
    const code = schema.node("codeBlock", { language: "ts" }, [schema.text(`let n${i} = "s";`)]);
    return schema.node("bulletList", null, [schema.node("listItem", null, [schema.node("paragraph", null, [schema.text(`item ${i}`)]), code])]);
  }
  return schema.node("paragraph", null, [schema.text(`plain ${i}`)]);
}
const stateOf = (count: number) =>
  EditorState.create({ schema, doc: schema.node("doc", null, Array.from({ length: count }, (_, i) => block(i))), plugins: [codeHighlightPlugin("codeBlock")] });

/** Decorations as comparable tuples. */
function spans(set: DecorationSet | undefined): string[] {
  return (set?.find() ?? [])
    .map((d) => `${d.from}-${d.to}:${(d as unknown as { type: { attrs: { class: string } } }).type.attrs.class}`)
    .sort();
}
/** What a full compute gives (a fresh state's init): the set must always equal it. */
const fresh = (doc: PMNode) => spans(codeHighlightKey.getState(EditorState.create({ schema, doc, plugins: [codeHighlightPlugin("codeBlock")] })));
const startOf = (doc: PMNode, index: number) => {
  let pos = 0;
  for (let i = 0; i < index; i += 1) pos += doc.child(i).nodeSize;
  return pos;
};
const applyProbed = (state: EditorState, tr: Transaction, edited: number) => {
  void tr.selection;
  const probe = probeBlocks(blocksExcept(state.doc, edited));
  const next = state.apply(tr);
  return { next, visits: probe.count };
};

describe("code highlighting after an edit (#eps9wgvi)", () => {
  beforeAll(async () => {
    await loadGrammar(findLanguage("ts")!);
  });

  it("a whole-document replace (a remote edit) that changes one code block recomputes only that block", () => {
    const state = stateOf(24);
    const edited = schema.node("codeBlock", { language: "ts" }, [schema.text("const changed = 1;")]);
    const { next, visits } = applyProbed(state, wholeDocReplace(state, 8, edited), 8);
    expect(visits).toBe(0);
    expect(spans(codeHighlightKey.getState(next))).toEqual(fresh(next.doc));
  });

  it("a local insert recomputes only that block", () => {
    const state = stateOf(24);
    const { next, visits } = applyProbed(state, state.tr.insertText(" = 7", startOf(state.doc, 4) + 8), 4);
    expect(visits).toBe(0);
    expect(spans(codeHighlightKey.getState(next))).toEqual(fresh(next.doc));
  });

  it("always equals a full compute: edits in, before and between code blocks, nested ones, inserts and deletes", () => {
    let state = stateOf(14);
    const edits: Array<(s: EditorState) => Transaction> = [
      (s) => s.tr.insertText("x", startOf(s.doc, 1) + 2),
      (s) => s.tr.insertText(" + 1", startOf(s.doc, 0) + 10),
      (s) => s.tr.insertText("q", startOf(s.doc, 2) + 6),
      (s) => s.tr.insert(startOf(s.doc, 3), block(4)),
      (s) => s.tr.delete(startOf(s.doc, 5), startOf(s.doc, 8)),
      (s) => s.tr.setNodeMarkup(startOf(s.doc, 0), undefined, { language: null }),
      (s) => wholeDocReplace(s, 6, block(8)),
      (s) => s.tr.delete(0, s.doc.content.size),
    ];
    for (const edit of edits) {
      state = state.apply(edit(state));
      expect(spans(codeHighlightKey.getState(state))).toEqual(fresh(state.doc));
    }
  });

  it("a grammar still to load stays requested when an edit elsewhere applies before the view updates", async () => {
    const plugin = codeHighlightPlugin("codeBlock");
    const go = schema.node("codeBlock", { language: "go" }, [schema.text("func main() {}")]);
    let state = EditorState.create({ schema, doc: schema.node("doc", null, [go, block(1), block(3)]), plugins: [plugin] });
    // Two transactions apply before any view sees them (e.g. appended ones); neither touches the Go block.
    state = state.apply(state.tr.insertText("x", startOf(state.doc, 1) + 2));
    state = state.apply(state.tr.insertText("y", startOf(state.doc, 2) + 2));
    const refreshed: Transaction[] = [];
    const view = { isDestroyed: false, state, dispatch: (tr: Transaction) => refreshed.push(tr) };
    plugin.spec.view!(view as never);
    await expect.poll(() => refreshed.some((tr) => tr.getMeta(codeHighlightKey) === "refresh")).toBe(true);
  });
});
