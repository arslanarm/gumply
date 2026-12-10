/** L-E3: diff3-by-line mapping onto the live Y document. */
import { beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { mapLiveEdit } from "../src/editor/live/live-map.js";

function ydoc(text: string): Y.Doc {
  const editor = makeEditor(text);
  const doc = prosemirrorToYDoc(editor.state.doc, "prosemirror");
  editor.destroy();
  return doc;
}

function serialize(doc: Y.Doc): string {
  const editor = makeEditor("");
  const json = yDocToProsemirrorJSON(doc, "prosemirror");
  const text = readMarkdown(editor, editor.schema.nodeFromJSON(json));
  editor.destroy();
  return text;
}

const BASE = "Block one.\n\nLine A.\nLine B.\n\nBlock three.";

beforeEach(() => setupDom());

describe("L-E3 live mapping", () => {
  it("maps a two-line edit inside one block without a copy", () => {
    const doc = ydoc(BASE);
    const other = "Block one.\n\nLine A2.\nLine B2.\n\nBlock three.";
    const result = mapLiveEdit(doc, BASE, BASE, other);
    expect(result.mapped).toBe(true);
    const text = serialize(doc);
    expect(text).toContain("Line A2.");
    expect(text).toContain("Line B2.");
    expect(text).toContain("Block one.");
    expect(text).toContain("Block three.");
    doc.destroy();
  });

  it("maps an outside rewrite of another block while a concurrent live edit survives", () => {
    const current = "Block one.\n\nLine A.\nLine B.\n\nBlock three, edited live.";
    const other = "Block one.\n\nLine A, edited outside.\nLine B.\n\nBlock three.";
    const doc = ydoc(current);
    const result = mapLiveEdit(doc, BASE, current, other);
    expect(result.mapped).toBe(true);
    const text = serialize(doc);
    expect(text).toContain("edited outside");
    expect(text).toContain("edited live");
    doc.destroy();
  });

  it("an unmappable whole-file rewrite is not applied to the session", () => {
    const doc = ydoc(BASE);
    const other = "A completely different page.\n\nWith no line in common.";
    const result = mapLiveEdit(doc, BASE, BASE, other);
    expect(result.mapped).toBe(false);
    expect(serialize(doc).trim()).toBe(BASE.trim());
    doc.destroy();
  });
});
