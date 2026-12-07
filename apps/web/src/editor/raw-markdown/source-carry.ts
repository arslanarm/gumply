/**
 * Sync spike (park/sync-spike): keep carried block/table sources honest.
 *
 * A block's source bytes travel in its node attrs so another device can write them back
 * byte-for-byte (D37). `keptBlockSource` / table serialization already ignore a source whose
 * fingerprint no longer matches, which makes a stale write impossible. This plugin additionally
 * clears such sources in the same transaction, so the document (and the Yjs state) does not keep
 * carrying stale bytes for an edited block.
 */
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { clearStaleBlockSources } from "./block-source.js";
import { clearStaleTableSources } from "../table/table.js";

export const MarkdownSourceCarry = Extension.create({
  name: "markdownSourceCarry",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("markdownSourceCarry"),
        appendTransaction(transactions: readonly Transaction[], _oldState: EditorState, newState: EditorState) {
          if (!transactions.some((tr) => tr.docChanged)) return null;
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
