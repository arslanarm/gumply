import type { EditorState } from "@tiptap/pm/state";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { ySyncPluginKey } from "y-prosemirror";

export const liveStoredMarksKey = new PluginKey("gumplyLiveStoredMarks");

/** How much of the text right before the caret has to be unchanged: the input rules' reach for a typed mark. */
const CONTEXT_CHARS = 32;

/** The caret's block type and the text right before it in that block. */
function caretContext(state: EditorState): string {
  const $head = state.selection.$head;
  const before = $head.parent.textBetween(Math.max(0, $head.parentOffset - CONTEXT_CHARS), $head.parentOffset, undefined, "￼");
  return `${$head.parent.type.name}\u0000${before}`;
}

/**
 * #vmuzmae2: a remote change must not change what the person types next.
 *
 * y-prosemirror applies every remote change as one transaction that replaces the
 * whole document, and ProseMirror drops the stored marks on any document change.
 * The stored marks are what a typed `**bold**` or `_it_` leaves behind ("bold off
 * from here"), and what Mod-B with nothing selected sets; without them the next
 * character takes the marks of the one before it, so a closed bold ran on to the
 * end of the line whenever a peer's edit arrived between two keys.
 *
 * So the stored marks are put back as they were, only when all of these hold:
 * - the change came from a peer (y-prosemirror's `isChangeOrigin`). A local caret
 *   move or edit drops them as it does alone (Mod-B, click elsewhere, type: not bold);
 * - it isn't a Yjs undo or redo, which drops them as ProseMirror's own undo does;
 * - the caret is still right after the same text, in the same kind of block. If the
 *   peer's edit moved it (its paragraph deleted, or text changed just before it),
 *   what was stored for the old spot isn't put on the new one;
 * - the marks around the caret are the same. If the peer changed them (made the
 *   text italic), the peer's marks win and the stored ones are dropped, as before
 *   this fix: conservative, nothing the person didn't see is applied.
 * Any selection, empty or not, is fine: stored marks apply to what replaces it.
 * Stored marks are no step: nothing is sent, no text changes, no history entry.
 */
export function liveStoredMarks(): Plugin {
  return new Plugin({
    key: liveStoredMarksKey,
    appendTransaction(transactions, before, after) {
      // Nothing stored, or something set new stored marks (a plugin, this same dispatch): leave them.
      if (before.storedMarks === null || after.storedMarks !== null) return null;
      const remote = transactions.some((tr) => {
        const meta = tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean } | undefined;
        return meta?.isChangeOrigin === true && meta.isUndoRedoOperation !== true;
      });
      if (!remote) return null;
      if (caretContext(before) !== caretContext(after)) return null;
      const was = before.selection.$head.marks();
      const now = after.selection.$head.marks();
      if (was.length !== now.length || was.some((mark, index) => !mark.eq(now[index]!))) return null;
      return after.tr.setStoredMarks(before.storedMarks).setMeta("addToHistory", false);
    },
  });
}
