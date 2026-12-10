/** L-E3: diff3-by-line mapping onto the live Y document. */
import { beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { liveMapOptions, mapLiveEdit, type LiveMapResult } from "../src/editor/live/live-map.js";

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

function options() {
  const serializer = makeEditor("");
  return {
    opts: liveMapOptions(
      serializer.schema,
      (markdown: string) => {
        const parsed = makeEditor(markdown);
        const doc = parsed.state.doc;
        parsed.destroy();
        return doc;
      },
      (doc) => readMarkdown(serializer, doc),
    ),
    destroy: () => serializer.destroy(),
  };
}

const BASE = "Block one.\n\nLine A.\nLine B.\n\nBlock three.";

function merged(result: LiveMapResult): string {
  if (!result.mapped) throw new Error("expected mapped");
  return result.merged;
}

beforeEach(() => setupDom());

describe("L-E3 live mapping", () => {
  it("maps a two-line edit inside one block without a copy", () => {
    const doc = ydoc(BASE);
    const { opts, destroy } = options();
    const other = "Block one.\n\nLine A2.\nLine B2.\n\nBlock three.";
    const result = mapLiveEdit(doc, BASE, BASE, other, opts);
    expect(result.mapped).toBe(true);
    expect(serialize(doc)).toBe(merged(result));
    expect(serialize(doc)).toBe("Block one.\n\nLine A2.\nLine B2.\n\nBlock three.");
    doc.destroy();
    destroy();
  });

  it("maps an outside rewrite of another block while a concurrent live edit survives", () => {
    const current = "Block one.\n\nLine A.\nLine B.\n\nBlock three, edited live.";
    const other = "Block one.\n\nLine A, edited outside.\nLine B.\n\nBlock three.";
    const doc = ydoc(current);
    const { opts, destroy } = options();
    const result = mapLiveEdit(doc, BASE, current, other, opts);
    expect(result.mapped).toBe(true);
    expect(serialize(doc)).toBe(merged(result));
    expect(serialize(doc)).toBe("Block one.\n\nLine A, edited outside.\nLine B.\n\nBlock three, edited live.");
    doc.destroy();
    destroy();
  });

  it("an unmappable whole-file rewrite is not applied to the session", () => {
    const doc = ydoc(BASE);
    const { opts, destroy } = options();
    const other = "A completely different page.\n\nWith no line in common.";
    const current = "Block one, live.\n\nLine A.\nLine B.\n\nBlock three.";
    const result = mapLiveEdit(doc, BASE, current, other, opts);
    expect(result.mapped).toBe(false);
    expect(serialize(doc).trim()).toBe(BASE.trim());
    doc.destroy();
    destroy();
  });
});

describe("L-E3 edge cases", () => {
  it("maps edits at block edges", () => {
    const base = "First line.\nSecond line.\n\nNext block.";
    const other = "First line, changed.\nSecond line.\n\nNext block.";
    const doc = ydoc(base);
    const { opts, destroy } = options();
    const result = mapLiveEdit(doc, base, base, other, opts);
    expect(result.mapped).toBe(true);
    expect(serialize(doc)).toBe(merged(result));
    doc.destroy();
    destroy();
  });

  it("keeps Cyrillic and emoji text", () => {
    const base = "Привет, мир.\n\nВторой блок 🎉.";
    const other = "Привет, мир!\n\nВторой блок 🎉!";
    const doc = ydoc(base);
    const { opts, destroy } = options();
    const result = mapLiveEdit(doc, base, base, other, opts);
    expect(result.mapped).toBe(true);
    expect(serialize(doc)).toBe(merged(result));
    expect(serialize(doc)).toBe("Привет, мир!\n\nВторой блок 🎉!");
    doc.destroy();
    destroy();
  });

  it("normalises CRLF before mapping", () => {
    const base = "One.\r\n\r\nTwo.";
    const other = "One changed.\r\n\r\nTwo.";
    const doc = ydoc("One.\n\nTwo.");
    const { opts, destroy } = options();
    const result = mapLiveEdit(doc, base, "One.\n\nTwo.", other, opts);
    expect(result.mapped).toBe(true);
    expect(serialize(doc)).toBe(merged(result));
    expect(serialize(doc)).toBe("One changed.\n\nTwo.");
    doc.destroy();
    destroy();
  });

  it("maps duplicate blocks exactly instead of guessing a target", () => {
    const current = "Same.\n\nSame.";
    const other = "Same A.\n\nSame B.";
    const doc = ydoc(current);
    const { opts, destroy } = options();
    expect(mapLiveEdit(doc, current, current, other, opts).mapped).toBe(true);
    expect(serialize(doc)).toBe("Same A.\n\nSame B.");
    doc.destroy();
    destroy();
  });

  it("rolls back and reports unmapped when the post-check fails", () => {
    const base = "One.\n\nTwo.";
    const doc = ydoc(base);
    const { opts, destroy } = options();
    const before = serialize(doc);
    const result = mapLiveEdit(doc, base, base, "One changed.\n\nTwo.", { ...opts, serializeYDoc: () => "different" });
    expect(result.mapped).toBe(false);
    expect(serialize(doc)).toBe(before);
    doc.destroy();
    destroy();
  });

  it("maps new content onto an empty page", () => {
    const doc = ydoc("");
    const { opts, destroy } = options();
    expect(mapLiveEdit(doc, "", "", "Hello.\n\nWorld.", opts).mapped).toBe(true);
    expect(serialize(doc)).toBe("Hello.\n\nWorld.");
    doc.destroy();
    destroy();
  });

  it("keeps bold, heading, escape, link and hard-break markdown through the parser", () => {
    const base = "Hello **world** there.\n\n# Title";
    const other = "Hello **world** there, bold.\n\n# Title2";
    const doc = ydoc(base);
    const { opts, destroy } = options();
    const result = mapLiveEdit(doc, base, base, other, opts);
    expect(result.mapped).toBe(true);
    const text = serialize(doc);
    expect(text).toBe(merged(result));
    expect(text).toContain("**world**");
    expect(text).not.toContain("\\*\\*");
    expect(text).toContain("# Title2");

    const doc2 = ydoc("a  \nb");
    const { opts: opts2, destroy: destroy2 } = options();
    const result2 = mapLiveEdit(doc2, "a  \nb", "a  \nb", "a  \nb, changed", opts2);
    expect(result2.mapped).toBe(true);
    expect(serialize(doc2)).toBe(merged(result2));
    doc.destroy();
    destroy();
    doc2.destroy();
    destroy2();
  });

  it("maps a hard break and a soft break exactly", () => {
    const softBase = "First line.\nSecond line.";
    const softOther = "First line, changed.\nSecond line.";
    const doc = ydoc(softBase);
    const { opts, destroy } = options();
    const soft = mapLiveEdit(doc, softBase, softBase, softOther, opts);
    expect(soft.mapped).toBe(true);
    expect(serialize(doc)).toBe(merged(soft));
    doc.destroy();
    destroy();

    const hardBase = "a  \nb";
    const hardOther = "a  \nb, changed";
    const doc2 = ydoc(hardBase);
    const { opts: opts2, destroy: destroy2 } = options();
    const hard = mapLiveEdit(doc2, hardBase, hardBase, hardOther, opts2);
    expect(hard.mapped).toBe(true);
    expect(serialize(doc2)).toBe(merged(hard));
    doc2.destroy();
    destroy2();
  });

  it("keeps an escaped markdown character", () => {
    const base = "Price 5\\*4.";
    const other = "Price 5\\*4 dollars.";
    const doc = ydoc(base);
    const { opts, destroy } = options();
    const result = mapLiveEdit(doc, base, base, other, opts);
    expect(result.mapped).toBe(true);
    expect(serialize(doc)).toBe(merged(result));
    expect(serialize(doc)).not.toContain("\\\\*");
    doc.destroy();
    destroy();
  });

  it("a frontmatter-only change maps without a body conflict", () => {
    const base = "---\ntitle: Old\n---\n\nBody.";
    const other = "---\ntitle: New\n---\n\nBody.";
    const doc = ydoc("Body.");
    const { opts, destroy } = options();
    const result = mapLiveEdit(doc, base, base, other, opts);
    expect(result.mapped).toBe(true);
    expect(result.mapped && result.frontmatter).toEqual({ title: "New" });
    expect(serialize(doc)).toBe("Body.");
    doc.destroy();
    destroy();
  });

  it("clears stale blockSource attrs on mapped content", () => {
    const base = "Old **bold** block.";
    const other = "New **bold** block.";
    const editor = makeEditor(base);
    const doc = prosemirrorToYDoc(editor.state.doc, "prosemirror");
    editor.destroy();
    const { opts, destroy } = options();
    const result = mapLiveEdit(doc, base, base, other, opts);
    expect(result.mapped).toBe(true);
    const fragment = doc.getXmlFragment("prosemirror");
    const paragraph = fragment.get(0) as Y.XmlElement;
    expect(paragraph.getAttribute("blockSource")).not.toBe(base);
    doc.destroy();
    destroy();
  });

  it("a peer's concurrent edit to an untouched block survives the map", () => {
    const doc = ydoc(BASE);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    const frag = peer.getXmlFragment("prosemirror");
    const third = frag.get(2) as Y.XmlElement;
    const text = third.get(0) as Y.XmlText;
    peer.transact(() => text.insert(text.length, " PEER"));

    const { opts, destroy } = options();
    const result = mapLiveEdit(doc, BASE, BASE, "Block one, out.\n\nLine A.\nLine B.\n\nBlock three.", opts);
    expect(result.mapped).toBe(true);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    expect(serialize(doc)).toContain("Block one, out.");
    expect(serialize(doc)).toContain("Block three. PEER");
    expect(serialize(doc)).toBe(serialize(peer));
    doc.destroy();
    peer.destroy();
    destroy();
  });

  it("rejects a parse/serialize result that differs from the merged body", () => {
    const base = "One.\n\nTwo.";
    const doc = ydoc(base);
    const { opts, destroy } = options();
    const before = serialize(doc);
    let calls = 0;
    const real = opts.serializeYDoc;
    const result = mapLiveEdit(doc, base, base, "One changed.\n\nTwo.", {
      ...opts,
      serialize: () => "different",
      serializeYDoc: (target) => {
        calls += 1;
        return calls === 1 ? real(target) : "different";
      },
    });
    expect(result.mapped).toBe(false);
    expect(serialize(doc)).toBe(before);
    doc.destroy();
    destroy();
  });

  it("a no-op map writes nothing to the Y doc", () => {
    const doc = ydoc("Same.");
    let updates = 0;
    const onChange = () => { updates += 1; };
    doc.on("update", onChange);
    const { opts, destroy } = options();
    const result = mapLiveEdit(doc, "Same.", "Same.", "Same.", opts);
    expect(result.mapped).toBe(true);
    expect(updates).toBe(0);
    doc.off("update", onChange);
    doc.destroy();
    destroy();
  });

  it("refuses a body-only current when the base has frontmatter", () => {
    const doc = ydoc("Body.");
    const { opts, destroy } = options();
    const before = serialize(doc);
    expect(mapLiveEdit(doc, "---\ntitle: Old\n---\n\nBody.", "Body.", "Body2.", opts).mapped).toBe(false);
    expect(serialize(doc)).toBe(before);
    doc.destroy();
    destroy();
  });

  it("refuses a stale current snapshot instead of erasing newer live typing", () => {
    const doc = ydoc("Live newer.");
    const { opts, destroy } = options();
    const before = serialize(doc);
    expect(mapLiveEdit(doc, "Old.", "Old.", "Other.", opts).mapped).toBe(false);
    expect(serialize(doc)).toBe(before);
    doc.destroy();
    destroy();
  });

  it("returns unmapped for overlapping concurrent edits", () => {
    const current = "Line one, live.\n\nRest.";
    const other = "Line one, outside.\n\nRest.";
    const doc = ydoc(current);
    const { opts, destroy } = options();
    expect(mapLiveEdit(doc, "Line one.\n\nRest.", current, other, opts).mapped).toBe(false);
    doc.destroy();
    destroy();
  });
});
