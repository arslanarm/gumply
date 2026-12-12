/**
 * #h5s68fvz: Tab and Shift+Tab inside a list item always stay in the editor.
 *
 * The list items' own bindings indent and outdent, and return false when they can't (the
 * first item, an item already as deep as it goes). The key then fell through to the
 * browser, which moved focus out of the page, so the next letter typed was lost. As in
 * Notion and Obsidian, Tab in a list does nothing there instead, and Shift+Tab on a
 * top-level item doesn't take it out of its list. Code blocks and tables
 * inside an item keep their own Tab.
 */
import { Extension, type Editor } from "@tiptap/core";

const ITEMS = new Set(["listItem", "taskItem"]);
const OWN_TAB = new Set(["codeBlock", "tableCell", "tableHeader"]);

/** The list item the caret is in (its type, and whether it sits under another item), unless something inside it handles Tab itself. */
function itemAtCaret(editor: Editor): { type: string; nested: boolean } | null {
  const { $from } = editor.state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const name = $from.node(depth).type.name;
    if (OWN_TAB.has(name)) return null;
    if (ITEMS.has(name)) return { type: name, nested: depth >= 3 && ITEMS.has($from.node(depth - 2).type.name) };
  }
  return null;
}

/**
 * The items the selection is in no longer carry the number they were written with: it was
 * their old list's. The lists on both sides are then numbered from their start.
 */
function forgetNumbers(editor: Editor): void {
  const { state } = editor;
  const { from, to } = state.selection;
  const tr = state.tr;
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name !== "listItem" || node.attrs.markdownNumber == null) return true;
    // Only an item whose own text is selected, not the item it sits under.
    const textEnd = pos + 1 + (node.firstChild?.nodeSize ?? 0);
    if (textEnd >= from && pos + 1 <= to) tr.setNodeMarkup(pos, undefined, { ...node.attrs, markdownNumber: null });
    return true;
  });
  if (tr.docChanged) editor.view.dispatch(tr);
}

export const ListTabKeys = Extension.create({
  name: "listTabKeys",
  // Before the items' own bindings, so this decides whether the key is consumed.
  priority: 1000,

  addKeyboardShortcuts() {
    return {
      Tab: () => {
        const item = itemAtCaret(this.editor);
        if (!item) return false;
        if (this.editor.commands.sinkListItem(item.type)) forgetNumbers(this.editor);
        return true;
      },
      // A top-level item stays in its list (@lead): Enter on an empty item or Backspace at
      // an item's start leaves it.
      "Shift-Tab": () => {
        const item = itemAtCaret(this.editor);
        if (!item) return false;
        if (item.nested && this.editor.commands.liftListItem(item.type)) forgetNumbers(this.editor);
        return true;
      },
    };
  },
});

/**
 * #x6p477n2: Tab and Shift+Tab never take focus out of the page body. Lists, code blocks and
 * tables bind them first; whatever they leave (a plain paragraph, a heading, a table's first
 * cell) ends here and does nothing, as in Notion and Google Docs. Falling through to the
 * browser moved focus to the page header ("Add property", then More), so the text typed next
 * made properties, and two spaces opened More and deleted the page.
 *
 * Esc is the keyboard's way out (@lead): when nothing else takes it (the "/", "[[" and emoji
 * menus, a code block, a raw-markdown source), it leaves the editor, and Tab then moves through
 * the rest of the app as before.
 */
export const KeepTabInPage = Extension.create({
  name: "keepTabInPage",
  // Last of all the editor's bindings.
  priority: 1,

  addKeyboardShortcuts() {
    return {
      Tab: () => true,
      "Shift-Tab": () => true,
      Escape: () => {
        const dom = this.editor.view.dom as HTMLElement;
        // Pen, eraser or shape mode: Escape leaves that mode (PageInk), not the page.
        if (dom.closest(".editor-host")?.querySelector(".page-ink-layer.is-active")) return false;
        dom.blur();
        return true;
      },
    };
  },
});
