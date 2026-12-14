/**
 * #eps9wgvi: the columns plugins (cleanup after a change, the width layout) look only at the
 * top-level blocks an edit changed, found by comparing the documents, not at every block.
 * Their behaviour on the rows the edit did change stays as it was.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import type { DecorationSet } from "@tiptap/pm/view";
import { BLOCK_MOVE_META } from "../src/lib/blocks.js";
import { columnsCleanup, columnsLayout } from "../src/editor/columns/commands.js";
import { makeEditor, setupDom } from "./support/editor.js";
import { blocksExcept, probeBlocks, wholeDocReplace } from "./support/visit-probe.js";

beforeAll(() => {
  setupDom();
  // The columns node view places its handles in a frame; jsdom has none.
  (globalThis as unknown as { requestAnimationFrame: (run: () => void) => number }).requestAnimationFrame = (run) =>
    setTimeout(run, 0) as unknown as number;
});

const ROW = (i: number, widths = false) =>
  `:::: {.columns}\n::: {.column${widths ? " width=30%" : ""}}\nLeft ${i}\n:::\n::: {.column${widths ? " width=70%" : ""}}\nRight ${i}\n:::\n::::`;
const PAGE = Array.from({ length: 6 }, (_, i) => `Para ${i}\n\n${ROW(i, i % 2 === 0)}`).join("\n\n");

const indexOf = (doc: PMNode, test: (node: PMNode) => boolean) => {
  let found = -1;
  doc.forEach((child, _offset, index) => {
    if (found < 0 && test(child)) found = index;
  });
  if (found < 0) throw new Error("no such block");
  return found;
};
const startOf = (doc: PMNode, index: number) => {
  let pos = 0;
  for (let i = 0; i < index; i += 1) pos += doc.child(i).nodeSize;
  return pos;
};
const rowOf = (n: number) => (node: PMNode) => node.type.name === "columns" && node.textContent.includes(`Left ${n}`);
/** The cleanup's output for these transactions, or null. */
const cleanup = (state: EditorState, next: EditorState, trs: Transaction[]) =>
  columnsCleanup.spec.appendTransaction!(trs, state, next) as Transaction | null;
const layout = (state: EditorState) =>
  ((columnsLayout.getState(state) as DecorationSet).find() ?? [])
    .map((d) => `${d.from}-${d.to}:${(d as unknown as { type: { attrs: { style: string } } }).type.attrs.style}`)
    .sort();

describe("columns after an edit (#eps9wgvi)", () => {
  let editor: Editor;
  beforeAll(() => {
    editor = makeEditor(PAGE);
  });
  // The page with the layout plugin only, so `apply` runs no cleanup before the call under test.
  const bare = () => EditorState.create({ doc: editor.state.doc, plugins: [columnsLayout] });

  describe("cleanup", () => {
    it("a row a change leaves with one column dissolves into its blocks", () => {
      const state = bare();
      const row = indexOf(state.doc, rowOf(2));
      const rowPos = startOf(state.doc, row);
      const first = state.doc.child(row).child(0).nodeSize;
      const tr = state.tr.delete(rowPos + 1 + first, rowPos + state.doc.child(row).nodeSize - 1);
      const next = state.apply(tr);
      const out = cleanup(state, next, [tr])!;
      expect(out).not.toBeNull();
      expect(out.doc.child(row).type.name).toBe("paragraph");
      expect(out.doc.child(row).textContent).toBe("Left 2");
    });

    it("a column a block move emptied goes; one a plain edit emptied stays", () => {
      const state = bare();
      const row = indexOf(state.doc, rowOf(3));
      const rowPos = startOf(state.doc, row);
      // Empty the left column's only paragraph's text and then the paragraph itself (a move takes it).
      const left = state.doc.child(row).child(0);
      const paragraphFrom = rowPos + 2;
      const moved = state.tr.delete(paragraphFrom, paragraphFrom + left.child(0).nodeSize).setMeta(BLOCK_MOVE_META, true);
      const afterMove = state.apply(moved);
      const leftNow = afterMove.doc.child(row).child(0);
      // ProseMirror keeps a column valid: if it refilled it with an empty paragraph, it's empty.
      expect(leftNow.textContent).toBe("");
      const out = cleanup(state, afterMove, [moved]);
      expect(out).not.toBeNull();
      // The emptied column went and the row, now one column, dissolved.
      expect(out!.doc.child(row).textContent).toBe("Right 3");
      const plain = state.tr.delete(paragraphFrom, paragraphFrom + left.child(0).nodeSize);
      expect(cleanup(state, state.apply(plain), [plain])).toBeNull();
    });

    it("a one-column row from a file is left as written when an edit elsewhere happens", () => {
      const lone = makeEditor(`Intro\n\n:::: {.columns}\n::: {.column}\nOnly\n:::\n::::\n\nOutro`);
      const state = EditorState.create({ doc: lone.state.doc });
      const tr = state.tr.insertText("x", 2);
      expect(cleanup(state, state.apply(tr), [tr])).toBeNull();
    });

    it("a local edit in a paragraph looks at no row", () => {
      const state = bare();
      const at = indexOf(state.doc, (n) => n.textContent === "Para 4");
      const tr = state.tr.insertText("x", startOf(state.doc, at) + 2).setMeta(BLOCK_MOVE_META, true);
      void tr.selection;
      const next = state.apply(tr);
      const probe = probeBlocks(blocksExcept(next.doc, at));
      expect(cleanup(state, next, [tr])).toBeNull();
      expect(probe.count).toBe(0);
    });

    it("a remote edit (a whole-document replace) to one paragraph looks at no row", () => {
      const state = bare();
      const at = indexOf(state.doc, (n) => n.textContent === "Para 1");
      const edited = state.doc.child(at).type.create(state.doc.child(at).attrs, state.schema.text("Para 1 remote"));
      const tr = wholeDocReplace(state, at, edited);
      const next = state.apply(tr);
      const probe = probeBlocks(blocksExcept(next.doc, at));
      expect(cleanup(state, next, [tr])).toBeNull();
      expect(probe.count).toBe(0);
    });
  });

  describe("layout", () => {
    const fresh = (doc: PMNode) => layout(EditorState.create({ doc, plugins: [columnsLayout] }));

    it("a local edit in a paragraph, and a remote whole-document replace, look at no row but its neighbours", () => {
      const state = bare();
      const at = indexOf(state.doc, (n) => n.textContent === "Para 4");
      const tr = state.tr.insertText("x", startOf(state.doc, at) + 2);
      void tr.selection;
      // ProseMirror's DecorationSet.map rebuilds a decorated block that touches the changed range
      // (its range ends are inclusive) and checks its decorations: the neighbours may be read,
      // nothing further away.
      let probe = probeBlocks(blocksExcept(state.doc, at - 1, at, at + 1));
      const next = state.apply(tr);
      expect(probe.count).toBe(0);
      expect(layout(next)).toEqual(fresh(next.doc));

      const remote = wholeDocReplace(next, at, next.doc.child(at).type.create(null, next.schema.text("Para 4 remote")));
      probe = probeBlocks(blocksExcept(next.doc, at - 1, at, at + 1));
      const after = next.apply(remote);
      expect(probe.count).toBe(0);
      expect(layout(after)).toEqual(fresh(after.doc));
    });

    it("always equals a full layout: widths edited, rows inserted, deleted and dissolved", () => {
      let state = bare();
      const edits: Array<(s: EditorState) => Transaction> = [
        (s) => {
          const row = indexOf(s.doc, rowOf(1));
          return s.tr.setNodeMarkup(startOf(s.doc, row) + 1, undefined, { ...s.doc.child(row).child(0).attrs, width: 40 });
        },
        (s) => s.tr.insert(startOf(s.doc, 2), s.doc.child(indexOf(s.doc, rowOf(0)))),
        (s) => {
          const row = indexOf(s.doc, rowOf(4));
          return s.tr.delete(startOf(s.doc, row), startOf(s.doc, row + 1));
        },
        (s) => s.tr.insertText("typed", 2),
        (s) => s.tr.delete(0, s.doc.content.size),
      ];
      for (const edit of edits) {
        state = state.apply(edit(state));
        expect(layout(state)).toEqual(fresh(state.doc));
      }
    });
  });
});
