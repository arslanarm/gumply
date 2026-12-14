/**
 * #eps9wgvi: the inline #tag chips and the ` ^id` chips rescan only the top-level blocks an edit
 * changed, found by comparing the documents. Step maps would cover the whole page for a
 * y-prosemirror remote edit (one step over the whole document).
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, type Plugin, type Transaction } from "@tiptap/pm/state";
import type { DecorationSet } from "@tiptap/pm/view";
import { TagChips } from "../src/editor/tag-chip.js";
import { BlockIdChips, blockIdChipDecorations } from "../src/editor/page-embed/block-ids.js";
import { createEditor, setupDom } from "./support/editor.js";
import { blocksExcept, probeBlocks, wholeDocReplace } from "./support/visit-probe.js";

beforeAll(() => setupDom());

const PAGE = Array.from({ length: 20 }, (_, i) => (i % 3 === 0 ? `Note ${i} #tag${i} here ^id${i}` : `Plain ${i}`)).join("\n\n");

const startOf = (doc: PMNode, index: number) => {
  let pos = 0;
  for (let i = 0; i < index; i += 1) pos += doc.child(i).nodeSize;
  return pos;
};
const spans = (set: DecorationSet | undefined) => (set?.find() ?? []).map((d) => `${d.from}-${d.to}`).sort();

const cases: Array<{ name: string; plugin: () => Plugin; full: (doc: PMNode) => string[] }> = [
  {
    name: "tag chips",
    plugin: () => TagChips.config.addProseMirrorPlugins!.call({} as never)[0]!,
    full: (doc) => {
      const p = TagChips.config.addProseMirrorPlugins!.call({} as never)[0]!;
      return spans(p.getState(EditorState.create({ doc, plugins: [p] })) as DecorationSet);
    },
  },
  {
    name: "block id chips",
    plugin: () => BlockIdChips.config.addProseMirrorPlugins!.call({ editor: null } as never)[0]!,
    full: (doc) => spans(blockIdChipDecorations(doc)),
  },
];

describe.each(cases)("$name after an edit (#eps9wgvi)", ({ plugin, full }) => {
  let doc: PMNode;
  beforeAll(() => {
    const editor = createEditor(PAGE);
    doc = editor.state.doc;
    editor.destroy();
  });
  const stateOf = () => {
    const p = plugin();
    return { state: EditorState.create({ doc, plugins: [p] }), p };
  };
  const applyProbed = (state: EditorState, tr: Transaction, edited: number) => {
    void tr.selection;
    const probe = probeBlocks(blocksExcept(state.doc, edited));
    const next = state.apply(tr);
    return { next, visits: probe.count };
  };

  it("a whole-document replace (a remote edit) that changes one block rescans only that block", () => {
    const { state, p } = stateOf();
    const edited = state.doc.child(6).type.create(state.doc.child(6).attrs, state.schema.text("Remote #fresh text ^new1"));
    const { next, visits } = applyProbed(state, wholeDocReplace(state, 6, edited), 6);
    expect(visits).toBe(0);
    expect(spans(p.getState(next) as DecorationSet)).toEqual(full(next.doc));
  });

  it("a local insert rescans only that block", () => {
    const { state, p } = stateOf();
    const { next, visits } = applyProbed(state, state.tr.insertText(" #more", startOf(state.doc, 9) + 3), 9);
    expect(visits).toBe(0);
    expect(spans(p.getState(next) as DecorationSet)).toEqual(full(next.doc));
  });

  it("always equals a full scan: chips made, broken, split, joined, deleted and turned into code", () => {
    let { state, p } = stateOf();
    const edits: Array<(s: EditorState) => Transaction> = [
      (s) => s.tr.insertText(" ", startOf(s.doc, 0) + 9),
      (s) => s.tr.insertText(" #x ^y", startOf(s.doc, 1) + 8),
      (s) => s.tr.split(startOf(s.doc, 3) + 5),
      (s) => s.tr.join(startOf(s.doc, 5)),
      (s) => s.tr.delete(startOf(s.doc, 7), startOf(s.doc, 10)),
      (s) => s.tr.setBlockType(startOf(s.doc, 6) + 1, startOf(s.doc, 6) + 2, s.schema.nodes.codeBlock!),
      (s) => wholeDocReplace(s, 2, s.doc.child(0)),
      (s) => s.tr.delete(0, s.doc.content.size),
    ];
    for (const [n, edit] of edits.entries()) {
      state = state.apply(edit(state));
      expect(spans(p.getState(state) as DecorationSet), `edit ${n}`).toEqual(full(state.doc));
    }
  });
});
