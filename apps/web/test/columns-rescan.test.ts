/**
 * #eps9wgvi: the columns plugins (cleanup after a change, the width layout) look only at the
 * top-level blocks an edit changed, found by comparing the documents, not at every block.
 * Their behaviour on the rows the edit did change stays as it was.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, Plugin, type Transaction } from "@tiptap/pm/state";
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

/**
 * The oracle: the whole-document cleanup this replaced (main before #eps9wgvi), copied as it was.
 * The cleanup must always give what it gives.
 */
const isEmptyColumn = (column: PMNode) =>
  column.childCount === 1 && column.firstChild!.type.name === "paragraph" && column.firstChild!.content.size === 0;
const cleanupEverywhere = new Plugin({
  appendTransaction(transactions, oldState, newState) {
    const changed = transactions.filter((tr) => tr.docChanged);
    if (changed.length === 0) return null;
    const moved = changed.some((tr) => tr.getMeta(BLOCK_MOVE_META));
    const columns = newState.schema.nodes.columns;
    if (!columns) return null;
    const back = (pos: number) => {
      let mapped = pos;
      for (let i = changed.length - 1; i >= 0; i -= 1) mapped = changed[i]!.mapping.invert().map(mapped);
      return mapped;
    };
    const emptied: number[] = [];
    if (moved) {
      newState.doc.descendants((node, pos) => {
        if (node.type !== columns) return true;
        node.forEach((column, offset) => {
          if (!isEmptyColumn(column) || node.childCount < 2) return;
          const before = oldState.doc.nodeAt(back(pos + 1 + offset));
          if (!before || before.type !== column.type || !isEmptyColumn(before)) emptied.push(pos + 1 + offset);
        });
        return true;
      });
    }
    const tr = newState.tr;
    for (const pos of emptied.sort((a, b) => b - a)) {
      const node = tr.doc.nodeAt(pos);
      if (node) tr.delete(pos, pos + node.nodeSize);
    }
    const toOld = (pos: number) => back(tr.mapping.invert().map(pos));
    const dissolve: number[] = [];
    tr.doc.descendants((node, pos) => {
      if (node.type !== columns) return true;
      if (node.childCount === 1) {
        const old = oldState.doc.nodeAt(toOld(pos));
        if (old && old.type === columns && old.childCount > 1) dissolve.push(pos);
      }
      return true;
    });
    for (const pos of dissolve.sort((a, b) => b - a)) {
      const row = tr.doc.nodeAt(pos);
      if (row && row.type === columns && row.childCount === 1) tr.replaceWith(pos, pos + row.nodeSize, row.firstChild!.content);
    }
    return tr.docChanged ? tr : null;
  },
});
const cleanupOracle = (state: EditorState, next: EditorState, trs: Transaction[]) =>
  cleanupEverywhere.spec.appendTransaction!(trs, state, next) as Transaction | null;

/** Move the only block of the row's column `column` up, to a block of its own just above the row. */
function moveOutAbove(state: EditorState, row: number, column: number): Transaction {
  const node = state.doc.child(row);
  let columnPos = startOf(state.doc, row) + 1;
  for (let i = 0; i < column; i += 1) columnPos += node.child(i).nodeSize;
  const block = node.child(column).child(0);
  const tr = state.tr.delete(columnPos + 1, columnPos + 1 + block.nodeSize);
  // Above the row, so the delete didn't move it.
  return tr.insert(startOf(state.doc, row), block).setMeta(BLOCK_MOVE_META, true);
}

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

    it("a block moved out of a two-column row to above it: the emptied column goes and the row, not the first block changed, dissolves", () => {
      const state = bare();
      const row = indexOf(state.doc, rowOf(5));
      const tr = moveOutAbove(state, row, 0);
      const next = state.apply(tr);
      // The moved block is the first block the change touched; the row comes after it.
      expect(next.doc.child(row).textContent).toBe("Left 5");
      expect(next.doc.child(row + 1).type.name).toBe("columns");
      const out = cleanup(state, next, [tr]);
      expect(out).not.toBeNull();
      expect(out!.doc.child(row).textContent).toBe("Left 5");
      expect(out!.doc.child(row + 1).type.name).toBe("paragraph");
      expect(out!.doc.child(row + 1).textContent).toBe("Right 5");
      expect(out!.doc.eq(cleanupOracle(state, next, [tr])!.doc)).toBe(true);
    });

    it("always gives what the whole-document cleanup gives, over a series of edits", () => {
      let state = bare();
      const edits: Array<(s: EditorState) => Transaction> = [
        (s) => moveOutAbove(s, indexOf(s.doc, rowOf(1)), 1),
        (s) => {
          // One transaction, two places: text in a paragraph, and a row's second column deleted below it.
          const row = indexOf(s.doc, rowOf(4));
          const rowPos = startOf(s.doc, row);
          const tr = s.tr.delete(rowPos + 1 + s.doc.child(row).child(0).nodeSize, rowPos + s.doc.child(row).nodeSize - 1);
          return tr.insertText("x", startOf(s.doc, indexOf(s.doc, (n) => n.textContent === "Para 2")) + 2);
        },
        (s) => {
          // A move that empties a column of a row below the first changed block, with text typed above.
          const row = indexOf(s.doc, rowOf(3));
          return moveOutAbove(s, row, 1).insertText("y", 2);
        },
        (s) => s.tr.insertText("z", startOf(s.doc, indexOf(s.doc, (n) => n.textContent === "Para 5")) + 2).setMeta(BLOCK_MOVE_META, true),
        (s) => {
          const row = indexOf(s.doc, rowOf(0));
          return wholeDocReplace(s, row, s.doc.child(row).copy(s.doc.child(row).content.cut(0, s.doc.child(row).child(0).nodeSize)));
        },
      ];
      let cleaned = 0;
      for (const edit of edits) {
        const tr = edit(state);
        const next = state.apply(tr);
        const out = cleanup(state, next, [tr]);
        const expected = cleanupOracle(state, next, [tr]);
        expect(out === null).toBe(expected === null);
        if (out && expected) {
          expect(out.doc.eq(expected.doc)).toBe(true);
          cleaned += 1;
        }
        state = out ? next.apply(out) : next;
      }
      // The series is only worth something if the cleanup acts more than once.
      expect(cleaned).toBeGreaterThanOrEqual(3);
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
