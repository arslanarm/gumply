/**
 * #gb77kfhz: while a Reload keeps the editor's text in History and fetches the page again, the
 * editor is frozen (#2dkakces). `setEditable(false)` only stops input through the DOM; editor
 * commands (toolbar marks, the palette's insert and turn-into, the context menu, table controls)
 * still dispatch. Such an edit would schedule a save that the Reload's `retire()` then clears: in
 * neither History nor the file. So every local transaction that changes the document is refused
 * while frozen, whatever command sent it, and a code says so (§1.2).
 *
 * A peer's change on a live page (y-prosemirror's `isChangeOrigin`) still applies: it isn't
 * typed here, and refusing it would leave the editor out of step with the shared document.
 */
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { ySyncPluginKey } from "y-prosemirror";

export const reloadFreezeKey = new PluginKey("gumplyReloadFreeze");

export interface ReloadFreezeStorage {
  frozen: boolean;
}

export const ReloadFreeze = Extension.create<Record<string, never>, ReloadFreezeStorage>({
  name: "reloadFreeze",
  addStorage: () => ({ frozen: false }),
  addProseMirrorPlugins() {
    const storage = this.storage;
    return [
      new Plugin({
        key: reloadFreezeKey,
        filterTransaction: (tr) => {
          if (!storage.frozen || !tr.docChanged) return true;
          const sync = tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined;
          if (sync?.isChangeOrigin === true) return true;
          console.warn("[reload] edit_refused_frozen");
          return false;
        },
      }),
    ];
  },
});
