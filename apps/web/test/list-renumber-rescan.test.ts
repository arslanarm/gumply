/**
 * #eps9wgvi: renumbering an ordered list after an edit (#h5s68fvz) looks only at the top-level
 * blocks the edit changed, found by comparing the documents, not at every list in the page.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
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

/**
 * The oracle: the whole-document pass this replaced (main before #eps9wgvi), copied as it was.
 * The renumbering must always give what it gives.
 */
function writtenNumbers(list: PMNode): number[] | null {
  const numbers: number[] = [];
  let all = true;
  list.forEach((item) => {
    const value = item.attrs.markdownNumber;
    if (typeof value === "string" && /^\s*\d+$/.test(value)) numbers.push(Number(value.trim()));
    else all = false;
  });
  return all && numbers.length > 0 ? numbers : null;
}
const inSequence = (numbers: number[]) =>
  numbers.every((value, index) => index === 0 || value - numbers[index - 1]! === 0 || value - numbers[index - 1]! === 1);
function renumberEverywhere(transactions: readonly Transaction[], oldDoc: PMNode, newDoc: PMNode, tr: Transaction): boolean {
  if (!transactions.some((step) => step.docChanged) || transactions.some((step) => step.getMeta("y-sync$"))) return false;
  const back = new Mapping();
  for (const step of transactions) back.appendMapping(step.mapping);
  const inverted = back.invert();
  let changed = false;
  newDoc.descendants((node, pos) => {
    if (node.type.name !== "orderedList") return true;
    const now = writtenNumbers(node);
    if (!now || inSequence(now)) return true;
    const before = oldDoc.nodeAt(inverted.map(pos, 1));
    if (before === node) return true;
    if (before?.type === node.type) {
      const then = writtenNumbers(before);
      if (then && !inSequence(then)) return true;
    }
    let offset = pos + 1;
    node.forEach((item) => {
      tr.setNodeMarkup(offset, undefined, { ...item.attrs, markdownNumber: null });
      offset += item.nodeSize;
    });
    changed = true;
    return true;
  });
  return changed;
}

/** Move the item at `item` of the list at top-level `from` to the end of the list at `to` (above it). */
function moveItemUp(state: EditorState, from: number, item: number, to: number): Transaction {
  const source = state.doc.child(from);
  let itemPos = startOf(state.doc, from) + 1;
  for (let i = 0; i < item; i += 1) itemPos += source.child(i).nodeSize;
  const moved = source.child(item);
  const tr = state.tr.delete(itemPos, itemPos + moved.nodeSize);
  // The target is above the source, so the delete didn't move its end.
  return tr.insert(startOf(state.doc, to) + state.doc.child(to).nodeSize - 1, moved);
}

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

  it("an edit that changes several blocks renumbers a broken list that isn't the first one changed", () => {
    const state = bare();
    const above = indexOf(state.doc, "a2");
    const below = indexOf(state.doc, "a3");
    // Drag b3 from the list below up to the end of the list above: the change runs from one to
    // the other, and the list below, now 1. 3., is the last block it changed.
    const tr = moveItemUp(state, below, 1, above);
    const next = state.apply(tr);
    const out = next.tr;
    expect(renumberAfterEdit([tr], state.doc, next.doc, out)).toBe(true);
    const markdown = readMarkdown(editor, out.doc);
    expect(markdown).toContain("1. a3\n2. c3");
    expect(markdown).toContain("1. gap2\n10. ten2");
    expect(markdown).toContain("1. a5\n2. b5\n3. c5");
  });

  it("always gives what the whole-document pass gives, over a series of edits", () => {
    let state = bare();
    const edits: Array<(s: EditorState) => Transaction> = [
      (s) => moveItemUp(s, indexOf(s.doc, "a3"), 1, indexOf(s.doc, "a2")),
      (s) => moveItemUp(s, indexOf(s.doc, "a6"), 0, indexOf(s.doc, "gap5")),
      (s) => s.tr.insertText("x", startOf(s.doc, indexOf(s.doc, "Para 1")) + 2),
      (s) => {
        // One transaction, two places: text in a paragraph, and the middle item out of a list below.
        const list = indexOf(s.doc, "a7");
        const listPos = startOf(s.doc, list);
        const first = s.doc.child(list).child(0).nodeSize;
        const tr = s.tr.delete(listPos + 1 + first, listPos + 1 + first + s.doc.child(list).child(1).nodeSize);
        return tr.insertText("y", startOf(s.doc, indexOf(s.doc, "Para 4")) + 2);
      },
      (s) => {
        // Delete from inside one list to inside the next: they join into one.
        const a = indexOf(s.doc, "a0");
        const b = indexOf(s.doc, "gap0");
        return s.tr.delete(startOf(s.doc, a) + s.doc.child(a).nodeSize - 2, startOf(s.doc, b) + 2);
      },
      (s) => {
        const list = indexOf(s.doc, "a4");
        return wholeDocReplace(s, list, s.doc.child(list).copy(s.doc.child(list).content.cut(s.doc.child(list).child(0).nodeSize)));
      },
    ];
    let renumbered = 0;
    for (const edit of edits) {
      const tr = edit(state);
      const next = state.apply(tr);
      const out = next.tr;
      const expected = next.tr;
      const changed = renumberAfterEdit([tr], state.doc, next.doc, out);
      expect(changed).toBe(renumberEverywhere([tr], state.doc, next.doc, expected));
      expect(out.doc.eq(expected.doc)).toBe(true);
      if (changed) renumbered += 1;
      state = next.apply(out);
    }
    // The series is only worth something if it renumbers more than once.
    expect(renumbered).toBeGreaterThanOrEqual(3);
  });
});
