/**
 * #7igefiqq, randomized (after @opus-reviewer2's fuzz): two devices live on one list, each doing
 * 1-3 random Tab / Shift+Tab / typing at the same moment, then exchanging updates and putting
 * back what they lost. Both editors must agree, no item text may be there fewer times than before
 * (a duplicate is allowed: when it can't tell, a device brings an item back rather than lose it),
 * and every typed word must survive.
 *
 * Fixed seeds (600 per clientID order), so a failure is repeatable: FUZZ_SEED=<n> runs one,
 * FUZZ_FROM / FUZZ_N a range. Each delivery order of the devices' edits is drawn from the seed too.
 * Used by live-list-moves-fuzz*.test.ts, one file per kind of text so they run side by side.
 */
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Extension, type Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { prosemirrorToYDoc, ySyncPlugin } from "y-prosemirror";
import { makeEditor, readMarkdown, setupDom } from "./editor.js";
import { createRescuer } from "../../src/editor/live/live-rescue.js";

let order: "A lower" | "B lower" = "A lower";

function bound(doc: Y.Doc, content: string): Editor {
  const fragment = doc.getXmlFragment("prosemirror");
  const sync = Extension.create({
    name: "testLiveSync",
    addProseMirrorPlugins: () => [ySyncPlugin(fragment)],
  });
  return makeEditor(content, [sync]);
}

/**
 * Two devices on the same Y state, relayed as in a live room: each local transaction is its own
 * update, delivered in order. (A full-state diff would also carry deletes the sender only saw,
 * which a live room never sends.)
 */
function pair(content: string): { a: Editor; b: Editor; exchange(aFirst: boolean): void; destroy(): void } {
  const seed = makeEditor(content);
  const base = Y.encodeStateAsUpdate(prosemirrorToYDoc(seed.state.doc, "prosemirror"));
  seed.destroy();
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  docA.clientID = order === "A lower" ? 1001 : 2002;
  docB.clientID = order === "A lower" ? 2002 : 1001;
  Y.applyUpdate(docA, base);
  Y.applyUpdate(docB, base);
  const rescueA = createRescuer(docA, () => a.view, { origin: "remote", quietMs: null });
  const rescueB = createRescuer(docB, () => b.view, { origin: "remote", quietMs: null });
  const toB: Uint8Array[] = [];
  const toA: Uint8Array[] = [];
  docA.on("update", (update: Uint8Array, origin: unknown) => { if (origin !== "remote") toB.push(update); });
  docB.on("update", (update: Uint8Array, origin: unknown) => { if (origin !== "remote") toA.push(update); });
  const a = bound(docA, content);
  const b = bound(docB, content);
  const deliver = (queue: Uint8Array[], rescuer: typeof rescueA) => {
    while (queue.length > 0) rescuer.apply(queue.shift()!);
  };
  return {
    a,
    b,
    exchange(aFirst) {
      if (aFirst) {
        deliver(toB, rescueB);
        deliver(toA, rescueA);
      } else {
        deliver(toA, rescueA);
        deliver(toB, rescueB);
      }
      rescueB.flush();
      rescueA.flush();
      for (let round = 0; round < 3; round += 1) {
        deliver(toA, rescueA);
        deliver(toB, rescueB);
        rescueA.flush();
        rescueB.flush();
      }
    },
    destroy() {
      rescueA.dispose();
      rescueB.dispose();
      a.destroy();
      b.destroy();
      docA.destroy();
      docB.destroy();
    },
  };
}

function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

/** The list items' text blocks, each with which occurrence of its text it is. */
function blocks(editor: Editor): Array<{ text: string; nth: number }> {
  const out: Array<{ text: string; nth: number }> = [];
  const seen = new Map<string, number>();
  editor.state.doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (editor.state.doc.resolve(pos).parent.type.name === "listItem") {
      const n = seen.get(node.textContent) ?? 0;
      seen.set(node.textContent, n + 1);
      out.push({ text: node.textContent, nth: n });
    }
    return false;
  });
  return out;
}

function caretAt(editor: Editor, text: string, nth: number): void {
  let at = -1;
  let seen = 0;
  editor.state.doc.descendants((node, pos) => {
    if (at < 0 && node.isTextblock && node.textContent === text) {
      if (seen === nth) at = pos + 1 + node.content.size;
      seen += 1;
    }
    return at < 0;
  });
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
}

function press(editor: Editor, key: string, shift = false): boolean {
  const view = editor.view;
  const event = new KeyboardEvent("keydown", { key, shiftKey: shift, bubbles: true, cancelable: true });
  return view.someProp("handleKeyDown", (handler) => handler(view, event)) ?? false;
}

/** How often each list item text is there. */
function counts(md: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const line of md.split("\n")) {
    const match = /^\s*\d+[.)] (.+)$/.exec(line);
    if (match) found.set(match[1]!, (found.get(match[1]!) ?? 0) + 1);
  }
  return found;
}

/** The seeds a normal run checks (seed 197 of the review's first fuzz found R3, a lost nested item). */
const SEEDS = Array.from({ length: 600 }, (_, i) => i + 1);

function seeds(): number[] {
  if (process.env.FUZZ_SEED) return [Number(process.env.FUZZ_SEED)];
  if (!process.env.FUZZ_N) return SEEDS;
  const from = Number(process.env.FUZZ_FROM ?? 1);
  return Array.from({ length: Number(process.env.FUZZ_N) - from + 1 }, (_, i) => from + i);
}

/** The fuzz, over lists with repeated texts or with every item's text its own. */
export function defineListFuzz(unique: boolean): void {
  beforeAll(() => setupDom());

  describe.each(["A lower", "B lower"] as const)(`#7igefiqq: random concurrent list edits lose nothing (${unique ? "unique" : "repeated"} texts, %s)`, (which) => {
    beforeAll(() => {
      order = which;
    });

    it("Tab, Shift+Tab and typing on both devices", async () => {
      const failures: string[] = [];
      for (const seed of seeds()) {
        // Let the test runner's worker answer now and then (a minute of work in one go times it out).
        if (seed % 20 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
        const r = rng(seed * (which === "A lower" ? 7 : 13));
        const pool = ["dup", "dup", "x", "y"];
        const drawn = Array.from({ length: 6 + Math.floor(r() * 3) }, () => pool[Math.floor(r() * pool.length)]!);
        const texts = unique ? drawn.map((t, i) => `${t}${i}`) : drawn;
        const content = `Before.\n\n${texts.map((t, i) => `${i + 1}. ${t}`).join("\n")}\n\nAfter.\n`;
        const devices = pair(content);
        const { a, b } = devices;
        const before = counts(readMarkdown(a));
        const typed: string[] = [];
        const ops: string[] = [];
        let token = 0;
        for (const [editor, who] of [[a, "A"], [b, "B"]] as const) {
          const n = 1 + Math.floor(r() * 3);
          for (let k = 0; k < n; k += 1) {
            const list = blocks(editor);
            if (list.length === 0) break;
            const pick = list[Math.floor(r() * list.length)]!;
            caretAt(editor, pick.text, pick.nth);
            const op = r();
            ops.push(`${who} ${op < 0.55 ? "Tab" : op < 0.8 ? "Shift+Tab" : "type"} ${pick.text}#${pick.nth}`);
            if (op < 0.55) press(editor, "Tab");
            else if (op < 0.8) press(editor, "Tab", true);
            else {
              const word = ` z${who}${token++}q`;
              typed.push(word.trim());
              const { from, to } = editor.state.selection;
              editor.view.dispatch(editor.state.tr.insertText(word, from, to));
            }
          }
        }
        try {
          // Which device's edits reach the other first.
          devices.exchange(r() < 0.5);
          const md = readMarkdown(a);
          if (readMarkdown(b) !== md) {
            failures.push(`seed ${seed}: the devices differ (${ops.join("; ")})\n${md}\n---\n${readMarkdown(b)}`);
            continue;
          }
          // Typed words change a block's text: count the items without them.
          const after = counts(md.replace(/ z[AB]\d+q/g, ""));
          for (const [text, n] of before) {
            if ((after.get(text) ?? 0) < n) failures.push(`seed ${seed}: "${text}" ${n} -> ${after.get(text) ?? 0} (${ops.join("; ")})\n${content}=>\n${md}`);
          }
          for (const word of typed) if (!md.includes(word)) failures.push(`seed ${seed}: typed ${word} lost (${ops.join("; ")})\n${md}`);
        } catch (error) {
          failures.push(`seed ${seed}: threw ${(error as Error).message}`);
        } finally {
          devices.destroy();
        }
      }
      expect(failures.slice(0, 3).join("\n=====\n")).toBe("");
    }, 600_000);
  });
}
