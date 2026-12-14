/**
 * #wxzrmm6h: the source-carry plugin (L-E1: clear a carried block or table source whose
 * fingerprint no longer matches) looks only at the top-level blocks an edit changed, found by
 * comparing the documents, not at step maps: y-prosemirror applies a remote edit as one step over
 * the whole document, which made it check every block's fingerprint on a live page.
 *
 * The carried sources are file bytes (engineering.md §1), so besides the visit counts the plugin
 * must give exactly what the whole-range pass it replaced gives, over a series of edits.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { EditorState, Plugin, type Transaction } from "@tiptap/pm/state";
import { nodeFingerprint } from "../src/editor/raw-markdown/block-source.js";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { blocksExcept, probeBlocks, wholeDocReplace } from "./support/visit-probe.js";

beforeAll(() => setupDom());

/** Paragraphs and headings whose bytes differ from what the serializer writes, so a source matters; a table too. */
const PAGE = [
  ...Array.from({ length: 8 }, (_, i) => `Para __bold__ ${i}.\n\nSecond *it* ${i}.\n\nHeading ${i}\n=========`),
  "| A | B |\n|---|---|\n| one | two |",
  "Tail __bold__ end.",
].join("\n\n");

/**
 * The oracle: the plugin as it was before #wxzrmm6h (step-map ranges, each widened by one), with
 * `changedRanges`, `clearStaleBlockSourcesAtRanges` and `clearStaleTableSourcesAtRanges` as they
 * were, copied unchanged. Composition is left out: no view composes here.
 */
function changedRanges(transactions: readonly Transaction[]): Array<[number, number]> {
  const maps = transactions.flatMap((tr) => (tr.docChanged ? tr.mapping.maps : []));
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < maps.length; i += 1) {
    maps[i]!.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      let from = newStart;
      let to = newEnd;
      for (let j = i + 1; j < maps.length; j += 1) {
        from = maps[j]!.map(from, -1);
        to = maps[j]!.map(to, 1);
      }
      ranges.push([from, to]);
    });
  }
  return ranges;
}
function clearBlocksAt(ranges: ReadonlyArray<readonly [number, number]>, tr: Transaction): boolean {
  const stale = new Set<number>();
  for (const [from, to] of ranges) {
    const start = Math.max(0, from - 1);
    const end = Math.min(tr.doc.content.size, to + 1);
    if (end <= start) continue;
    tr.doc.nodesBetween(start, end, (node, pos) => {
      if (node.type.name !== "paragraph" && node.type.name !== "heading") return true;
      if (typeof node.attrs.blockSource === "string" && node.attrs.blockSourceHash !== nodeFingerprint(node)) {
        stale.add(pos);
      }
      return true;
    });
  }
  for (const pos of stale) {
    const node = tr.doc.nodeAt(pos);
    if (!node) continue;
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, blockSource: null, blockSourceHash: null });
  }
  return stale.size > 0;
}
function clearTablesAt(ranges: ReadonlyArray<readonly [number, number]>, tr: Transaction): boolean {
  const stale = new Set<number>();
  for (const [from, to] of ranges) {
    const start = Math.max(0, from - 1);
    const end = Math.min(tr.doc.content.size, to + 1);
    if (end <= start) continue;
    tr.doc.nodesBetween(start, end, (node, pos) => {
      if (node.type.name !== "table") return true;
      if (typeof node.attrs.source === "string" && node.attrs.sourceHash !== nodeFingerprint(node)) stale.add(pos);
      return false;
    });
  }
  for (const pos of stale) {
    const node = tr.doc.nodeAt(pos);
    if (!node) continue;
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, source: null, sourceHash: null });
  }
  return stale.size > 0;
}
const oracle = new Plugin({
  appendTransaction(transactions, _oldState, newState) {
    if (!transactions.some((tr) => tr.docChanged)) return null;
    const ranges = changedRanges(transactions);
    if (ranges.length === 0) return null;
    const tr = newState.tr.setMeta("addToHistory", false);
    const blocks = clearBlocksAt(ranges, tr);
    const tables = clearTablesAt(ranges, tr);
    return blocks || tables ? tr : null;
  },
});

const indexOf = (doc: PMNode, prefix: string) => {
  let found = -1;
  doc.forEach((child, _offset, index) => {
    if (found < 0 && child.textContent.startsWith(prefix)) found = index;
  });
  if (found < 0) throw new Error(`no block ${prefix}`);
  return found;
};
const startOf = (doc: PMNode, index: number) => {
  let pos = 0;
  for (let i = 0; i < index; i += 1) pos += doc.child(i).nodeSize;
  return pos;
};
/** Position just after `text` in the top-level block starting with `prefix`. */
const after = (doc: PMNode, prefix: string, text: string) => {
  const index = indexOf(doc, prefix);
  let at = -1;
  doc.child(index).descendants((node, pos) => {
    if (at < 0 && node.isText && node.text!.includes(text)) at = pos + node.text!.indexOf(text) + text.length;
    return at < 0;
  });
  if (at < 0) throw new Error(`no text ${text}`);
  return startOf(doc, index) + 1 + at;
};
/** Every carried source in the document, in order: what the comparison checks besides the bytes. */
const sources = (doc: PMNode) => {
  const out: string[] = [];
  doc.descendants((node, pos) => {
    if (typeof node.attrs.blockSource === "string" || typeof node.attrs.source === "string") {
      out.push(`${pos}:${node.type.name}:${node.attrs.blockSource ?? node.attrs.source}:${node.attrs.blockSourceHash ?? node.attrs.sourceHash}`);
    }
    return true;
  });
  return out;
};
const hasSource = (node: PMNode) => typeof node.attrs.blockSource === "string";

describe("source carry after an edit (#wxzrmm6h)", () => {
  let editor: Editor;
  let carry: Plugin;
  beforeAll(() => {
    editor = makeEditor(PAGE);
    carry = editor.state.plugins.find((plugin) => (plugin as unknown as { key: string }).key.startsWith("markdownSourceCarry"))!;
    expect(carry).toBeTruthy();
  });
  const stateWith = (plugin: Plugin) => EditorState.create({ doc: editor.state.doc, plugins: [plugin] });

  it("the page is stamped: every paragraph and heading carries its source", () => {
    const doc = editor.state.doc;
    expect(hasSource(doc.child(indexOf(doc, "Para bold 3")))).toBe(true);
    expect(hasSource(doc.child(indexOf(doc, "Heading 3")))).toBe(true);
  });

  it("a remote edit (a whole-document replace) to one paragraph reads no other block, and clears its stale source", () => {
    const state = stateWith(carry);
    const at = indexOf(state.doc, "Para bold 3");
    const old = state.doc.child(at);
    // Another device's edit: new text, the old carried source still in the attrs.
    const edited = old.type.create(old.attrs, state.schema.text("Para remote 3."));
    const tr = wholeDocReplace(state, at, edited);
    const probe = probeBlocks(blocksExcept(state.doc, at), { attrs: true });
    const next = state.apply(tr);
    expect(probe.count).toBe(0);
    expect(hasSource(next.doc.child(at))).toBe(false);
    expect(hasSource(next.doc.child(at + 1))).toBe(true);
  });

  it("a local insert reads no other block, and clears the edited block's source", () => {
    const state = stateWith(carry);
    const at = indexOf(state.doc, "Second it 5");
    const tr = state.tr.insertText("x", after(state.doc, "Second it 5", "Second"));
    void tr.selection;
    const probe = probeBlocks(blocksExcept(state.doc, at), { attrs: true });
    const next = state.apply(tr);
    expect(probe.count).toBe(0);
    expect(hasSource(next.doc.child(at))).toBe(false);
  });

  it("a local deletion of a whole block reads no other block", () => {
    const state = stateWith(carry);
    const at = indexOf(state.doc, "Second it 6");
    const tr = state.tr.delete(startOf(state.doc, at), startOf(state.doc, at + 1));
    void tr.selection;
    const probe = probeBlocks(blocksExcept(state.doc, at), { attrs: true });
    state.apply(tr);
    expect(probe.count).toBe(0);
  });

  it("always gives what the step-map pass gives: sources and bytes, over a series of edits", () => {
    let real = stateWith(carry);
    let expected = stateWith(oracle);
    const edits: Array<[string, (s: EditorState) => Transaction]> = [
      // Split a paragraph: both halves keep the attrs, neither matches its fingerprint any more.
      ["split", (s) => s.tr.split(after(s.doc, "Para bold 0", "Para "))],
      // Join a paragraph into the one above it.
      ["join", (s) => s.tr.join(startOf(s.doc, indexOf(s.doc, "Second it 1")))],
      // Move a block from below to above another (the moved block keeps a matching source),
      // with an edit in the block the move skipped over: several blocks change, the last one stale.
      [
        "multi-block move",
        (s) => {
          const from = indexOf(s.doc, "Second it 2");
          const target = indexOf(s.doc, "Para bold 2");
          const moved = s.doc.child(from);
          const tr = s.tr.delete(startOf(s.doc, from), startOf(s.doc, from + 1));
          tr.insert(startOf(s.doc, target), moved);
          return tr.insertText("y", tr.mapping.map(after(s.doc, "Heading 2", "Heading")));
        },
      ],
      // Edit a table cell: the table's source goes; the paragraphs around keep theirs.
      ["table cell", (s) => s.tr.insertText(" X", after(s.doc, "AB", "one"))],
      // Another device's edit: one paragraph with new text and the old source, one equal block
      // that is a new object (y-prosemirror rebuilt it) whose source still matches and is kept.
      [
        "remote replace",
        (s) => {
          const stale = indexOf(s.doc, "Para bold 4");
          const rebuilt = indexOf(s.doc, "Heading 6");
          const children: PMNode[] = [];
          s.doc.forEach((child, _offset, index) => {
            if (index === stale) children.push(child.type.create(child.attrs, s.schema.text("Para remote 4.")));
            else if (index === rebuilt) children.push(child.type.create(child.attrs, child.content, child.marks));
            else children.push(child);
          });
          return s.tr.replace(0, s.doc.content.size, new Slice(Fragment.from(children), 0, 0)).setMeta("y-sync$", { isChangeOrigin: true });
        },
      ],
      // One transaction, two blocks far apart: a heading near the top and a paragraph near the end.
      [
        "two places",
        (s) => {
          const tr = s.tr.insertText("z", after(s.doc, "Tail bold", "Tail"));
          return tr.insertText("w", after(s.doc, "Heading 3", "Heading"));
        },
      ],
      // Blocks inserted above a block edited in the same transaction: the change grows by more
      // than the edited block's size, so its end in the new document is well past the old one.
      [
        "insert above an edit",
        (s) => {
          const at = indexOf(s.doc, "Para bold 5");
          const tr = s.tr.insertText("v", after(s.doc, "Para bold 5", "Para"));
          const filler = Array.from({ length: 3 }, (_, i) => s.schema.nodes.paragraph!.create(null, s.schema.text(`Filler paragraph number ${i}, long enough.`)));
          return tr.insert(startOf(s.doc, at), filler);
        },
      ],
      // Attrs only, no text: the source still matches, nothing to clear.
      [
        "kept",
        (s) => {
          const at = indexOf(s.doc, "Para bold 7");
          return s.tr.setNodeMarkup(startOf(s.doc, at), undefined, { ...s.doc.child(at).attrs });
        },
      ],
    ];
    let acted = 0;
    for (const [name, edit] of edits) {
      const before = sources(real.doc);
      real = real.apply(edit(real));
      expected = expected.apply(edit(expected));
      expect(sources(real.doc), name).toEqual(sources(expected.doc));
      expect(real.doc.eq(expected.doc), name).toBe(true);
      expect(readMarkdown(editor, real.doc), name).toBe(readMarkdown(editor, expected.doc));
      if (sources(real.doc).length < before.length) acted += 1;
    }
    // The series is only worth something if the plugin clears sources several times.
    expect(acted).toBeGreaterThanOrEqual(4);
  });

  describe("an edit while composing is checked after the composition (L-E1)", () => {
    const compose = (state: EditorState, prefix: string) =>
      state.apply(state.tr.insertText("に", after(state.doc, prefix, prefix.slice(0, 4))).setMeta("composition", 1));

    it("the deferred block is checked at its new place after a local edit above it moved it", () => {
      const at = indexOf(editor.state.doc, "Para bold 6");
      let state = compose(stateWith(carry), "Para bold 6");
      // Composing: the source is left alone for now.
      expect(hasSource(state.doc.child(at))).toBe(true);
      // The composition ends; the next edit puts a long block at the top, moving everything down.
      const long = state.schema.nodes.paragraph!.create(null, state.schema.text("A long new first paragraph ".repeat(12)));
      state = state.apply(state.tr.insert(0, long));
      expect(hasSource(state.doc.child(at + 1))).toBe(false);
      expect(hasSource(state.doc.child(at + 2))).toBe(true);
    });

    it("the same after another device's edit above it (a whole-document replace)", () => {
      const at = indexOf(editor.state.doc, "Second it 7");
      let state = compose(stateWith(carry), "Second it 7");
      const first = state.doc.child(0);
      const longer = first.type.create(first.attrs, state.schema.text("Remote: a much longer first paragraph ".repeat(12)));
      const tr = wholeDocReplace(state, 0, longer);
      // Only the edited block and the composed one are looked at: the deferred range follows its
      // block through the comparison, not the step (which would stretch it over the whole page).
      const probe = probeBlocks(blocksExcept(state.doc, 0, at), { attrs: true });
      state = state.apply(tr);
      expect(probe.count).toBe(0);
      expect(hasSource(state.doc.child(at))).toBe(false);
      expect(hasSource(state.doc.child(at + 1))).toBe(true);
    });
  });
});
