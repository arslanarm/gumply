/**
 * #eps9wgvi: CaretPlaceholder gives exactly tiptap Placeholder's decorations for the app's
 * configuration (showOnlyCurrent, top-level blocks only), without walking every block.
 */
import { beforeAll, describe, expect, it } from "vitest";
import Placeholder from "@tiptap/extension-placeholder";
import type { Editor } from "@tiptap/core";
import { TextSelection, type EditorState, type Plugin } from "@tiptap/pm/state";
import type { DecorationSet } from "@tiptap/pm/view";
import { blocksAround, CaretPlaceholder } from "../src/editor/placeholder.js";
import { createEditor, setupDom } from "./support/editor.js";
import { blocksExcept, probeBlocks } from "./support/visit-probe.js";

beforeAll(() => setupDom());

// The app's configuration (components/Editor.tsx).
const options = {
  showOnlyCurrent: true,
  placeholder: ({ node, editor, pos }: { node: import("@tiptap/pm/model").Node; editor: Editor; pos: number }) => {
    if (node.type.name === "heading") return `Heading ${node.attrs.level}`;
    if (node.type.name !== "paragraph") return "";
    return editor.state.doc.resolve(pos + 1).depth === 1 ? "Type '/' for commands…" : "";
  },
};

const PAGES = [
  "",
  "One\n\n\n\nTwo",
  "# Title\n\nText\n\n## \n\n- item\n- \n\n> quote\n\nEnd",
  "| a | b |\n| - | - |\n| 1 | |\n\nAfter",
  "```ts\nconst a = 1;\n```\n\n\n\n1. x\n2. y",
];

function decorationsOf(editor: Editor, state: EditorState): string[] {
  const plugin = state.plugins.find((candidate) => (candidate as unknown as { key: string }).key.startsWith("placeholder$")) as Plugin;
  const set = plugin.props.decorations!.call(plugin, state) as DecorationSet | null;
  return (set?.find() ?? []).map((d) => {
    const attrs = (d as unknown as { type: { attrs: Record<string, string> } }).type.attrs;
    return `${d.from}-${d.to} ${attrs.class} [${attrs["data-placeholder"]}]`;
  });
}

describe("CaretPlaceholder (#eps9wgvi)", () => {
  it("decorates exactly as tiptap's Placeholder at every caret position, on documents with empty blocks of each kind", () => {
    let checked = 0;
    for (const page of PAGES) {
      const ours = createEditor(page, undefined, [CaretPlaceholder.configure(options)]);
      const theirs = createEditor(page, undefined, [Placeholder.configure(options)]);
      expect(theirs.state.doc.textContent).toBe(ours.state.doc.textContent);
      expect(theirs.state.doc.content.size).toBe(ours.state.doc.content.size);
      for (let pos = 0; pos <= ours.state.doc.content.size; pos += 1) {
        let selection: TextSelection;
        try {
          selection = TextSelection.create(ours.state.doc, pos);
        } catch {
          continue;
        }
        const a = ours.state.apply(ours.state.tr.setSelection(selection));
        const b = theirs.state.apply(theirs.state.tr.setSelection(TextSelection.create(theirs.state.doc, pos)));
        expect(decorationsOf(ours, a), `${JSON.stringify(page)} at ${pos}`).toEqual(decorationsOf(theirs, b));
        checked += 1;
      }
      ours.destroy();
      theirs.destroy();
    }
    expect(checked).toBeGreaterThan(50);
  });

  it("finds the blocks around a position: one inside a block, two at a boundary, none past the end", () => {
    const editor = createEditor("One\n\nTwo", undefined, []);
    const doc = editor.state.doc;
    const end = doc.child(0).nodeSize;
    expect(blocksAround(doc, 2).map((b) => b.pos)).toEqual([0]);
    expect(blocksAround(doc, end).map((b) => b.pos)).toEqual([0, end]);
    expect(blocksAround(doc, doc.content.size).map((b) => b.pos)).toEqual([end]);
    expect(blocksAround(doc, doc.content.size + 1)).toEqual([]);
    editor.destroy();
  });

  it("on a long page, looks at the caret's block only", () => {
    const page = Array.from({ length: 60 }, (_, i) => (i === 30 ? "" : `Line ${i}`)).join("\n\n");
    const editor = createEditor(page, undefined, [CaretPlaceholder.configure(options)]);
    const doc = editor.state.doc;
    let at = 0;
    for (let i = 0; i < 30; i += 1) at += doc.child(i).nodeSize;
    const state = editor.state.apply(editor.state.tr.setSelection(TextSelection.create(doc, at + 1)));
    // Block 0 is read once: "is the whole editor empty?" stops at the first block with content.
    const probe = probeBlocks(blocksExcept(doc, 0, 30));
    expect(decorationsOf(editor, state)).toHaveLength(1);
    expect(probe.count).toBe(0);
    editor.destroy();
  });
});
