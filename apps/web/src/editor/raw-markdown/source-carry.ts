/**
 * L-E1 (`plan/sync-live` §15.3): keep carried block/table sources honest.
 *
 * A block's source bytes travel in its node attrs so another device can write them back
 * byte-for-byte (D37). `keptBlockSource` / table serialization already ignore a source whose
 * fingerprint no longer matches, which makes a stale write impossible. This plugin additionally
 * clears such sources in the same transaction, so the document (and the Yjs state) does not keep
 * carrying stale bytes for an edited block.
 *
 * **Never rewrite node attrs while an IME composition is in flight** (the real `view.composing`
 * state, not just a transaction meta): a redraw breaks the composition, and the image-block
 * cancelled-composition path then deletes the wrong range. Deferred composition ranges are
 * accumulated and mapped through later transactions, then cleared on the first transaction that
 * arrives after the composition ends — O(changed), never a whole-document sweep.
 */
import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { changedRanges, clearStaleBlockSourcesAtRanges, stampBlockSources } from "./block-source.js";
import { clearStaleTableSourcesAtRanges, stampTableSources } from "../table/table.js";
import { stampQuoteLines } from "./block-joins.js";
import { AttrBatch } from "./attr-batch.js";

const carryKey = new PluginKey("markdownSourceCarry");

export const MarkdownSourceCarry = Extension.create({
  name: "markdownSourceCarry",
  addProseMirrorPlugins() {
    let view: EditorView | null = null;
    /** Ranges (in current-document coordinates) changed while a composition was in flight. */
    let pending: Array<[number, number]> = [];

    const mapThrough = (transactions: readonly Transaction[], pos: number, assoc: number): number => {
      let at = pos;
      for (const tr of transactions) at = tr.mapping.map(at, assoc);
      return at;
    };

    return [
      new Plugin({
        key: carryKey,
        view(instance) {
          view = instance;
          return {
            destroy() {
              if (view === instance) view = null;
            },
          };
        },
        appendTransaction(transactions: readonly Transaction[], _oldState: EditorState, newState: EditorState) {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          // Move the deferred ranges into this batch's coordinates first.
          pending = pending.map(
            ([from, to]) => [mapThrough(transactions, from, -1), mapThrough(transactions, to, 1)] as [number, number],
          );
          const composing = (view?.composing ?? false) || transactions.some((tr) => tr.getMeta("composition"));
          if (composing) {
            // Sticky: keep the ranges until a transaction arrives after the composition ends
            // (a batch that mixes composition and non-composition steps must not lose them).
            pending.push(...changedRanges(transactions));
            return null;
          }
          const ranges = [...pending, ...changedRanges(transactions)];
          pending = [];
          if (ranges.length === 0) return null;
          // S2: attribute clears are bookkeeping, not user edits; keep them out of undo.
          const tr = newState.tr.setMeta("addToHistory", false);
          const blocks = clearStaleBlockSourcesAtRanges(ranges, tr);
          const tables = clearStaleTableSourcesAtRanges(ranges, tr);
          return blocks || tables ? tr : null;
        },
      }),
    ];
  },
});

/**
 * Stamp the freshly parsed block and table sources onto the document once, when a page opens.
 *
 * This is bookkeeping, not a user edit: `preventUpdate` stops tiptap's `update` event (so the
 * editor does not autosave a page nobody touched) and `addToHistory: false` keeps the attribute
 * change out of undo. y-prosemirror still sees the transaction through its plugin view, so live
 * sync is unaffected. Used by both the app's `Editor.tsx` and the headless test harness.
 */
export function carrySourcesOnLoad(editor: Editor): void {
  const tr = editor.state.tr;
  // #acx8dmzx: every stamp in one step (one step per node was quadratic on a big page).
  const batch = new AttrBatch(tr.doc);
  stampBlockSources(batch);
  stampTableSources(batch);
  stampQuoteLines(batch);
  if (!batch.apply(tr)) return;
  tr.setMeta("addToHistory", false);
  tr.setMeta("preventUpdate", true);
  editor.view.dispatch(tr);
}
