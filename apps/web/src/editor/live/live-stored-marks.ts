import { Plugin, PluginKey } from "@tiptap/pm/state";
import { ySyncPluginKey } from "y-prosemirror";

export const liveStoredMarksKey = new PluginKey("gumplyLiveStoredMarks");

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
 * So after a remote change (not an undo or redo), with a caret both before and
 * after, and the same marks at the caret as before, the stored marks are put back
 * as they were. Stored marks are no step: nothing is sent and no text changes.
 */
export function liveStoredMarks(): Plugin {
  return new Plugin({
    key: liveStoredMarksKey,
    appendTransaction(transactions, before, after) {
      if (before.storedMarks === null || after.storedMarks !== null) return null;
      const remote = transactions.some((tr) => {
        const meta = tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean } | undefined;
        return meta?.isChangeOrigin === true && meta.isUndoRedoOperation !== true;
      });
      if (!remote || transactions.some((tr) => tr.storedMarksSet)) return null;
      if (!before.selection.empty || !after.selection.empty) return null;
      const was = before.selection.$head.marks();
      const now = after.selection.$head.marks();
      if (was.length !== now.length || was.some((mark, index) => !mark.eq(now[index]!))) return null;
      return after.tr.setStoredMarks(before.storedMarks).setMeta("addToHistory", false);
    },
  });
}
