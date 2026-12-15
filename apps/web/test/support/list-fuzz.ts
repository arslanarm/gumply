/**
 * #7igefiqq, randomized (after @opus-reviewer2's fuzz): two devices live on one list, each doing
 * 1-3 random Tab / Shift+Tab / typing at the same moment, then exchanging updates and putting
 * back what they lost. Both editors must agree, no item text may be there fewer times than before
 * (a duplicate is allowed: when it can't tell, a device brings an item back rather than lose it),
 * and every typed word must survive.
 *
 * Fixed seeds (by default 600 per clientID order, 150 in the rejoin and wait modes), so a failure
 * is repeatable: FUZZ_SEED=<n> runs one, FUZZ_FROM / FUZZ_N / FUZZ_SEEDS a range (see `seeds`).
 * Each delivery order of the devices' edits is drawn from the seed too.
 * Used by live-list-moves-fuzz*.test.ts, one file per kind of text so they run side by side.
 */
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { Extension, type Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { prosemirrorToYDoc, ySyncPlugin } from "y-prosemirror";
import { makeEditor, readMarkdown, setupDom } from "./editor.js";
import { createRescuer } from "../../src/editor/live/live-rescue.js";
import { pasteTwoOver } from "./y-paste.js";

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
interface Pair {
  a: Editor;
  b: Editor;
  exchange(aFirst: boolean): void;
  /** Deliver what `to`'s peer has queued for it, in order, each edit as its own update. */
  deliver(to: "A" | "B"): void;
  /** Hand `to` one update as it comes (a whole state, say). */
  send(to: "A" | "B", update: Uint8Array): void;
  /** Drop what is queued for `to`: it went by another way. */
  drop(to: "A" | "B"): void;
  /** How many edits are queued for `to`. */
  queued(to: "A" | "B"): number;
  /** Drop the edits queued for `to` from index `from` on (#ibh3fiyu: they go only inside a whole state). */
  dropFrom(to: "A" | "B", from: number): void;
  doc(who: "A" | "B"): Y.Doc;
  flush(): void;
  /** A few more rounds, as in a live room, until both have each other's put-backs. */
  settle(): void;
  destroy(): void;
}

function pair(content: string): Pair {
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
  const settle = () => {
    for (let round = 0; round < 3; round += 1) {
      deliver(toA, rescueA);
      deliver(toB, rescueB);
      rescueA.flush();
      rescueB.flush();
    }
  };
  return {
    a,
    b,
    deliver(to) {
      if (to === "A") deliver(toA, rescueA);
      else deliver(toB, rescueB);
    },
    send(to, update) {
      (to === "A" ? rescueA : rescueB).apply(update);
    },
    drop(to) {
      (to === "A" ? toA : toB).length = 0;
    },
    queued: (to) => (to === "A" ? toA : toB).length,
    dropFrom(to, from) {
      (to === "A" ? toA : toB).length = from;
    },
    doc: (who) => (who === "A" ? docA : docB),
    flush() {
      rescueA.flush();
      rescueB.flush();
    },
    settle,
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
      settle();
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

/**
 * How many seeds a normal run checks per clientID order (seed 197 of the review's first fuzz found
 * R3, a lost nested item). The rejoin and wait modes cost several times a live seed: fewer of them
 * by default keeps the unit suite quick; reviewers run fresh ranges with the variables below.
 */
const DEFAULT_SEEDS = { live: 600, rejoin: 150, wait: 150 } as const;

/**
 * FUZZ_SEED=<n> runs one seed; FUZZ_FROM=<first> FUZZ_N=<last> a range; FUZZ_SEEDS=<count> that
 * many from FUZZ_FROM (1 if unset). FUZZ_FROM alone runs the mode's default count from there.
 */
function seeds(mode: keyof typeof DEFAULT_SEEDS): number[] {
  const env = process.env;
  if (env.FUZZ_SEED) return [Number(env.FUZZ_SEED)];
  const from = Number(env.FUZZ_FROM ?? 1);
  const count = env.FUZZ_N ? Number(env.FUZZ_N) - from + 1 : env.FUZZ_SEEDS ? Number(env.FUZZ_SEEDS) : DEFAULT_SEEDS[mode];
  if (!Number.isInteger(from) || !Number.isInteger(count) || count < 1) throw new Error("list fuzz: FUZZ_FROM/FUZZ_N/FUZZ_SEEDS must give at least one whole seed");
  return Array.from({ length: count }, (_, i) => from + i);
}

/**
 * The fuzz, over lists with repeated texts or with every item's text its own.
 *
 * `rejoin` (#qbhjkdc5): one device's connection drops after k of its edits (k drawn per seed, 0 to
 * all). The other device edits meanwhile, and so does it. Back, it is replayed the room's edits one
 * by one; then the room gets, in the order the app sends them, its outbox one edit at a time, its
 * whole state (the resume after a restart) and the renderer's catch-up since what it last sent.
 * Both whole updates carry every delete the device knows, including of what reached it only after
 * it had deleted the element around it: they must come after its own edits, or the other device
 * takes those as deleted on purpose.
 *
 * `wait` (#ibh3fiyu): as `rejoin`, and the device also edits while it waits for the room to answer.
 * Those edits go out one by one after the outbox and before the whole state, as the session sends
 * them. `merged` is the order before #ibh3fiyu: they reach the room only inside the whole state;
 * with it, `expectLoss` asserts that some seed does lose something (the fuzz sees the difference).
 */
export function defineListFuzz(
  unique: boolean,
  mode: "live" | "rejoin" | "wait" = "live",
  fixed?: number[],
  options: { merged?: boolean; expectLoss?: boolean } = {},
): void {
  beforeAll(() => setupDom());

  const what = mode === "live"
    ? "#7igefiqq: random concurrent list edits lose nothing"
    : mode === "rejoin"
      ? "#qbhjkdc5: a device back after a dropped connection loses nothing"
      : options.expectLoss
        ? "#ibh3fiyu: edits made while waiting for the room, merged into the whole state, do lose something"
        : "#ibh3fiyu: a device back after a dropped connection, editing while it waits for the room, loses nothing";
  const title = `${what}${fixed ? ` (seeds ${fixed.join(", ")})` : ""}`;
  describe.each(["A lower", "B lower"] as const)(`${title} (${unique ? "unique" : "repeated"} texts, %s)`, (which) => {
    beforeAll(() => {
      order = which;
    });

    it("Tab, Shift+Tab and typing on both devices", async () => {
      const failures: string[] = [];
      for (const seed of fixed ?? seeds(mode)) {
        // Let the test runner's worker answer now and then (a minute of work in one go times it out).
        if (seed % 20 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
        const r = rng(seed * (which === "A lower" ? 7 : 13) + (mode === "rejoin" ? 5 : mode === "wait" ? 11 : 0));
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
        const edit = (editor: Editor, who: "A" | "B", n: number) => {
          for (let k = 0; k < n; k += 1) {
            const list = blocks(editor);
            if (list.length === 0) break;
            const pick = list[Math.floor(r() * list.length)]!;
            caretAt(editor, pick.text, pick.nth);
            const op = r();
            const what = op < 0.55 ? "Tab" : op < 0.8 ? "Shift+Tab" : op < 0.9 ? "type" : "paste";
            ops.push(`${who} ${what} ${pick.text}#${pick.nth}`);
            if (op < 0.55) press(editor, "Tab");
            else if (op < 0.8) press(editor, "Tab", true);
            else if (op < 0.9) {
              const word = ` z${who}${token++}q`;
              typed.push(word.trim());
              const { from, to } = editor.state.selection;
              editor.view.dispatch(editor.state.tr.insertText(word, from, to));
            } else {
              // #dpvgzfnx: one local edit replaces a line with two blocks of the same text.
              pasteTwoOver(devices.doc(who), pick.text);
            }
          }
        };
        try {
          if (mode === "live") {
            for (const [editor, who] of [[a, "A"], [b, "B"]] as const) edit(editor, who, 1 + Math.floor(r() * 3));
            // Which device's edits reach the other first.
            devices.exchange(r() < 0.5);
          } else {
            const back = r() < 0.5 ? "A" : "B";
            const other = back === "A" ? "B" : "A";
            const editorOf = (who: "A" | "B") => (who === "A" ? a : b);
            const total = 1 + Math.floor(r() * 3);
            const online = Math.floor(r() * (total + 1));
            ops.push(`${back} drops after ${online} of ${total}`);
            // Online: these reach the other device as they happen.
            edit(editorOf(back), back, online);
            devices.deliver(other);
            devices.flush();
            // The connection is gone: both edit, nothing crosses.
            edit(editorOf(other), other, 1 + Math.floor(r() * 3));
            edit(editorOf(back), back, total - online);
            if (mode === "wait") {
              // Back, before the room has answered: more edits, which wait in the session's queue.
              const outbox = devices.queued(other);
              const waiting = 1 + Math.floor(r() * 2);
              ops.push(`${back} waits with ${waiting}${options.merged ? " (merged)" : ""}`);
              edit(editorOf(back), back, waiting);
              // Before #ibh3fiyu: they went only inside the whole state.
              if (options.merged) devices.dropFrom(other, outbox);
            }
            // While joined, the renderer marks every local edit sent (main keeps it in the outbox).
            const sentSv = Y.encodeStateVector(devices.doc(back));
            // Back: the room's edits are replayed to it first, then its own go out.
            devices.deliver(back);
            devices.deliver(other);
            devices.send(other, Y.encodeStateAsUpdate(devices.doc(back)));
            devices.send(other, Y.encodeStateAsUpdate(devices.doc(back), sentSv));
            devices.flush();
            devices.settle();
          }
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
      if (options.expectLoss) expect(failures.length).toBeGreaterThan(0);
      else expect(failures.slice(0, 3).join("\n=====\n")).toBe("");
    }, 600_000);
  });
}
