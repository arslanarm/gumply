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
 *
 * Whether it is frozen is this editor's plugin state, set by a transaction meta: never shared
 * with another editor (TipTap extension storage is), and a new editor always starts unfrozen.
 */
import { Extension } from "@tiptap/core";
import type { EditorView } from "@tiptap/pm/view";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { ySyncPluginKey } from "y-prosemirror";

export const reloadFreezeKey = new PluginKey<boolean>("gumplyReloadFreeze");

/** Freeze or thaw this view's document (a transaction that changes nothing else). */
export function setReloadFrozen(view: EditorView, frozen: boolean): void {
  view.dispatch(view.state.tr.setMeta(reloadFreezeKey, frozen));
}

export const ReloadFreeze = Extension.create({
  name: "reloadFreeze",
  addProseMirrorPlugins() {
    return [
      new Plugin<boolean>({
        key: reloadFreezeKey,
        state: {
          init: () => false,
          apply: (tr, frozen) => {
            const set = tr.getMeta(reloadFreezeKey) as boolean | undefined;
            return set ?? frozen;
          },
        },
        filterTransaction: (tr, state) => {
          if (!reloadFreezeKey.getState(state) || !tr.docChanged) return true;
          const sync = tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean } | undefined;
          if (sync?.isChangeOrigin === true) return true;
          console.warn("[reload] edit_refused_frozen");
          return false;
        },
      }),
    ];
  },
});
