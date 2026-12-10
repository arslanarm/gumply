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

describe("L-E3 edge cases", () => {
  it("maps edits at block edges", () => {
    const base = "First line.\nSecond line.\n\nNext block.";
    const other = "First line, changed.\nSecond line.\n\nNext block.";
    const doc = ydoc(base);
    expect(mapLiveEdit(doc, base, base, other).mapped).toBe(true);
    expect(serialize(doc)).toContain("First line, changed.");
    doc.destroy();
  });

  it("keeps Cyrillic and emoji text", () => {
    const base = "Привет, мир.\n\nВторой блок 🎉.";
    const other = "Привет, мир!\n\nВторой блок 🎉!";
    const doc = ydoc(base);
    expect(mapLiveEdit(doc, base, base, other).mapped).toBe(true);
    const text = serialize(doc);
    expect(text).toContain("Привет, мир!");
    expect(text).toContain("Второй блок 🎉!");
    doc.destroy();
  });

  it("normalises CRLF before mapping", () => {
    const base = "One.\r\n\r\nTwo.";
    const other = "One changed.\r\n\r\nTwo.";
    const doc = ydoc("One.\n\nTwo.");
    expect(mapLiveEdit(doc, base, "One.\n\nTwo.", other).mapped).toBe(true);
    expect(serialize(doc)).toContain("One changed.");
    doc.destroy();
  });

  it("does not half-apply when one of two blocks is unmappable", () => {
    const current = "Same.\n\nSame.";
    const other = "Same A.\n\nSame B.";
    const doc = ydoc(current);
    const before = serialize(doc);
    expect(mapLiveEdit(doc, current, current, other).mapped).toBe(false);
    expect(serialize(doc)).toBe(before);
    doc.destroy();
  });

  it("an empty page with no block to edit is unmappable (copy, never guessed in)", () => {
    const doc = ydoc("");
    const before = serialize(doc);
    expect(mapLiveEdit(doc, "", "", "Hello.\n\nWorld.").mapped).toBe(false);
    expect(serialize(doc)).toBe(before);
    doc.destroy();
  });

  it("returns unmapped for overlapping concurrent edits", () => {
    const current = "Line one, live.\n\nRest.";
    const other = "Line one, outside.\n\nRest.";
    const doc = ydoc(current);
    expect(mapLiveEdit(doc, "Line one.\n\nRest.", current, other).mapped).toBe(false);
    doc.destroy();
  });
});
