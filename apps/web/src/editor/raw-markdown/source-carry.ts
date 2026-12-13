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
import { createDocument, Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { changedRanges, clearStaleBlockSourcesAtRanges, registerBlockSources, stampBlockSources } from "./block-source.js";
import { clearStaleTableSourcesAtRanges, registerTableSources, stampTableSources } from "../table/table.js";
import { lastParsedTableSources } from "./markdown-plugin.js";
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

/**
 * #acx8dmzx: stamp the sources on the parsed page before the editor first draws it.
 *
 * Stamped after the view exists (`carrySourcesOnLoad`), every block gets a new node, and
 * ProseMirror redraws the whole page: ~3.5 s for a 1 MB page. Here the page is parsed once from
 * the HTML tiptap-markdown made of it (in its own `onBeforeCreate`, priority 50; this runs after
 * it), registered and stamped exactly as `onCreate` does, and handed to tiptap as the document.
 * `carrySourcesOnLoad` in `onCreate` then finds every block stamped and does nothing. If anything
 * here fails, the page opens as before and `onCreate` stamps it (logged, never silent).
 */
export const CarrySourcesBeforeView = Extension.create({
  name: "carrySourcesBeforeView",
  priority: 40,
  onBeforeCreate() {
    const content = this.editor.options.content;
    if (typeof content !== "string") return;
    try {
      const doc = createDocument(content, this.editor.schema, this.editor.options.parseOptions);
      registerTableSources(doc, lastParsedTableSources());
      registerBlockSources(doc);
      const batch = new AttrBatch(doc);
      stampBlockSources(batch);
      stampTableSources(batch);
      stampQuoteLines(batch);
      const stamped = batch.stamped();
      // tiptap takes a ProseMirror node as is (createNodeFromContent); its `Content` type doesn't
      // list it. tiptap-markdown puts the page's text back in `onCreate`.
      if (stamped) this.editor.options.content = stamped as unknown as typeof this.editor.options.content;
    } catch (error) {
      console.warn(`[gumply] editor_presource_failed: ${error instanceof Error ? error.name : "unknown"}`);
    }
  },
});
