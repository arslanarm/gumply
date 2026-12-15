/**
 * #7igefiqq: two devices live on one page, each changing list structure (Tab, Shift+Tab,
 * Backspace join) or typing at the same moment. y-prosemirror turns a structural change into
 * "delete the old element, insert a copy": what the other device put inside the deleted element
 * at the same moment went with it. No word may be lost or doubled on either device.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Extension, type Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { prosemirrorToYDoc, ySyncPlugin } from "y-prosemirror";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { liveMapOptions } from "../src/editor/live/live-map.js";
import { createRescuer, MOVES_KEYS, MOVES_MAP, placeLost, watchOwnDeletes, type RescueReport, type Rescuer } from "../src/editor/live/live-rescue.js";
import { pasteTwoOver } from "./support/y-paste.js";

beforeAll(() => setupDom());

function bound(doc: Y.Doc, content: string): Editor {
  const fragment = doc.getXmlFragment("prosemirror");
  const sync = Extension.create({
    name: "testLiveSync",
    addProseMirrorPlugins: () => [ySyncPlugin(fragment)],
  });
  return makeEditor(content, [sync]);
}

/** Two devices on the same Y state, not yet exchanging updates. */
let order: "A lower" | "B lower" = "A lower";

function pair(content: string): { a: Editor; b: Editor; docA: Y.Doc; docB: Y.Doc; rescueB: Rescuer; exchange(): RescueReport[] } {
  const seed = makeEditor(content);
  const base = Y.encodeStateAsUpdate(prosemirrorToYDoc(seed.state.doc, "prosemirror"));
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  // Which device has the lower client id decides who keeps a twice-moved item: try both.
  docA.clientID = order === "A lower" ? 1001 : 2002;
  docB.clientID = order === "A lower" ? 2002 : 1001;
  Y.applyUpdate(docA, base);
  Y.applyUpdate(docB, base);
  const rescueA = createRescuer(docA, () => a.view, { origin: "remote", quietMs: null });
  const rescueB = createRescuer(docB, () => b.view, { origin: "remote", quietMs: null });
  const a = bound(docA, content);
  const b = bound(docB, content);
  return {
    a,
    b,
    docA,
    docB,
    rescueB,
    exchange() {
      const toB = Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB));
      const toA = Y.encodeStateAsUpdate(docB, Y.encodeStateVector(docA));
      rescueB.apply(toB);
      rescueA.apply(toA);
      // Once quiet, each puts back what it lost; that reaches the other, as in a live room. A few
      // rounds (a delete doesn't move the state vector, so it can't tell when it's done).
      const reports = [...rescueB.flush(), ...rescueA.flush()];
      for (let round = 0; round < 3; round += 1) {
        const nextA = Y.encodeStateAsUpdate(docB, Y.encodeStateVector(docA));
        const nextB = Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB));
        rescueA.apply(nextA);
        rescueB.apply(nextB);
        reports.push(...rescueA.flush(), ...rescueB.flush());
      }
      return reports;
    },
  };
}

function caret(editor: Editor, text: string, offset?: number): void {
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    if (at < 0 && node.isTextblock && node.textContent === text) at = pos + 1 + (offset ?? node.content.size);
    return at < 0;
  });
  if (at < 0) throw new Error(`no block "${text}"`);
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
}

function press(editor: Editor, key: string, shift = false): boolean {
  const view = editor.view;
  const event = new KeyboardEvent("keydown", { key, shiftKey: shift, bubbles: true, cancelable: true });
  return view.someProp("handleKeyDown", (handler) => handler(view, event)) ?? false;
}

function type(editor: Editor, text: string): void {
  const { from, to } = editor.state.selection;
  editor.view.dispatch(editor.state.tr.insertText(text, from, to));
}

const list = (n: number) => `Before.\n\n${Array.from({ length: n }, (_, i) => `${i + 1}. item ${i + 1}`).join("\n")}\n\nAfter.\n`;

const dupList = (texts: string[]) => `Before.\n\n${texts.map((t, i) => `${i + 1}. ${t}`).join("\n")}\n\nAfter.\n`;

/** The caret at the end of the `nth` (from 0) block whose text is `text`. */
function caretNth(editor: Editor, text: string, nth: number): void {
  let at = -1;
  let seen = 0;
  editor.state.doc.descendants((node, pos) => {
    if (at < 0 && node.isTextblock && node.textContent === text) {
      if (seen === nth) at = pos + 1 + node.content.size;
      seen += 1;
    }
    return at < 0;
  });
  if (at < 0) throw new Error(`no block "${text}" #${nth}`);
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
}

const dups = (editor: Editor) => readMarkdown(editor).split("\n").filter((line) => line.replace(/^\s*(\d+\.|-)\s+/, "") === "dup").length;

/** Both editors the same, and each item text exactly as often as given (as whole list items). */
function expectCounts(a: Editor, b: Editor, counts: Record<string, number>): void {
  const text = readMarkdown(a);
  expect(readMarkdown(b), "both devices converge").toBe(text);
  for (const [word, n] of Object.entries(counts)) {
    const found = text.split("\n").filter((line) => line.replace(/^\s*(\d+\.|-)\s+/, "") === word).length;
    expect(found, `"${word}" ${n} times in:\n${text}`).toBe(n);
  }
}

/** Every word, once, in both editors, and both the same. */
function expectWords(a: Editor, b: Editor, words: string[]): void {
  const textA = readMarkdown(a);
  const textB = readMarkdown(b);
  expect(textB, "both devices converge").toBe(textA);
  for (const word of words) {
    const count = textA.split(word).length - 1;
    expect(count, `"${word}" once in:\n${textA}`).toBe(1);
  }
}

const items = (n: number) => Array.from({ length: n }, (_, i) => `item ${i + 1}\n`);

describe.each(["A lower", "B lower"] as const)("#7igefiqq: concurrent list structure changes keep every word (%s)", (which) => {
  beforeAll(() => {
    order = which;
  });

  it("A Tabs item 3 while B Tabs item 4 (the hunt's case)", () => {
    const { a, b, exchange } = pair(list(6));
    caret(a, "item 3");
    expect(press(a, "Tab")).toBe(true);
    caret(b, "item 4");
    expect(press(b, "Tab")).toBe(true);
    const reports = exchange();
    expectWords(a, b, items(6));
    // B's copy of item 4 comes back at the moved item's place, as items of the outer list.
    expect(reports.map((r) => [r.rescue.text, r.placed])).toEqual([["item 4", "place"]]);
    expect(readMarkdown(a)).toMatch(/2\. item 2\n {3}1\. item 3\n3\. item 4\n4\. item 5\n/);
  });

  it("B types in item 3 while A Tabs it", () => {
    const { a, b, exchange } = pair(list(5));
    caret(a, "item 3");
    expect(press(a, "Tab")).toBe(true);
    caret(b, "item 3");
    type(b, " typed by B");
    const reports = exchange();
    expectWords(a, b, [...items(5).filter((w) => w !== "item 3\n"), "item 3 typed by B"]);
    // Into A's copy of item 3, where it was typed.
    expect(reports.map((r) => [r.rescue.text, r.placed])).toEqual([[" typed by B", "copy"]]);
  });

  it("the hunt's whole case: A Tabs item 3 then item 5, B Tabs item 4 then item 5 (item 5 shows twice)", () => {
    const { a, b, exchange } = pair(list(8));
    caret(a, "item 3");
    press(a, "Tab");
    caret(a, "item 5");
    press(a, "Tab");
    caret(b, "item 4");
    press(b, "Tab");
    caret(b, "item 5");
    press(b, "Tab");
    exchange();
    // Both devices moved the same item and both copies were lost: both come back. Nothing shows by
    // identity that the two put-backs are one item, so neither is removed (a duplicate, never a
    // loss; docs/engineering.md §1.1, #qbhjkdc5).
    expectCounts(a, b, { "item 1": 1, "item 2": 1, "item 3": 1, "item 4": 1, "item 5": 2, "item 6": 1, "item 7": 1, "item 8": 1 });
  });

  it("both Tab item 5; B's copy survives, A's is lost: item 5 comes back once", () => {
    const { a, b, exchange } = pair(list(6));
    caret(a, "item 5");
    press(a, "Tab");
    caret(b, "item 4");
    press(b, "Tab");
    caret(b, "item 5");
    press(b, "Tab");
    exchange();
    expectWords(a, b, items(6));
  });

  it("both Tab item 5 and A types on in its copy, which is lost: A's words come back (#u6nptk5q)", () => {
    const { a, b, exchange } = pair(list(6));
    caret(a, "item 5");
    press(a, "Tab");
    caret(a, "item 5");
    type(a, " more");
    caret(b, "item 4");
    press(b, "Tab");
    caret(b, "item 5");
    press(b, "Tab");
    exchange();
    expect(readMarkdown(b)).toBe(readMarkdown(a));
    expect(readMarkdown(a), readMarkdown(a)).toContain("item 5 more");
  });

  it("a copy of a copy is still the same item: B moves item 5 twice, A once and loses it: item 5 once (#u6nptk5q)", () => {
    const { a, b, docB, exchange } = pair(list(6));
    caret(a, "item 5");
    press(a, "Tab");
    caret(b, "item 4");
    press(b, "Tab");
    caret(b, "item 5");
    expect(press(b, "Tab")).toBe(true);
    caret(b, "item 5");
    expect(press(b, "Tab")).toBe(true);
    const declared = (docB.getMap(MOVES_MAP).get(String(docB.clientID)) as { moves: string[][] }).moves;
    expect(declared.some(([, original]) => declared.some(([copy]) => copy === original)), "B declared a copy of its own copy").toBe(true);
    exchange();
    expect(readMarkdown(b)).toBe(readMarkdown(a));
    expect(readMarkdown(a).split("item 5").length - 1, readMarkdown(a)).toBe(1);
  });

  it("the declared moves never reach the page's markdown (#u6nptk5q)", () => {
    const { a, b, docA, exchange } = pair(list(6));
    caret(a, "item 3");
    press(a, "Tab");
    caret(b, "item 4");
    press(b, "Tab");
    exchange();
    expect(docA.getMap(MOVES_MAP).size).toBeGreaterThan(0);
    const { serializeYDoc } = liveMapOptions(a.schema, () => a.state.doc, (node) => readMarkdown(a, node));
    const withMoves = serializeYDoc(docA);
    const bare = new Y.Doc();
    Y.applyUpdate(bare, Y.encodeStateAsUpdate(docA));
    const map = bare.getMap(MOVES_MAP);
    for (const key of [...map.keys()]) map.delete(key);
    expect(withMoves).toBe(readMarkdown(a));
    expect(serializeYDoc(bare)).toBe(withMoves);
  });

  it("a copy declared in a version this one doesn't know, or not declared at all, doesn't keep A's copy from coming back (#u6nptk5q)", () => {
    for (const declare of ["unknown version", "malformed", "none"] as const) {
      const { a, b, docB, exchange } = pair(list(6));
      caret(a, "item 5");
      press(a, "Tab");
      caret(b, "item 4");
      press(b, "Tab");
      caret(b, "item 5");
      press(b, "Tab");
      const moves = docB.getMap(MOVES_MAP);
      const key = String(docB.clientID);
      if (declare === "none") moves.delete(key);
      else if (declare === "malformed") moves.set(key, { v: 1, moves: [["x"]] });
      else moves.set(key, { ...(moves.get(key) as object), v: 2 });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        exchange();
        const lines = warn.mock.calls.map((call) => call.join(" "));
        const code = { "unknown version": "[live] live_moves_ignored:unknown_version:1", malformed: "[live] live_moves_ignored:malformed:1", none: null }[declare];
        if (code) expect(lines).toContain(code);
        else expect(lines.filter((line) => line.includes("live_moves_ignored"))).toEqual([]);
      } finally {
        warn.mockRestore();
      }
      expect(readMarkdown(b)).toBe(readMarkdown(a));
      expect(readMarkdown(a).split("item 5").length - 1, `${declare}:\n${readMarkdown(a)}`).toBe(2);
    }
  });

  it("a lost copy no other device moved logs no skipped dedupe (#u6nptk5q)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { a, b, exchange } = pair(list(6));
      caret(a, "item 3");
      press(a, "Tab");
      caret(b, "item 4");
      press(b, "Tab");
      const reports = exchange();
      expect(reports.length, "A loses its copy of item 3 here").toBeGreaterThan(0);
      expectWords(a, b, items(6));
      expect(warn.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("last_copy"))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("B types in a nested item while A Shift+Tabs it out", () => {
    const { a, b, exchange } = pair("1. one\n2. two\n   1. inner\n   2. second\n3. three\n");
    caret(a, "inner");
    expect(press(a, "Tab", true)).toBe(true);
    caret(b, "inner");
    type(b, " typed by B");
    exchange();
    expectWords(a, b, ["one\n", "two\n", "inner typed by B", "second\n", "4. three"]);
  });

  it("B types in item 4 while A joins it into item 3 with Backspace", () => {
    const { a, b, exchange } = pair(list(5));
    caret(a, "item 4", 0);
    expect(press(a, "Backspace")).toBe(true);
    caret(b, "item 4");
    type(b, " typed by B");
    exchange();
    const text = readMarkdown(a);
    expect(readMarkdown(b)).toBe(text);
    for (const word of ["item 1", "item 2", "item 3", "item 4", "item 5", "typed by B"]) expect(text.split(word).length - 1, `"${word}" once in:\n${text}`).toBe(1);
  });

  it("three levels deep: B types in a level-3 item while A Tabs it", () => {
    const { a, b, exchange } = pair("- top\n  - mid\n    - deep one\n    - deep two\n");
    caret(a, "deep two");
    expect(press(a, "Tab")).toBe(true);
    caret(b, "deep two");
    type(b, " typed by B");
    exchange();
    expectWords(a, b, ["top\n", "mid\n", "deep one\n", "deep two typed by B"]);
  });

  it("both type in the item A Tabs: each one's words once", () => {
    const { a, b, exchange } = pair(list(4));
    caret(a, "item 3");
    type(a, " by A");
    press(a, "Tab");
    caret(b, "item 3");
    type(b, " by B");
    exchange();
    const text = readMarkdown(a);
    expect(readMarkdown(b)).toBe(text);
    for (const word of ["item 3", "by A", "by B", "item 4"]) expect(text.split(word).length - 1, `"${word}" once in:\n${text}`).toBe(1);
  });

  it("when the typed-in block can't be told apart, the words come back as an item at its place", () => {
    const { a, b, exchange } = pair("- same\n- same\n- last\n");
    caret(a, "same");
    // The second "same": A Tabs it, B types in it.
    const second = (editor: Editor) => {
      let at = -1;
      let seen = 0;
      editor.state.doc.descendants((node, pos) => {
        if (node.isTextblock && node.textContent === "same" && ++seen === 2) at = pos + 1 + node.content.size;
        return at < 0;
      });
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
    };
    second(a);
    expect(press(a, "Tab")).toBe(true);
    second(b);
    type(b, " typed by B");
    const reports = exchange();
    const text = readMarkdown(a);
    expect(readMarkdown(b)).toBe(text);
    expect(text.split("same").length - 1, text).toBe(2);
    expect(text.split("typed by B").length - 1, text).toBe(1);
    expect(reports.map((r) => r.placed)).toEqual(["place"]);
    // Wrapped as a list item, not a loose paragraph inside the list.
    expect(text).toMatch(/^- same\n {2}- same\n- {1,2}typed by B\n- last/m);
  });

  it("with no place left for it, the words go to the end of the page", () => {
    const editor = makeEditor("Some text.\n");
    const detached = new Y.XmlElement("bulletList");
    const reports = placeLost(editor.view, [
      { kind: "block", json: { type: "paragraph", content: [{ type: "text", text: "kept anyway" }] }, text: "kept anyway", anchor: { parent: detached, child: Y.createID(0, 0) } },
    ]);
    expect(reports.map((r) => r.placed)).toEqual(["end"]);
    // With a short note saying where the words came from, in the page's language.
    expect(readMarkdown(editor)).toBe("Some text.\n\n(kept from a live edit) kept anyway");
  });

  it("#yhhzq4i4: when the item a lost one was in goes too before it's put back, it goes back in the list, not to the end", () => {
    const { a, b, docA, docB, rescueB, exchange } = pair("Before.\n\n1. item 1\n2. item 2\n   1. item 3\n3. item 4\n\nAfter.\n");
    const fromA = () => Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB));
    // B moves item 4 into item 2's sublist; A, meanwhile, takes item 3 out of it, so the sublist
    // goes, and B's item 4 with it. B notes item 2's item as the place to put it back.
    caret(b, "item 4");
    expect(press(b, "Tab")).toBe(true);
    caret(a, "item 3");
    expect(press(a, "Tab", true)).toBe(true);
    rescueB.apply(fromA());
    // Before the updates go quiet, A's next edit moves item 2 too: the item B noted is gone.
    caret(a, "item 2");
    expect(press(a, "Tab")).toBe(true);
    rescueB.apply(fromA());
    const reports = rescueB.flush();
    expect(reports.map((r) => [r.rescue.text, r.placed])).toEqual([["item 4", "place"]]);
    exchange();
    expectWords(a, b, items(4));
    expect(readMarkdown(a)).not.toContain("(kept from a live edit)");
  });

  it("the place a lost item goes back to climbs two ancestors deleted while it waits (#dpvgzfnx)", () => {
    const { a, b, docA, docB, rescueB, exchange } = pair("Before.\n\n1. item 1\n2. item 2\n   1. item 3\n      1. inner 1\n3. item 4\n\nAfter.\n");
    const fromA = () => Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB));
    // B puts item 4 into item 3's sublist; A takes inner 1 out, so the nested list goes and B's item
    // 4 is lost while its noted live parent is item 3's item.
    caret(b, "item 4");
    expect(press(b, "Tab")).toBe(true);
    caret(b, "item 4");
    expect(press(b, "Tab")).toBe(true);
    caret(a, "inner 1");
    expect(press(a, "Tab", true)).toBe(true);
    rescueB.apply(fromA());
    // Before the updates go quiet, A moves item 3 and then inner 1 out: two ancestors of the note go.
    caret(a, "item 3");
    expect(press(a, "Tab", true)).toBe(true);
    rescueB.apply(fromA());
    caret(a, "inner 1");
    expect(press(a, "Tab", true)).toBe(true);
    rescueB.apply(fromA());
    const reports = rescueB.flush();
    expect(reports.map((r) => [r.rescue.text, r.placed])).toEqual([["item 4", "place"]]);
    exchange();
    expectWords(a, b, ["item 1\n", "item 2\n", "item 3\n", "inner 1\n", "item 4\n"]);
    expect(readMarkdown(a)).not.toContain("(kept from a live edit)");
  });

  it("the note at the end of the page is Russian on a Russian page", () => {
    const editor = makeEditor("Немного текста.\n");
    const detached = new Y.XmlElement("bulletList");
    const reports = placeLost(editor.view, [
      { kind: "block", json: { type: "paragraph", content: [{ type: "text", text: "kept anyway" }] }, text: "kept anyway", anchor: { parent: detached, child: Y.createID(0, 0) } },
    ]);
    expect(reports.map((r) => r.placed)).toEqual(["end"]);
    expect(readMarkdown(editor)).toBe("Немного текста.\n\n(восстановлено при совместной правке) kept anyway");
  });

  it("a delete made after seeing the text stays deleted", () => {
    const { a, b, exchange } = pair(list(4));
    caret(b, "item 3");
    type(b, " typed by B");
    exchange();
    // A saw B's words, then removes the whole item.
    caret(a, "item 3 typed by B", 0);
    const { $from } = a.state.selection;
    const item = $from.before($from.depth - 1);
    a.view.dispatch(a.state.tr.delete(item, item + a.state.doc.nodeAt(item)!.nodeSize));
    exchange();
    expect(readMarkdown(a)).not.toContain("typed by B");
    expect(readMarkdown(b)).toBe(readMarkdown(a));
  });

  // Items are told apart by identity, not text: lists repeat texts ("TODO", "Yes").
  it("A Tabs one item while B Tabs the next, both with the same text: both stay", () => {
    const { a, b, exchange } = pair(dupList(["i1", "i2", "dup", "dup", "i5", "i6"]));
    caretNth(a, "dup", 0);
    expect(press(a, "Tab")).toBe(true);
    caretNth(b, "dup", 1);
    expect(press(b, "Tab")).toBe(true);
    exchange();
    expectCounts(a, b, { dup: 2, i1: 1, i2: 1, i5: 1, i6: 1 });
  });

  it("the hunt's whole case with two items of the same text: both stay (one twice)", () => {
    const { a, b, exchange } = pair(dupList(["i1", "i2", "i3", "dup", "dup", "i6", "i7", "i8"]));
    caretNth(a, "i3", 0);
    expect(press(a, "Tab")).toBe(true);
    caretNth(a, "dup", 1);
    expect(press(a, "Tab")).toBe(true);
    caretNth(b, "dup", 0);
    expect(press(b, "Tab")).toBe(true);
    caretNth(b, "dup", 1);
    expect(press(b, "Tab")).toBe(true);
    exchange();
    // Both devices moved the same item and both copies were lost: both come back. Nothing shows by
    // identity that the two put-backs are one item, so neither is removed (a duplicate, never a
    // loss; docs/engineering.md §1.1, #qbhjkdc5).
    expectCounts(a, b, { dup: 3, i3: 1, i6: 1, i8: 1 });
  });

  it("both Tab the second of two same-text items, B Tabs the first too: both stay, once each", () => {
    const { a, b, exchange } = pair(dupList(["i1", "i2", "i3", "dup", "dup", "i6"]));
    caretNth(a, "dup", 1);
    expect(press(a, "Tab")).toBe(true);
    caretNth(b, "dup", 0);
    expect(press(b, "Tab")).toBe(true);
    caretNth(b, "dup", 1);
    expect(press(b, "Tab")).toBe(true);
    exchange();
    expectCounts(a, b, { dup: 2, i3: 1, i6: 1 });
  });

  it("each device loses a different item with the same text: both come back", () => {
    const { a, b, exchange } = pair(dupList(["i0", "i1", "dup", "i3", "dup", "i5"]));
    caretNth(a, "i1", 0); expect(press(a, "Tab")).toBe(true);
    caretNth(a, "dup", 1); expect(press(a, "Tab")).toBe(true);
    caretNth(b, "dup", 0); expect(press(b, "Tab")).toBe(true);
    caretNth(b, "i3", 0); expect(press(b, "Tab")).toBe(true);
    exchange();
    expectCounts(a, b, { dup: 2, i1: 1, i3: 1, i5: 1 });
  });

  it("the hunt's pattern on two items of the same text: each comes back (both twice)", () => {
    const parts = pair(dupList(["i1", "i2", "a3", "b4", "dup", "c6", "d7", "dup", "i9"]));
    const { a, b } = parts;
    caretNth(a, "a3", 0); expect(press(a, "Tab")).toBe(true);
    caretNth(a, "dup", 0); expect(press(a, "Tab")).toBe(true);
    caretNth(a, "c6", 0); expect(press(a, "Tab")).toBe(true);
    caretNth(a, "dup", 1); expect(press(a, "Tab")).toBe(true);
    caretNth(b, "b4", 0); expect(press(b, "Tab")).toBe(true);
    caretNth(b, "dup", 0); expect(press(b, "Tab")).toBe(true);
    caretNth(b, "d7", 0); expect(press(b, "Tab")).toBe(true);
    caretNth(b, "dup", 1); expect(press(b, "Tab")).toBe(true);
    parts.exchange();
    // Both devices moved the same item and both copies were lost: both come back. Nothing shows by
    // identity that the two put-backs are one item, so neither is removed (a duplicate, never a
    // loss; docs/engineering.md §1.1, #qbhjkdc5).
    expectCounts(a, b, { dup: 4, a3: 1, b4: 1, c6: 1, d7: 1, i9: 1 });
  });

  it("B Tabs two same-text items in one go while A moves one of them: none lost (a duplicate can show)", () => {
    const { a, b, exchange } = pair(dupList(["i1", "i2", "dup", "dup", "i5"]));
    caretNth(a, "i2", 0);
    expect(press(a, "Tab")).toBe(true);
    caretNth(a, "dup", 0);
    expect(press(a, "Tab")).toBe(true);
    caretNth(b, "dup", 0);
    const from = b.state.selection.from;
    caretNth(b, "dup", 1);
    b.view.dispatch(b.state.tr.setSelection(TextSelection.create(b.state.doc, from, b.state.selection.from)));
    expect(press(b, "Tab")).toBe(true);
    exchange();
    // One edit made two copies of "dup": which original each stands for can't be told, so both
    // come back rather than risk losing one.
    expectCounts(a, b, { i1: 1, i2: 1, i5: 1 });
    expect(dups(a), readMarkdown(a)).toBeGreaterThanOrEqual(2);
  });

  it("A pastes two 'dup' items over a nested 'dup' while B moves it out: A's copies are not taken for B's (#dpvgzfnx)", () => {
    const { a, b, docA, exchange } = pair("Before.\n\n1. i1\n2. i2\n   1. dup\n3. i3\n\nAfter.\n");
    // A's single paste replaces the nested "dup" line with two "dup" blocks.
    expect(pasteTwoOver(docA, "dup")).toBe(true);
    // B, at the same moment, moves the very same original "dup" out of the nested list (Shift+Tab),
    // which takes the nested list A's copies went into with it.
    caret(b, "dup");
    expect(press(b, "Tab", true)).toBe(true);
    exchange();
    expect(readMarkdown(b)).toBe(readMarkdown(a));
    // One source with two new copies gives neither an origin, so A's copies come back (two plus the
    // one B moved): a duplicate, never a loss.
    expect((readMarkdown(a).match(/\bdup\b/g) ?? []).length, readMarkdown(a)).toBe(3);
  });

  it("both Tab items among three with the same text: none lost (a duplicate can show)", () => {
    const { a, b, exchange } = pair(dupList(["i1", "i2", "dup", "dup", "dup", "i6"]));
    caretNth(a, "dup", 1); expect(press(a, "Tab")).toBe(true);
    caretNth(a, "dup", 2); expect(press(a, "Tab")).toBe(true);
    caretNth(b, "dup", 0); expect(press(b, "Tab")).toBe(true);
    caretNth(b, "dup", 2); expect(press(b, "Tab")).toBe(true);
    exchange();
    expectCounts(a, b, { i2: 1, i6: 1 });
    expect(dups(a), readMarkdown(a)).toBeGreaterThanOrEqual(3);
  });

  it("B types in its copy of an item both moved: the typed text stays", () => {
    const { a, b, exchange } = pair(list(6));
    caretNth(a, "item 3", 0); expect(press(a, "Tab")).toBe(true);
    caretNth(a, "item 5", 0); expect(press(a, "Tab")).toBe(true);
    caretNth(b, "item 4", 0); expect(press(b, "Tab")).toBe(true);
    caretNth(b, "item 5", 0); expect(press(b, "Tab")).toBe(true);
    type(b, " more");
    exchange();
    expectCounts(a, b, { "item 3": 1, "item 4": 1, "item 5 more": 1, "item 6": 1 });
  });

  it("a child carried along by its parent's Tab comes back as a valid item and stays (R3)", () => {
    const { a, b, exchange } = pair(list(7));
    caret(a, "item 5");
    expect(press(a, "Tab")).toBe(true);
    caret(a, "item 6");
    expect(press(a, "Tab")).toBe(true);
    // B: 7 under 6, then 6 (with 7) under 5. A deleted 5 and 6, so B's nested copy of 7 went too;
    // what comes back is only 7 (A has 6), which must be a whole list item, not one without its
    // paragraph: A can't build that from the Y doc and would delete it again.
    caret(b, "item 7");
    expect(press(b, "Tab")).toBe(true);
    caret(b, "item 6");
    expect(press(b, "Tab")).toBe(true);
    const reports = exchange();
    expect(reports.map((r) => [r.rescue.text, r.placed])).toEqual([["item 7", "place"]]);
    expectCounts(a, b, { "item 4": 1, "item 5": 1, "item 6": 1, "item 7": 1 });
  });

  it("words in an element this editor can't build come back instead of being dropped", () => {
    const { b, docB, rescueB } = pair(list(3));
    // A third device's update leaves a list item without its paragraph (what a merge of two moves
    // can produce). y-prosemirror can't build it and deletes it, with the words in it.
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(docB));
    const before = Y.encodeStateVector(other);
    const top = other.getXmlFragment("prosemirror");
    const items = top.toArray().find((node) => node instanceof Y.XmlElement && node.nodeName === "orderedList") as Y.XmlElement;
    const inner = new Y.XmlElement("listItem");
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText("deep words")]);
    inner.insert(0, [paragraph]);
    const nested = new Y.XmlElement("orderedList");
    nested.insert(0, [inner]);
    const broken = new Y.XmlElement("listItem");
    broken.insert(0, [nested]);
    items.insert(1, [broken]);
    rescueB.apply(Y.encodeStateAsUpdate(other, before));
    const reports = rescueB.flush();
    expect(reports.map((r) => [r.rescue.text, r.placed])).toEqual([["deep words", "place"]]);
    const text = readMarkdown(b);
    expect(text.split("deep words").length - 1, text).toBe(1);
    for (const word of ["item 1", "item 2", "item 3"]) expect(text).toContain(word);
  });

  it("B's Tab copy of item 4 stays where B put it when A's Tab didn't touch item 3", () => {
    const { a, b, exchange } = pair(list(6));
    caret(a, "item 6");
    press(a, "Tab");
    caret(b, "item 4");
    press(b, "Tab");
    exchange();
    expectWords(a, b, items(6));
    expect(readMarkdown(a)).toMatch(/3\. item 3\n {3}1\. item 4\n/);
  });
});

describe("#u6nptk5q: the declared moves stay small", () => {
  const block = (words: string) => {
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText(words)]);
    return paragraph;
  };

  /** One session: a new Yjs clientID moves one block (deletes it and makes a copy in one edit). */
  function session(doc: Y.Doc, n: number, keepOld: boolean): void {
    doc.clientID = 100_000 + n;
    const fragment = doc.getXmlFragment("prosemirror");
    const text = keepOld ? `block ${n}` : "start";
    if (keepOld) fragment.insert(fragment.length, [block(text)]);
    doc.transact(() => {
      const at = keepOld ? fragment.length - 1 : 0;
      fragment.delete(at, 1);
      fragment.insert(at, [block(text)]);
    });
  }

  it("one source with two new copies (a paste over a 'dup' line) gives neither an origin (#dpvgzfnx)", () => {
    const doc = new Y.Doc();
    const fragment = doc.getXmlFragment("prosemirror");
    fragment.insert(0, [block("dup")]);
    watchOwnDeletes(doc);
    doc.transact(() => {
      fragment.delete(0, 1);
      fragment.insert(0, [block("dup"), block("dup")]);
    });
    expect(doc.getMap(MOVES_MAP).size).toBe(0);
  });

  it("1000 sessions of one device: at most MOVES_KEYS declarations, whether their copies are gone or alive", () => {
    for (const keepOld of [false, true]) {
      const main = new Y.Doc();
      main.getXmlFragment("prosemirror").insert(0, [block("start")]);
      watchOwnDeletes(main);
      for (let n = 0; n < 1000; n += 1) session(main, n, keepOld);
      const fragment = main.getXmlFragment("prosemirror");
      const map = main.getMap(MOVES_MAP);
      expect(map.size, `keepOld ${keepOld}`).toBeLessThanOrEqual(MOVES_KEYS);
      expect(map.size, `keepOld ${keepOld}`).toBeGreaterThan(0);
      expect(map.has(String(main.clientID)), `keepOld ${keepOld}: the device's own key survives`).toBe(true);
      if (keepOld) {
        expect(map.size, "live declarations are kept").toBe(MOVES_KEYS);
        expect(fragment.length).toBe(1001);
      }
    }
    // Own key survives even when it sorts first, and dead declarations are pruned before live ones:
    // 16 live declarations, one of them made dead by a delete, then this device declares with key "1".
    const mixed = new Y.Doc();
    mixed.clientID = 42;
    mixed.getXmlFragment("prosemirror").insert(0, [block("start")]);
    watchOwnDeletes(mixed);
    const fragment = mixed.getXmlFragment("prosemirror");
    for (let n = 0; n < MOVES_KEYS; n += 1) session(mixed, n, true);
    const map = mixed.getMap(MOVES_MAP);
    expect(map.size).toBe(MOVES_KEYS);
    mixed.transact(() => { fragment.delete(1, 1); }); // session 0's copy: its declaration is now dead
    mixed.clientID = 1;
    fragment.insert(fragment.length, [block("own")]);
    mixed.transact(() => {
      const at = fragment.length - 1;
      fragment.delete(at, 1);
      fragment.insert(at, [block("own")]);
    });
    expect(map.size).toBe(MOVES_KEYS);
    expect(map.has("1"), "the device's own key survives pruning").toBe(true);
    expect(map.has("100000"), "the dead declaration is pruned before the live ones").toBe(false);
    for (let n = 1; n < MOVES_KEYS; n += 1) {
      expect(map.has(String(100_000 + n)), `live declaration ${n} is kept`).toBe(true);
    }
    // With only live declarations, the device's own key still survives pruning even though it sorts
    // first among them.
    const allLive = new Y.Doc();
    allLive.clientID = 42;
    allLive.getXmlFragment("prosemirror").insert(0, [block("start")]);
    watchOwnDeletes(allLive);
    const another = allLive.getXmlFragment("prosemirror");
    for (let n = 0; n < MOVES_KEYS; n += 1) session(allLive, n, true);
    allLive.clientID = 1;
    another.insert(another.length, [block("own")]);
    allLive.transact(() => {
      const at = another.length - 1;
      another.delete(at, 1);
      another.insert(at, [block("own")]);
    });
    const liveMap = allLive.getMap(MOVES_MAP);
    expect(liveMap.size).toBe(MOVES_KEYS);
    expect(liveMap.has("1"), "the device's own key survives among live declarations").toBe(true);
    // #dfnytm9t: 2 × 1000 sessions, ~1.5 s quiet; past the 5 s default under a parallel full run.
  }, 60_000);
});
