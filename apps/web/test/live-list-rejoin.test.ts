/**
 * #qbhjkdc5: what the rejoin fuzz (support/list-fuzz.ts, mode `rejoin`) found, as fixed cases.
 * Each device's edits reach the other one transaction at a time, as in a live room.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Extension, type Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { prosemirrorToYDoc, ySyncPlugin } from "y-prosemirror";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { createRescuer, type Rescuer } from "../src/editor/live/live-rescue.js";

beforeAll(() => setupDom());

let order: "A lower" | "B lower" = "A lower";

function bound(doc: Y.Doc, content: string): Editor {
  const fragment = doc.getXmlFragment("prosemirror");
  return makeEditor(content, [Extension.create({ name: "testLiveSync", addProseMirrorPlugins: () => [ySyncPlugin(fragment)] })]);
}

function pair(content: string) {
  const seed = makeEditor(content);
  const base = Y.encodeStateAsUpdate(prosemirrorToYDoc(seed.state.doc, "prosemirror"));
  seed.destroy();
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  docA.clientID = order === "A lower" ? 1001 : 2002;
  docB.clientID = order === "A lower" ? 2002 : 1001;
  Y.applyUpdate(docA, base);
  Y.applyUpdate(docB, base);
  const rescueA: Rescuer = createRescuer(docA, () => a.view, { origin: "remote", quietMs: null });
  const rescueB: Rescuer = createRescuer(docB, () => b.view, { origin: "remote", quietMs: null });
  const toA: Uint8Array[] = [];
  const toB: Uint8Array[] = [];
  docA.on("update", (update: Uint8Array, origin: unknown) => { if (origin !== "remote") toB.push(update); });
  docB.on("update", (update: Uint8Array, origin: unknown) => { if (origin !== "remote") toA.push(update); });
  const a = bound(docA, content);
  const b = bound(docB, content);
  const deliver = (queue: Uint8Array[], rescuer: Rescuer) => {
    while (queue.length > 0) rescuer.apply(queue.shift()!);
  };
  return {
    a,
    b,
    docA,
    docB,
    rescueA,
    /** B's edits so far reach A one by one, not settled yet. */
    deliverToA() {
      deliver(toA, rescueA);
    },
    /** A's edits so far reach B one by one, not settled yet. */
    deliverToB() {
      deliver(toB, rescueB);
    },
    /** What A did so far reaches B (and is settled there). */
    toB() {
      deliver(toB, rescueB);
      rescueB.flush();
    },
    exchange() {
      deliver(toB, rescueB);
      deliver(toA, rescueA);
      rescueA.flush();
      rescueB.flush();
      for (let round = 0; round < 3; round += 1) {
        deliver(toA, rescueA);
        deliver(toB, rescueB);
        rescueA.flush();
        rescueB.flush();
      }
    },
  };
}

function caret(editor: Editor, text: string): void {
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    if (at < 0 && node.isTextblock && node.textContent === text) at = pos + 1 + node.content.size;
    return at < 0;
  });
  if (at < 0) throw new Error(`no block "${text}"`);
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
}

function press(editor: Editor, key: string, shift = false): void {
  const view = editor.view;
  const event = new KeyboardEvent("keydown", { key, shiftKey: shift, bubbles: true, cancelable: true });
  view.someProp("handleKeyDown", (handler) => handler(view, event));
}

function type(editor: Editor, text: string): void {
  const { from, to } = editor.state.selection;
  editor.view.dispatch(editor.state.tr.insertText(text, from, to));
}

/** The list items' texts, in order. */
const items = (editor: Editor) => readMarkdown(editor).split("\n").flatMap((line) => {
  const match = /^\s*\d+[.)] (.+)$/.exec(line);
  return match ? [match[1]!] : [];
});

describe.each(["A lower", "B lower"] as const)("#qbhjkdc5: list edits on top of the other device's (%s)", (which) => {
  beforeAll(() => {
    order = which;
  });

  it("typing B saw only the start of: what B didn't see comes back when B moves the item", () => {
    const { a, b, toB, exchange } = pair("Before.\n\n1. one\n2. two\n3. three\n\nAfter.\n");
    caret(a, "two");
    type(a, " seen");
    toB();
    // A goes on typing in the same run (Yjs keeps it one item); B moves the item it saw.
    caret(a, "two seen");
    type(a, " unseen");
    caret(b, "two seen");
    press(b, "Tab");
    exchange();
    expect(readMarkdown(b)).toBe(readMarkdown(a));
    expect(readMarkdown(a)).toContain("unseen");
    expect(items(a).join("|")).toContain("one");
    expect(items(a).filter((text) => text.includes("two"))).toHaveLength(1);
  });

  it("an item put in a list the other device took apart comes back as a list item", () => {
    const { a, b, toB, exchange } = pair("Before.\n\n1. one\n2. two\n3. three\n4. four\n\nAfter.\n");
    // A makes a list under "one"; B sees it.
    caret(a, "two");
    press(a, "Tab");
    toB();
    // B takes that list apart again while A adds "three" to it.
    caret(b, "two");
    press(b, "Tab", true);
    caret(a, "three");
    press(a, "Tab");
    exchange();
    expect(readMarkdown(b)).toBe(readMarkdown(a));
    for (const text of ["one", "two", "three", "four"]) expect(items(a).filter((item) => item === text), `${text} in:\n${readMarkdown(a)}`).toHaveLength(1);
  });

  it("a catch-up that echoes A's own move and brings an unrelated block of the same text doesn't take A's item (#u6nptk5q)", () => {
    const { a, b, docA, docB, rescueA, deliverToA, deliverToB, toB, exchange } = pair("Before.\n\n1. one\n2. two\n3. three\n4. four\n\nAfter.\n");
    caret(a, "two");
    press(a, "Tab");
    toB();
    // B takes A's new list apart while A moves "three" into it: A's copy of "three" is lost.
    caret(b, "two");
    press(b, "Tab", true);
    caret(a, "three");
    press(a, "Tab");
    deliverToA();
    deliverToB();
    // B writes a new line that reads "three" (another item), and its catch-up reaches A in the same
    // window: it names A's delete of the original "three" too (an echo), and brings that line.
    const seen = Y.encodeStateVector(docA);
    b.commands.insertContentAt(b.state.doc.content.size, { type: "paragraph", content: [{ type: "text", text: "three" }] });
    rescueA.apply(Y.encodeStateAsUpdate(docB, seen));
    exchange();
    expect(readMarkdown(b)).toBe(readMarkdown(a));
    // A's item and B's new line: two "three"s, none lost.
    expect(readMarkdown(a).match(/three/g) ?? [], readMarkdown(a)).toHaveLength(2);
  });

  it("the rescue logs codes and counts, never the person's text; keeping both copies says so", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const list = `Before.\n\n${Array.from({ length: 8 }, (_, i) => `${i + 1}. secret ${i + 1}`).join("\n")}\n\nAfter.\n`;
      const { a, b, exchange } = pair(list);
      // Both move "secret 5" while each also moves its neighbour: both copies of it are lost.
      caret(a, "secret 3");
      press(a, "Tab");
      caret(a, "secret 5");
      press(a, "Tab");
      caret(b, "secret 4");
      press(b, "Tab");
      caret(b, "secret 5");
      press(b, "Tab");
      exchange();
      expect(items(a).filter((text) => text === "secret 5")).toHaveLength(2);
      const lines = warn.mock.calls.map((call) => call.map(String).join(" "));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).toMatch(/^\[live\] (live_rescue:(kept|repaired):(copy|place|end|lost)|live_dedupe_skipped:last_copy):\d+$/);
        expect(line).not.toContain("secret");
      }
      expect(lines).toContain("[live] live_dedupe_skipped:last_copy:1");
    } finally {
      warn.mockRestore();
    }
  });
});
