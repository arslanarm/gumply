/**
 * Block-level editor commands for the Notion-style gutter/menu (Q1a).
 * The pure document math lives in `lib/blocks.ts`; these wrappers put the
 * caret in the block, apply TipTap commands and keep focus in the editor.
 */
import { Extension } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import {
  blockAt,
  duplicateBlock,
  moveBlock,
  type BlockDirection,
  type BlockRef,
} from "../lib/blocks.js";
import { t } from "../i18n/index.js";
import { turnIntoColumns } from "./columns/commands.js";
import { turnIntoImageBlock, type ImageTurnKind } from "./image-blocks/commands.js";
import { webEmbedUrl } from "@gumply/core";

export type TurnIntoKind =
  | "text"
  | "h1"
  | "h2"
  | "h3"
  | "bullet"
  | "ordered"
  | "todo"
  | "quote"
  | "callout"
  | "toggle"
  | "code"
  | "columns"
  | "webPage"
  | ImageTurnKind;

/** "Turn into" choices, in menu order (block menu, selection toolbar, context menu). */
export const TURN_INTO: ReadonlyArray<{ readonly kind: TurnIntoKind; readonly label: string }> = (
  ["text", "h1", "h2", "h3", "bullet", "ordered", "todo", "quote", "callout", "toggle", "code", "columns", "gallery", "carousel", "images", "webPage"] as const
).map((kind) => ({
  kind,
  // A getter: the label follows the interface language (#7h5utv23).
  get label() {
    return t(`blocks.turnInto.${kind}`);
  },
}));

/**
 * "Turn into → Web page" applies only to a paragraph that is one bare https
 * link: one text child, whose link (when it has one) points at the same text.
 */
export function canTurnIntoWebPage(node: PMNode): boolean {
  if (node.type.name !== "paragraph" || node.childCount !== 1) return false;
  const child = node.firstChild;
  if (!child || !child.isText) return false;
  const text = (child.text ?? "").trim();
  if (!(webEmbedUrl(text) instanceof URL)) return false;
  const link = child.marks.find((mark) => mark.type.name === "link");
  return !link || String(link.attrs.href ?? "") === text;
}

/** Put the caret at the start of a block so block commands act on it. */
function focusBlock(editor: Editor, block: BlockRef): boolean {
  try {
    const selection = TextSelection.near(editor.state.doc.resolve(block.from + 1));
    editor.view.dispatch(editor.state.tr.setSelection(selection));
    return true;
  } catch {
    return false;
  }
}

function blockAtSelection(editor: Editor): BlockRef | null {
  return blockAt(editor.state.doc, editor.state.selection.from);
}

/** Insert an empty sibling below the block and open the `/` menu in it. */
export function insertBlockBelow(editor: Editor, block: BlockRef): boolean {
  const paragraph = editor.state.schema.nodes.paragraph;
  if (!paragraph) return false;

  const isTask = block.node.type.name === "taskItem";
  const isItem = isTask || block.node.type.name === "listItem";
  const node = isItem
    ? block.node.type.create(isTask ? { checked: false } : null, [paragraph.create()])
    : paragraph.create();

  const tr = editor.state.tr.insert(block.to, node);
  const near = TextSelection.near(tr.doc.resolve(block.to + 1));
  tr.setSelection(near);
  tr.insertText("/", near.from);
  tr.setSelection(TextSelection.create(tr.doc, near.from + 1));
  editor.view.dispatch(tr);
  editor.view.focus();
  return true;
}

const LIST_KINDS = { bullet: ["bulletList", "listItem"], ordered: ["orderedList", "listItem"], todo: ["taskList", "taskItem"] } as const;

/**
 * #h5s68fvz: "Turn into" on one list item changes that item only, with its sub-items.
 *
 * To another list type, the item moves into a list of that type, splitting its list
 * around it, and joins a neighbouring list of the same type. To text, the item is
 * replaced by what it holds: its text, then its sub-items as a list. The generic path
 * (clear the block, then toggle) couldn't lift an item that has sub-items, so it did
 * nothing, or turned the whole list.
 */
export function turnListItemInto(state: EditorState, block: BlockRef, kind: TurnIntoKind): Transaction | null {
  const name = block.node.type.name;
  if (name !== "listItem" && name !== "taskItem") return null;
  if (kind !== "text" && !(kind in LIST_KINDS)) return null;
  const $item = state.doc.resolve(block.from);
  const list = $item.parent;
  const index = $item.index();
  const listFrom = $item.before();
  const before = list.content.cut(0, $item.posAtIndex(index) - $item.start());
  const after = list.content.cut($item.posAtIndex(index + 1) - $item.start());
  const keep = (content: Fragment) => (content.size > 0 ? [list.type.create(list.attrs, content)] : []);
  let middle: PMNode[];
  if (kind === "text") {
    middle = [];
    block.node.content.forEach((child) => middle.push(child));
  } else {
    const [listName, itemName] = LIST_KINDS[kind as keyof typeof LIST_KINDS];
    const listType = state.schema.nodes[listName];
    const itemType = state.schema.nodes[itemName];
    if (!listType || !itemType) return null;
    if (list.type === listType) return null;
    const item = itemType.createChecked(itemName === "taskItem" ? { checked: false } : null, block.node.content);
    middle = [listType.create(null, item)];
  }
  const nodes = [...keep(before), ...middle, ...keep(after)];
  // Lists of one type side by side are one list.
  const joined: PMNode[] = [];
  for (const node of nodes) {
    const last = joined[joined.length - 1];
    if (last && last.type === node.type && LIST_TYPES.has(node.type.name)) {
      joined[joined.length - 1] = last.type.create(last.attrs, last.content.append(node.content));
    } else joined.push(node);
  }
  const $list = state.doc.resolve(listFrom);
  const parent = $list.parent;
  const at = $list.index();
  // A neighbour of the parent list with the new type joins it too.
  let from = listFrom;
  let to = listFrom + list.nodeSize;
  const previous = at > 0 ? parent.child(at - 1) : null;
  const next = at + 1 < parent.childCount ? parent.child(at + 1) : null;
  if (previous && joined[0]!.type === previous.type && LIST_TYPES.has(previous.type.name)) {
    joined[0] = previous.type.create(previous.attrs, previous.content.append(joined[0]!.content));
    from -= previous.nodeSize;
  }
  const lastIndex = joined.length - 1;
  if (next && joined[lastIndex]!.type === next.type && LIST_TYPES.has(next.type.name)) {
    joined[lastIndex] = joined[lastIndex]!.type.create(joined[lastIndex]!.attrs, joined[lastIndex]!.content.append(next.content));
    to += next.nodeSize;
  }
  const tr = state.tr.replaceWith(from, to, Fragment.fromArray(joined));
  // The caret stays in the item's text: its paragraph node is the same one in the new document.
  const text = block.node.firstChild;
  let caret = from;
  tr.doc.nodesBetween(from, Math.min(tr.doc.content.size, from + Fragment.fromArray(joined).size), (node, pos) => {
    if (node === text) caret = pos + 1;
    return caret === from;
  });
  tr.setSelection(TextSelection.near(tr.doc.resolve(caret)));
  return tr;
}

const LIST_TYPES = new Set(["bulletList", "orderedList", "taskList"]);

/** Notion’s “Turn into”: normalise out of lists/quotes, then apply the type. */
export function turnInto(editor: Editor, block: BlockRef, kind: TurnIntoKind): boolean {
  // spec/columns: the selected top-level blocks (or this one and an empty column) side by side.
  if (kind === "columns") {
    const tr = turnIntoColumns(editor.state, block);
    if (!tr) return false;
    editor.view.dispatch(tr);
    editor.view.focus();
    return true;
  }
  // format v1.5: image blocks ↔ gallery/carousel (plan/image-blocks).
  if (kind === "gallery" || kind === "carousel" || kind === "images") {
    const tr = turnIntoImageBlock(editor.state, block, kind);
    if (!tr) return false;
    editor.view.dispatch(tr);
    editor.view.focus();
    return true;
  }

  // format v1.7: a paragraph holding only a bare https link becomes an embed.
  if (kind === "webPage") {
    if (!canTurnIntoWebPage(block.node)) return false;
    const address = webEmbedUrl(block.node.textContent.trim());
    if (!(address instanceof URL)) return false;
    editor
      .chain()
      .focus()
      .deleteRange({ from: block.from, to: block.to })
      .insertContentAt(block.from, { type: "webEmbed", attrs: { src: address.href, height: 400, source: null } })
      .run();
    return true;
  }

  const listTr = turnListItemInto(editor.state, block, kind);
  if (listTr) {
    editor.view.dispatch(listTr);
    editor.view.focus();
    return true;
  }

  if (!focusBlock(editor, block)) return false;

  const chain = editor.chain().focus().clearNodes();
  switch (kind) {
    case "text":
      chain.setParagraph().run();
      break;
    case "h1":
      chain.setHeading({ level: 1 }).run();
      break;
    case "h2":
      chain.setHeading({ level: 2 }).run();
      break;
    case "h3":
      chain.setHeading({ level: 3 }).run();
      break;
    case "bullet":
      chain.setParagraph().toggleBulletList().run();
      break;
    case "ordered":
      chain.setParagraph().toggleOrderedList().run();
      break;
    case "todo":
      chain.setParagraph().toggleTaskList().run();
      break;
    case "quote":
      chain.setBlockquote().run();
      break;
    case "callout":
      chain.setParagraph().setCallout({ type: "note" }).run();
      break;
    case "toggle":
      chain.setParagraph().setCallout({ type: "note", fold: "-", textInto: "title" }).run();
      break;
    case "code":
      chain.setCodeBlock().run();
      break;
  }
  return true;
}

export function moveBlockFromSelection(editor: Editor, direction: BlockDirection): boolean {
  const block = blockAtSelection(editor);
  if (!block) return false;
  const tr = moveBlock(editor.state, block, direction);
  if (tr) editor.view.dispatch(tr);
  return true;
}

export function duplicateBlockFromSelection(editor: Editor): boolean {
  const block = blockAtSelection(editor);
  if (!block) return false;
  const tr = duplicateBlock(editor.state, block);
  if (tr) editor.view.dispatch(tr);
  return true;
}

/** Cmd/Ctrl+Shift+↑/↓ moves a block; Cmd/Ctrl+D duplicates it. */
export const BlockEditing = Extension.create({
  name: "blockEditing",

  addKeyboardShortcuts() {
    return {
      "Mod-Shift-ArrowUp": () => moveBlockFromSelection(this.editor, "up"),
      "Mod-Shift-ArrowDown": () => moveBlockFromSelection(this.editor, "down"),
      "Mod-d": () => duplicateBlockFromSelection(this.editor),
    };
  },
});
