/**
 * L-E1 Must (review of e7984e6d): opening a page must not autosave it or add an undo step.
 *
 * The carry stamp is dispatched once after the parse. Without `preventUpdate` tiptap emits
 * `update` (and the app's `onUpdate` schedules an autosave), and without `addToHistory: false`
 * the attribute change becomes an undo step. The page below round-trips to different bytes (the
 * empty line inside the fenced block is dropped), so a save on open would silently rewrite the file.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { carrySourcesOnLoad } from "../src/editor/raw-markdown/source-carry.js";
import { createEditor, readMarkdown, registerSources, setupDom } from "./support/editor.js";

beforeAll(() => setupDom());

const PAGE = "Tab start\n\n```\n\n```";

function paragraph(editor: ReturnType<typeof createEditor>, text: string): PMNode {
  let found: PMNode | null = null;
  editor.state.doc.descendants((node) => {
    if (!found && node.type.name === "paragraph" && node.textContent === text) found = node;
    return !found;
  });
  if (!found) throw new Error(`no paragraph ${text}`);
  return found;
}

describe("opening a page with carried sources", () => {
  it("dispatches the stamp without an update event or an undo step", () => {
    const updates: number[] = [];
    // The fallback path: sources stamped after the view exists (#acx8dmzx stamps them before).
    const editor = createEditor(PAGE, () => updates.push(1), [], { stampBeforeView: false });
    registerSources(editor, PAGE);

    // The parse normalizes a tab to spaces: a save here would rewrite the file.
    expect(readMarkdown(editor)).not.toBe(PAGE);
    // Nothing carries the source before the stamp, so the dispatch below is real.
    expect(paragraph(editor, "Tab start").attrs.blockSource).toBeNull();

    carrySourcesOnLoad(editor);

    // The stamp ran (the paragraph now carries its source) ...
    expect(typeof paragraph(editor, "Tab start").attrs.blockSource).toBe("string");
    // ... but it emitted no tiptap update (so no autosave) and left no undo step.
    expect(updates).toHaveLength(0);
    expect(editor.can().undo()).toBe(false);
  });

  it("still emits update and undo for a real edit after the stamp", () => {
    const updates: number[] = [];
    const editor = createEditor(PAGE, () => updates.push(1));
    registerSources(editor, PAGE);
    carrySourcesOnLoad(editor);

    editor.commands.insertContent("X");
    expect(updates.length).toBeGreaterThan(0);
    expect(editor.can().undo()).toBe(true);
  });
});
