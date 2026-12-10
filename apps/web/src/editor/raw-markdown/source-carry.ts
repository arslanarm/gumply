/**
 * L-E1 (`plan/sync-live` §15.3): keep carried block/table sources honest.
 *
 * A block's source bytes travel in its node attrs so another device can write them back
 * byte-for-byte (D37). `keptBlockSource` / table serialization already ignore a source whose
 * fingerprint no longer matches, which makes a stale write impossible. This plugin additionally
 * clears such sources in the same transaction, so the document (and the Yjs state) does not keep
 * carrying stale bytes for an edited block.
 *
 * **Never during an IME composition.** ProseMirror applies composed text through transactions;
 * rewriting a node's attrs mid-composition redraws its DOM and breaks the in-flight composition
 * (the image-block cancelled-composition path then deletes the wrong range). While composing, the
 * clear is deferred; on the first non-composition doc-changing transaction afterwards the whole
 * document is swept, so a block touched during the composition is not missed.
 */
import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { clearAllStaleBlockSources, clearStaleBlockSources, stampBlockSources } from "./block-source.js";
import { clearAllStaleTableSources, clearStaleTableSources, stampTableSources } from "../table/table.js";

const carryKey = new PluginKey<boolean>("markdownSourceCarry");

export const MarkdownSourceCarry = Extension.create({
  name: "markdownSourceCarry",
  addProseMirrorPlugins() {
    return [
      new Plugin<boolean>({
        key: carryKey,
        // `true` while a composition changed the document and its sweep has not run yet.
        state: {
          init: () => false,
          apply(tr, pending) {
            if (!tr.docChanged) return pending;
            return Boolean(tr.getMeta("composition")) ? true : false;
          },
        },
        appendTransaction(transactions: readonly Transaction[], oldState: EditorState, newState: EditorState) {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          // Still inside a composition: defer (see the header).
          if (transactions.some((tr) => tr.getMeta("composition"))) return null;
          // S2: attribute clears are bookkeeping, not user edits; keep them out of undo.
          const tr = newState.tr.setMeta("addToHistory", false);
          // Was a composition pending before this transaction? Then sweep the whole document so
          // blocks touched during the composition are cleared too; otherwise clear only the
          // blocks this transaction changed.
          const pending = carryKey.getState(oldState) === true;
          const blocks = pending ? clearAllStaleBlockSources(tr) : clearStaleBlockSources(transactions, tr);
          const tables = pending ? clearAllStaleTableSources(tr) : clearStaleTableSources(transactions, tr);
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
  const blocks = stampBlockSources(tr);
  const tables = stampTableSources(tr);
  if (!blocks && !tables) return;
  tr.setMeta("addToHistory", false);
  tr.setMeta("preventUpdate", true);
  editor.view.dispatch(tr);
}
