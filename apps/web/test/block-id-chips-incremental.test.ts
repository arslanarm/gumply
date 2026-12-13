/**
 * #acx8dmzx: the ` ^id` chips are updated only where an edit happened, and always end up exactly
 * as a fresh scan of the whole page would draw them.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { EditorState } from "@tiptap/pm/state";
import { TextSelection } from "@tiptap/pm/state";
import { PluginKey } from "@tiptap/pm/state";
import type { DecorationSet } from "@tiptap/pm/view";
import { blockIdChipDecorations } from "../src/editor/page-embed/block-ids.js";
import { createEditor, setupDom } from "./support/editor.js";

beforeAll(() => setupDom());

const chips = (set: DecorationSet) => set.find().map((decoration) => [decoration.from, decoration.to]).sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!);
const plugin = (state: EditorState) => {
  const found = state.plugins.find((p) => (p as unknown as { key: string }).key.startsWith("blockIdChips"));
  return (found!.getState(state) ?? (found as unknown as { spec: { key: PluginKey } }).spec.key.getState(state)) as DecorationSet;
};

describe("block id chips after edits (#acx8dmzx)", () => {
  it("match a full scan after typing, deleting, splitting, joining and a code block", () => {
    const editor = createEditor("first ^one\n\nsecond line\n\n- item ^two\n- other\n\nthird ^three\n");
    const check = (label: string) => expect(chips(plugin(editor.state)), label).toEqual(chips(blockIdChipDecorations(editor.state.doc)));
    check("opened");
    expect(chips(plugin(editor.state)).length).toBe(3);

    const endOf = (index: number) => {
      let pos = 0;
      for (let i = 0; i <= index; i += 1) pos += editor.state.doc.child(i).nodeSize;
      return pos - 1;
    };
    // Type an id at the end of "second line".
    editor.view.dispatch(editor.state.tr.insertText(" ^new", endOf(1)));
    check("typed an id");
    expect(chips(plugin(editor.state)).length).toBe(4);
    // Break the first id by typing after it.
    editor.view.dispatch(editor.state.tr.insertText(" more", endOf(0)));
    check("typed after an id");
    // Split the third block's paragraph before its id, then join it back.
    const third = editor.state.doc.child(3);
    let at = 0;
    for (let i = 0; i < 3; i += 1) at += editor.state.doc.child(i).nodeSize;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at + 1 + third.textContent.indexOf("^"))));
    editor.commands.splitBlock();
    check("split");
    editor.commands.joinBackward();
    check("joined");
    // Delete a whole block with an id, and turn another into a code block.
    editor.view.dispatch(editor.state.tr.delete(0, editor.state.doc.child(0).nodeSize));
    check("deleted a block");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 2)));
    editor.commands.setCodeBlock();
    check("code block");
    editor.commands.undo();
    check("undo");
    editor.destroy();
  });
});
