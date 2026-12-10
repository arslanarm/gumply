/**
 * L-E1 acceptance: the carried-source bookkeeping stays inside the per-keystroke budget on a
 * large page (plan/sync §15.3 L-E1, @lead's ≤16 ms ruling on a 1.7 MB page).
 *
 * Only the edited block is fingerprinted (the changed-range clear), so a keystroke costs
 * O(changed blocks), not O(page). Each sample is the **first** edit of an untouched block, which
 * is the expensive case: after that edit the block's source is cleared and later keystrokes in it
 * are cheaper. Measured on the real headless editor pipeline.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { makeEditor, setupDom } from "./support/editor.js";

beforeAll(() => setupDom());

const BUDGET_MS = 16;
const PARAGRAPHS = 4000;
const FILLER = "Some words that make up a realistic paragraph of note text, kept plain. ";

function bigPage(): string {
  const line = `Paragraph with a few words. ${FILLER.repeat(6)}`; // ~490 chars
  const blocks: string[] = [];
  for (let i = 0; i < PARAGRAPHS; i += 1) blocks.push(`-${i}- ${line}`);
  return blocks.join("\n\n");
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

describe("carried-source keystroke budget", () => {
  it(`stays at or under ${BUDGET_MS} ms per keystroke on a ~1.7 MB page`, () => {
    const page = bigPage();
    expect(page.length).toBeGreaterThan(1_700_000);
    const editor = makeEditor(page);

    const nodeAt = (index: number): PMNode => {
      let found: PMNode | null = null;
      editor.state.doc.descendants((node) => {
        if (!found && node.type.name === "paragraph" && node.textContent.startsWith(`-${index}- `)) found = node;
        return !found;
      });
      if (!found) throw new Error(`no paragraph ${index}`);
      return found;
    };

    const posOf = (index: number): number => {
      let at = -1;
      editor.state.doc.descendants((node, pos) => {
        if (at < 0 && node.type.name === "paragraph" && node.textContent.startsWith(`-${index}- `)) {
          at = pos + node.content.size;
        }
        return at < 0;
      });
      if (at < 0) throw new Error(`no paragraph ${index}`);
      return at;
    };

    // Warm up ProseMirror's internal caches on blocks we do not measure.
    for (const index of [1, 2, 3]) editor.view.dispatch(editor.state.tr.insertText("w", posOf(index)));

    const samples: number[] = [];
    for (const index of [200, 900, 1600, 2300, 3000, 3700, 3950]) {
      // The block must carry its source before the edit and lose it after, or this would
      // measure nothing (the clear is the expensive part).
      expect(typeof nodeAt(index).attrs.blockSource).toBe("string");
      const tr = editor.state.tr.insertText("x", posOf(index));
      const start = performance.now();
      editor.view.dispatch(tr);
      samples.push(performance.now() - start);
      expect(nodeAt(index).attrs.blockSource).toBeNull();
    }

    const ms = median(samples);
    // eslint-disable-next-line no-console
    console.log(`carried-source keystroke median: ${ms.toFixed(2)} ms over ${samples.length} samples`);
    expect(ms).toBeLessThanOrEqual(BUDGET_MS);
  }, 120_000);

  it(`stays at or under ${BUDGET_MS} ms on the keystroke that triggers the deferred composition sweep`, () => {
    const page = bigPage();
    const editor = makeEditor(page);
    const nodeAt = (index: number): PMNode => {
      let found: PMNode | null = null;
      editor.state.doc.descendants((node) => {
        if (!found && node.type.name === "paragraph" && node.textContent.startsWith(`-${index}- `)) found = node;
        return !found;
      });
      if (!found) throw new Error(`no paragraph ${index}`);
      return found;
    };
    const endOf = (index: number): number => {
      let at = -1;
      editor.state.doc.descendants((node, pos) => {
        if (at < 0 && node.type.name === "paragraph" && node.textContent.startsWith(`-${index}- `)) {
          at = pos + node.content.size;
        }
        return at < 0;
      });
      if (at < 0) throw new Error(`no paragraph ${index}`);
      return at;
    };

    editor.view.dispatch(editor.state.tr.insertText("w", endOf(1))); // warm up

    const samples: number[] = [];
    for (const [a, b] of [[200, 201], [900, 901], [1600, 1601], [2300, 2301], [3000, 3001]] as const) {
      expect(typeof nodeAt(a).attrs.blockSource).toBe("string");
      // Compose in A (not timed): its changed range is deferred.
      editor.view.dispatch(editor.state.tr.insertText("に", endOf(a)).setMeta("composition", 1));
      expect(typeof nodeAt(a).attrs.blockSource).toBe("string");
      // The edit in B triggers the sweep of A's deferred range plus B's own clear.
      const start = performance.now();
      editor.view.dispatch(editor.state.tr.insertText("x", endOf(b)));
      samples.push(performance.now() - start);
      expect(nodeAt(a).attrs.blockSource).toBeNull();
    }

    const ms = median(samples);
    // eslint-disable-next-line no-console
    console.log(`composition-sweep keystroke median: ${ms.toFixed(2)} ms over ${samples.length} samples`);
    expect(ms).toBeLessThanOrEqual(BUDGET_MS);
  }, 120_000);
});
