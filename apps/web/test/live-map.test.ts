/** L-E3: diff3-by-line mapping onto the live Y document. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { liveMapOptions, mapJoin, mapLiveEdit, outsideDocs, type LiveMapResult } from "../src/editor/live/live-map.js";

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
        // One schema for every document, as in the app: nodes of two schemas are never equal.
        const doc = serializer.schema.nodeFromJSON(parsed.state.doc.toJSON());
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

describe("#4mftbax5: what a joiner's file has that the room doesn't", () => {
  /** A room that started with the first text and went through the others. */
  function room(...texts: string[]): { doc: Y.Doc; history: Uint8Array[] } {
    const doc = ydoc(texts[0]!);
    const history = [Y.encodeStateAsUpdate(doc)];
    const { opts, destroy } = options();
    for (const text of texts.slice(1)) {
      const before = Y.encodeStateVector(doc);
      const page = (body: string) => `---\nt: 1\n---\n${body}`;
      const now = page(serialize(doc));
      if (!mapLiveEdit(doc, now, now, page(text), opts).mapped) throw new Error("expected mapped");
      history.push(Y.encodeStateAsUpdate(doc, before));
    }
    destroy();
    return { doc, history };
  }
  /** Joins a room with a file; gives the answer and the room's text after it. */
  function join(texts: string[], file: string, more: { base?: string; synced?: string | null; noHistory?: boolean } = {}): [string, string] {
    const { doc, history } = room(...texts);
    const { opts, destroy } = options();
    try {
      const result = mapJoin(doc, {
        text: file,
        // A synced version is a whole file, with its properties.
        ...(more.synced === null ? {} : { synced: more.synced ?? `---\nt: 1\n---\n\n${texts[0]!}` }),
        ...(more.noHistory ? {} : { history }),
        ...(more.base !== undefined ? { base: more.base } : {}),
      }, opts);
      return [result, serialize(doc)];
    } finally {
      doc.destroy();
      destroy();
    }
  }

  it("a file that is the text the room started from has nothing of its own, however far the room has gone", () => {
    expect(join(["One.\n\nTwo.", "One.\n\nTwo, typed."], "One.\n\nTwo.")).toEqual(["same", "One.\n\nTwo, typed."]);
  });

  it("nor has one that only differs in its properties", () => {
    const file = "---\ntags:\n  - new\n---\n\nOne.\n\nTwo.\n";
    expect(join(["One.\n\nTwo.", "One.\n\nTwo, typed."], file)).toEqual(["same", "One.\n\nTwo, typed."]);
  });

  it("its own change is merged into the room", () => {
    expect(join(["One.\n\nTwo.", "One.\n\nTwo, typed."], "One, outside.\n\nTwo.")).toEqual(["merged", "One, outside.\n\nTwo, typed."]);
  });

  it("one that clashes with the room differs, and the room stays as it is", () => {
    expect(join(["One.\n\nTwo.", "One.\n\nTwo, typed."], "One.\n\nRewritten.")).toEqual(["differs", "One.\n\nTwo, typed."]);
  });

  it("text the room had earlier, synced by a device that left, isn't a change, and doesn't bring back what was deleted", () => {
    const texts = ["One.\n\nTwo.", "One.\n\nTwo.\n\nThree.", "One.\n\nTwo, typed."];
    expect(join(texts, "One.\n\nTwo.\n\nThree.")).toEqual(["same", "One.\n\nTwo, typed."]);
    // Also for a device that was here before, whose file was the first text then.
    expect(join(texts, "One.\n\nTwo.\n\nThree.", { base: "One.\n\nTwo." })).toEqual(["same", "One.\n\nTwo, typed."]);
  });

  it("a device that was here before is compared with the file as it was then", () => {
    const texts = ["One.\n\nTwo.", "One.\n\nTwo, typed.", "One.\n\nTwo, typed more."];
    expect(join(texts, "One, outside.\n\nTwo, typed.", { base: "One.\n\nTwo, typed." })).toEqual(["merged", "One, outside.\n\nTwo, typed more."]);
    // The room no longer gives its first text: that version is enough.
    expect(join(texts, "One, outside.\n\nTwo, typed.", { base: "One.\n\nTwo, typed.", noHistory: true, synced: null })).toEqual(["merged", "One, outside.\n\nTwo, typed more."]);
    expect(join(texts, "One.\n\nTwo, typed.", { base: "One.\n\nTwo, typed.", noHistory: true })).toEqual(["same", "One.\n\nTwo, typed more."]);
  });

  it("with no version in common, or a file that may be older than the room, any difference is kept", () => {
    const texts = ["One.\n\nTwo.", "One.\n\nTwo, typed."];
    expect(join(texts, "One, outside.\n\nTwo.", { noHistory: true })).toEqual(["differs", "One.\n\nTwo, typed."]);
    // Merging an older file would take back what the room started with.
    expect(join(texts, "One.", { synced: "One." })).toEqual(["differs", "One.\n\nTwo, typed."]);
    expect(join(texts, "Older.\n\nTwo.", { synced: "Older.\n\nTwo." })).toEqual(["differs", "One.\n\nTwo, typed."]);
    expect(join(texts, "One, outside.\n\nTwo.", { synced: null })).toEqual(["differs", "One.\n\nTwo, typed."]);
    expect(join(texts, "One.\n\nTwo, typed.", { noHistory: true, synced: null })).toEqual(["same", "One.\n\nTwo, typed."]);
  });

  it("isn't merged when the room started from a text newer than the file (review Must)", () => {
    // The starting device hadn't synced its edit; this file is the older synced version.
    expect(join(["One.\n\nTwo, edited by B."], "One.\n\nTwo.", { synced: "One.\n\nTwo." })).toEqual(["differs", "One.\n\nTwo, edited by B."]);
    expect(join(["One.\n\nTwo, edited by B."], "One, A.\n\nTwo.", { synced: "One.\n\nTwo." })).toEqual(["differs", "One.\n\nTwo, edited by B."]);
    expect(join(["One.\n\nTwo, edited by B.", "One.\n\nTwo, edited by B. More."], "One.\n\nTwo.", { synced: "One.\n\nTwo." })).toEqual(["differs", "One.\n\nTwo, edited by B. More."]);
    // Nor when this device's own change is synced already (the room can't tell which is newer).
    expect(join(["One.\n\nTwo.", "One.\n\nTwo, typed."], "One, outside.\n\nTwo.", { synced: "One, outside.\n\nTwo." })).toEqual(["differs", "One.\n\nTwo, typed."]);
    // Its synced version is the room's start in other spelling or properties: still merged.
    expect(join(["One.\n\nTwo.", "One.\n\nTwo, typed."], "One, outside.\n\nTwo.", { synced: "---\ntags:\n  - a\n---\n\nOne.\n\nTwo.\n" })).toEqual(["merged", "One, outside.\n\nTwo, typed."]);
  });

  it("a text that starts with --- is text, not properties", () => {
    expect(join(["One.\n\nTwo.", "One.\n\nTwo, typed."], "---\na: b\n---\n\n---\n\nOne.\n\nTwo.")).toEqual(["merged", "---\n\nOne.\n\nTwo, typed."]);
    const lines = (middle: string, last: string) => `---\n\n${middle}\n\n---\n\n${last}`;
    expect(join([lines("a: b", "One."), lines("a: b", "One, typed.")], `---\nt: 1\n---\n\n${lines("a: c", "One.")}`)).toEqual(["merged", lines("a: c", "One, typed.")]);
  });

  it("stops looking through a long room after a second", () => {
    const texts = ["One.\n\nTwo.", "One, typed.\n\nTwo.", "One, typed more.\n\nTwo."];
    expect(join(texts, "One, typed.\n\nTwo.")[0]).toBe("same");
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 1_000));
    try {
      // Only the text it started with was looked at, so the difference is kept.
      expect(join(texts, "One, typed.\n\nTwo.")).toEqual(["differs", "One, typed more.\n\nTwo."]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("#3x9jnvwb: whitespace at the end of the last line is text, never dropped by a mapping", () => {
  const page = (text: string) => `---\nlive: true\n---\n${text}`;
  /** Each textblock's text, whitespace included. */
  const blocks = (doc: Y.Doc) => {
    const editor = makeEditor("");
    const node = editor.schema.nodeFromJSON(yDocToProsemirrorJSON(doc, "prosemirror"));
    editor.destroy();
    const out: string[] = [];
    node.descendants((child) => { if (child.isTextblock) { out.push(child.textContent); return false; } return true; });
    return out;
  };

  it("another side's space at the end comes through, or nothing is mapped", () => {
    const doc = ydoc("Alpha\n\nBeta");
    const { opts, destroy } = options();
    const result = mapLiveEdit(doc, page("Alpha\n\nBeta"), page("Alpha\n\nBeta"), page("Alpha\n\nBeta "), opts);
    // A file's bytes: the page is written as the file has it, space included, or not mapped at all.
    if (result.mapped) expect(opts.serializeYDoc(doc)).toBe("Alpha\n\nBeta ");
    else expect(opts.serializeYDoc(doc)).toBe("Alpha\n\nBeta");
    doc.destroy();
    destroy();
  });

  it("the space survives a change the room made to another line", () => {
    const doc = ydoc("Alpha peer\n\nBeta");
    const { opts, destroy } = options();
    const result = mapLiveEdit(doc, page("Alpha\n\nBeta"), page("Alpha peer\n\nBeta"), page("Alpha\n\nBeta "), opts);
    if (result.mapped) expect(opts.serializeYDoc(doc)).toBe("Alpha peer\n\nBeta ");
    else expect(opts.serializeYDoc(doc)).toBe("Alpha peer\n\nBeta");
    doc.destroy();
    destroy();
  });

  it("a space at the end of a line the room also changed maps nothing, rather than drop it", () => {
    const doc = ydoc("Alpha\n\nBeta peer");
    const { opts, destroy } = options();
    expect(mapLiveEdit(doc, page("Alpha\n\nBeta"), page("Alpha\n\nBeta peer"), page("Alpha\n\nBeta "), opts).mapped).toBe(false);
    expect(blocks(doc)).toEqual(["Alpha", "Beta peer"]);
    doc.destroy();
    destroy();
  });

  it("a space at the end of a line that is no longer last maps nothing, rather than move it", () => {
    const doc = ydoc("Alpha\n\nBeta\n\nGamma");
    const { opts, destroy } = options();
    expect(mapLiveEdit(doc, page("Alpha\n\nBeta"), page("Alpha\n\nBeta\n\nGamma"), page("Alpha\n\nBeta "), opts).mapped).toBe(false);
    expect(blocks(doc)).toEqual(["Alpha", "Beta", "Gamma"]);
    doc.destroy();
    destroy();
  });

  it("the session's own space at the end of a line that the merge no longer ends with maps nothing, rather than move it", () => {
    const { opts, destroy } = options();
    const editor = makeEditor("Alpha\n\nBeta");
    editor.view.dispatch(editor.state.tr.insertText("\t", editor.state.doc.content.size - 1));
    const live = prosemirrorToYDoc(editor.state.doc, "prosemirror");
    editor.destroy();
    const current = opts.serializeYDoc(live);
    expect(mapLiveEdit(live, page("Alpha\n\nBeta"), page(current), page("Alpha\n\nBeta\n\nGamma"), opts).mapped).toBe(false);
    expect(blocks(live)).toEqual(["Alpha", "Beta\t"]);
    live.destroy();
    destroy();
  });

  it("both sides ending the line with different whitespace maps nothing", () => {
    const doc = ydoc("Alpha\n\nBeta");
    const { opts, destroy } = options();
    // The session's own trailing tab, typed live.
    const editor = makeEditor("Alpha\n\nBeta");
    editor.view.dispatch(editor.state.tr.insertText("\t", editor.state.doc.content.size - 1));
    const live = prosemirrorToYDoc(editor.state.doc, "prosemirror");
    editor.destroy();
    const current = opts.serializeYDoc(live);
    expect(mapLiveEdit(live, page("Alpha\n\nBeta"), page(current), page("Alpha\n\nBeta "), opts).mapped).toBe(false);
    expect(blocks(live)).toEqual(["Alpha", "Beta\t"]);
    live.destroy();
    doc.destroy();
    destroy();
  });
});

describe("#y5vqbz24: an outside write's documents", () => {
  it("are the editor's reading of the base and the outside text, after their properties", () => {
    const { opts, destroy } = options();
    try {
      const docs = outsideDocs("---\ntitle: T\n---\n\nOne.\n\nTwo.", "---\ntitle: T\n---\n\nOne, out.\n\nTwo.", opts)!;
      expect(opts.serialize(docs.base!)).toBe(opts.serialize(opts.parse("One.\n\nTwo.")));
      expect(opts.serialize(docs.other)).toBe(opts.serialize(opts.parse("One, out.\n\nTwo.")));
    } finally {
      destroy();
    }
  });

  it("are none when a side doesn't parse, and the merge is read from markdown as before", () => {
    const { opts, destroy } = options();
    try {
      const failing = { ...opts, parse: (markdown: string) => { if (markdown.includes("unparsable")) throw new Error("parse"); return opts.parse(markdown); } };
      expect(outsideDocs("One.", "One, unparsable.", failing)).toBeUndefined();
      expect(outsideDocs("One, unparsable.", "One.", failing)).toBeUndefined();
    } finally {
      destroy();
    }
  });
});

describe("#fd78ftkj: a join merges the file's change with the room's typing exactly", () => {
  const page = (text: string) => `---\nlive: true\n---\n${text}`;
  const START = "Top line.\n\nMiddle line.\n\nBottom line.";
  const blocks = (doc: Y.Doc) => {
    const editor = makeEditor("");
    const node = editor.schema.nodeFromJSON(yDocToProsemirrorJSON(doc, "prosemirror"));
    editor.destroy();
    const out: string[] = [];
    node.descendants((child) => { if (child.isTextblock) { out.push(child.textContent); return false; } return true; });
    return out;
  };
  /** A room that started from START, where someone then typed a space at the end of the middle line. */
  function roomWithTypedSpace(opts: ReturnType<typeof options>["opts"]): { doc: Y.Doc; history: Uint8Array[] } {
    const doc = ydoc(START);
    const history = [Y.encodeStateAsUpdate(doc)];
    const before = Y.encodeStateVector(doc);
    const editor = makeEditor(START);
    let end = 0;
    editor.state.doc.descendants((node, pos) => { if (node.isTextblock && node.textContent === "Middle line.") end = pos + node.nodeSize - 1; return !node.isTextblock; });
    editor.view.dispatch(editor.state.tr.insertText(" ", end));
    const typed = editor.state.doc;
    editor.destroy();
    const now = page(opts.serializeYDoc(doc));
    if (!mapLiveEdit(doc, now, now, page(opts.serialize(typed)), opts, { other: typed }).mapped) throw new Error("expected mapped");
    history.push(Y.encodeStateAsUpdate(doc, before));
    expect(blocks(doc)).toEqual(["Top line.", "Middle line. ", "Bottom line."]);
    return { doc, history };
  }

  it("an outside change to another line is merged, and the typed space stays", () => {
    const { opts, destroy } = options();
    const { doc, history } = roomWithTypedSpace(opts);
    try {
      const result = mapJoin(doc, { text: "Top line, outside.\n\nMiddle line.\n\nBottom line.", history, synced: `---\nt: 1\n---\n\n${START}` }, opts);
      expect(result).toBe("merged");
      expect(blocks(doc)).toEqual(["Top line, outside.", "Middle line. ", "Bottom line."]);
    } finally {
      doc.destroy();
      destroy();
    }
  });

  it("also for a device that was in the room before (its left-room note is the base)", () => {
    const { opts, destroy } = options();
    const { doc, history } = roomWithTypedSpace(opts);
    try {
      const result = mapJoin(doc, { text: "Top line, outside.\n\nMiddle line.\n\nBottom line.", base: START, history }, opts);
      expect(result).toBe("merged");
      expect(blocks(doc)).toEqual(["Top line, outside.", "Middle line. ", "Bottom line."]);
    } finally {
      doc.destroy();
      destroy();
    }
  });

  it("a change to the line with the typed space still differs, and the room stays as it is", () => {
    const { opts, destroy } = options();
    const { doc, history } = roomWithTypedSpace(opts);
    try {
      expect(mapJoin(doc, { text: "Top line.\n\nMiddle line, outside.\n\nBottom line.", history, synced: `---\nt: 1\n---\n\n${START}` }, opts)).toBe("differs");
      expect(blocks(doc)).toEqual(["Top line.", "Middle line. ", "Bottom line."]);
    } finally {
      doc.destroy();
      destroy();
    }
  });
});
