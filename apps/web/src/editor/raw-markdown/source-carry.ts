/**
 * L-E1 (`plan/sync` §15.3): keep carried block/table sources honest.
 *
 * A block's source bytes travel in its node attrs so another device can write them back
 * byte-for-byte (D37). `keptBlockSource` / table serialization already ignore a source whose
 * fingerprint no longer matches, which makes a stale write impossible. This plugin additionally
 * clears such sources in the same transaction, so the document (and the Yjs state) does not keep
 * carrying stale bytes for an edited block.
 */
import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { clearStaleBlockSources, stampBlockSources } from "./block-source.js";
import { clearStaleTableSources, stampTableSources } from "../table/table.js";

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
  const blocks = stampBlockSources(tr);
  const tables = stampTableSources(tr);
  if (!blocks && !tables) return;
  tr.setMeta("addToHistory", false);
  tr.setMeta("preventUpdate", true);
  editor.view.dispatch(tr);
}

export const MarkdownSourceCarry = Extension.create({
  name: "markdownSourceCarry",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("markdownSourceCarry"),
        appendTransaction(transactions: readonly Transaction[], _oldState: EditorState, newState: EditorState) {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          // Never add a step during an IME composition: ProseMirror applies the composed text
          // through its own transactions, and an extra attribute step can abort the composition
          // (the image-block cancel path then deletes the wrong range). Stale sources stay ignored
          // by `keptBlockSource` until the next non-composition transaction clears them.
          if (transactions.some((tr) => tr.getMeta("composition"))) return null;
          // S2: attribute clears are bookkeeping, not user edits; keep them out of undo.
          const tr = newState.tr.setMeta("addToHistory", false);
          const blocks = clearStaleBlockSources(transactions, tr);
          const tables = clearStaleTableSources(transactions, tr);
          return blocks || tables ? tr : null;
        },
      }),
    ];
  },
});
