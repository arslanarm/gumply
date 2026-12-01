/**
 * Editable image gallery and carousel blocks (format v1.5, D50,
 * plan/image-blocks).
 *
 * One block holding image blocks only (`content: "image+"`), at the top level
 * or inside a column: a text paragraph inside it would re-parse as a plain
 * callout, a silent type change on reload, so the schema refuses it. An untouched block keeps the callout
 * source it was read from and writes it back byte for byte (D37); an edited
 * block writes the canonical `> [!gallery]` / `> [!carousel]` form.
 */
import { createDocument, Node, type Editor } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";
import { NodeSelection, Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import type { Node as PMNode, ResolvedPos, Schema } from "@tiptap/pm/model";
import { ImageCarouselView } from "../../components/ImageCarouselView.js";
import { ImageGalleryView } from "../../components/ImageGalleryView.js";
import { imageBlockPastePlugin } from "./paste.js";
import { withoutBlockSourceMarkers } from "../raw-markdown/block-source.js";
import {
  GALLERY_ATTR,
  GALLERY_LABEL_ATTR,
  GALLERY_SOURCE_ATTR,
  serializeImageBlock,
  type ImageBlockKind,
} from "./markdown.js";
import type { CalloutSerializerState } from "../callout/markdown.js";


/** Parsed sources, per schema (a page switch builds a new schema), as callout does. */
const parsedSources = new WeakMap<Schema, Map<string, PMNode | null>>();

/** The block's original source while it is unchanged since it was read. */
export function keptImageBlockSource(editor: Editor | undefined, node: PMNode, kind: ImageBlockKind): string | null {
  const source = node.attrs.source as string | null;
  if (!source || !editor) return null;
  let cache = parsedSources.get(node.type.schema);
  if (!cache) {
    cache = new Map();
    parsedSources.set(node.type.schema, cache);
  }
  let parsed = cache.get(source);
  if (parsed === undefined) {
    parsed = null;
    try {
      const storage = editor.storage as unknown as { markdown?: { parser?: { parse(content: string): string } } };
      const html = storage.markdown?.parser?.parse(source);
      if (html !== undefined) {
        const doc = createDocument(html, editor.schema, editor.options.parseOptions);
        if (doc.childCount === 1 && doc.firstChild?.type.name === kind) parsed = doc.firstChild;
      }
    } catch {
      parsed = null;
    }
    if (cache.size > 500) cache.clear();
    cache.set(source, parsed);
  }
  return parsed && withoutBlockSourceMarkers(parsed).eq(withoutBlockSourceMarkers(node)) ? source : null;
}

/**
 * Gallery and carousel images sit in the block's content, and ProseMirror's
 * default keys can reach an image (or, in a gallery, the hidden source behind
 * the tiles) invisibly: an arrow from a neighbouring line rests a NodeSelection
 * on it, and the next Delete, Backspace or character then removes or replaces
 * an image. The guards keep every key path safe:
 *
 * - an `appendTransaction` maps any selection resting inside an image block's
 *   content to a NodeSelection of the whole block, so a hidden image (or an
 *   image child) can never stay selected;
 * - `handleKeyDown` catches an image block next to a paragraph or list: a
 *   vertical arrow selects the block (from its visual last/first line), and
 *   Delete/Backspace select it instead of editing it. A selected block is
 *   removed whole by Delete/Backspace; typing never replaces it — the text
 *   goes into the textblock after it.
 */
const IMAGE_BLOCKS = new Set(["gallery", "carousel"]);

function atEndOfTopBlock($pos: ResolvedPos): boolean {
  if (!$pos.parent.isTextblock || $pos.parentOffset !== $pos.parent.content.size) return false;
  for (let depth = $pos.depth - 1; depth >= 1; depth -= 1) {
    if ($pos.index(depth) !== $pos.node(depth).childCount - 1) return false;
  }
  return true;
}

function atStartOfTopBlock($pos: ResolvedPos): boolean {
  if (!$pos.parent.isTextblock || $pos.parentOffset !== 0) return false;
  for (let depth = $pos.depth - 1; depth >= 1; depth -= 1) {
    if ($pos.index(depth) !== 0) return false;
  }
  return true;
}

/** Whether the caret's textblock is the last one inside its top-level block. */
function isLastTextblock($pos: ResolvedPos): boolean {
  if (!$pos.parent.isTextblock) return false;
  for (let depth = $pos.depth - 1; depth >= 1; depth -= 1) {
    if ($pos.index(depth) !== $pos.node(depth).childCount - 1) return false;
  }
  return true;
}

/** Whether the caret's textblock is the first one inside its top-level block. */
function isFirstTextblock($pos: ResolvedPos): boolean {
  if (!$pos.parent.isTextblock) return false;
  for (let depth = $pos.depth - 1; depth >= 1; depth -= 1) {
    if ($pos.index(depth) !== 0) return false;
  }
  return true;
}

/** The image block immediately after (1) or before (-1) the caret's top-level block. */
function adjacentImageBlock(state: EditorState, direction: 1 | -1): number | null {
  const $from = state.selection.$from;
  if (!state.selection.empty || $from.depth < 1) return null;
  if (direction > 0) {
    const after = $from.after(1);
    const node = state.doc.nodeAt(after);
    return node && IMAGE_BLOCKS.has(node.type.name) ? after : null;
  }
  const before = $from.before(1);
  const nodeBefore = state.doc.resolve(before).nodeBefore;
  return nodeBefore && IMAGE_BLOCKS.has(nodeBefore.type.name) ? before - nodeBefore.nodeSize : null;
}

function imageBlockAtCaret(state: EditorState): { after: number | null; before: number | null; inside: number | null } {
  const selection = state.selection;
  const $from = selection.$from;
  for (let depth = $from.depth; depth >= 0; depth -= 1) {
    if (!IMAGE_BLOCKS.has($from.node(depth).type.name)) continue;
    // The whole block is a valid selection; the selected-block branch handles keys.
    if (selection instanceof NodeSelection && selection.node === $from.node(depth)) {
      return { after: null, before: null, inside: null };
    }
    return { after: null, before: null, inside: $from.before(depth) };
  }
  const result = { after: null as number | null, before: null as number | null, inside: null as number | null };
  if (!selection.empty) return result;
  if (atEndOfTopBlock($from)) {
    const after = $from.after(1);
    const node = state.doc.nodeAt(after);
    if (node && IMAGE_BLOCKS.has(node.type.name)) result.after = after;
  }
  if (atStartOfTopBlock($from)) {
    const before = $from.before(1);
    const nodeBefore = state.doc.resolve(before).nodeBefore;
    if (nodeBefore && IMAGE_BLOCKS.has(nodeBefore.type.name)) result.before = before - nodeBefore.nodeSize;
  }
  return result;
}

/** Keep a selection from ever resting on an image inside a block (or its hidden source). */
function guardImageBlockSelection(state: EditorState): Transaction | null {
  const selection = state.selection;
  const $from = selection.$from;
  for (let depth = $from.depth; depth >= 0; depth -= 1) {
    const node = $from.node(depth);
    if (!IMAGE_BLOCKS.has(node.type.name)) continue;
    // The whole block is a valid selection: the block is visibly selected.
    if (selection instanceof NodeSelection && selection.node === node) return null;
    return state.tr.setSelection(NodeSelection.create(state.doc, $from.before(depth)));
  }
  return null;
}

function isSelectedImageBlock(selection: EditorState["selection"]): selection is NodeSelection {
  return selection instanceof NodeSelection && IMAGE_BLOCKS.has(selection.node.type.name);
}

/**
 * Typing on a selected gallery/carousel never replaces it: the text goes into
 * the textblock right after the block, creating an empty paragraph if the next
 * node is not one.
 */
function insertTextAfterSelectedBlock(view: EditorView, text: string): boolean {
  const selection = view.state.selection;
  if (!isSelectedImageBlock(selection) || !text) return isSelectedImageBlock(selection);
  const { schema } = view.state;
  const after = selection.from + selection.node.nodeSize;
  const nodeAfter = view.state.doc.resolve(after).nodeAfter;
  const tr = view.state.tr;
  if (nodeAfter?.isTextblock) {
    tr.insertText(text, after + 1);
    tr.setSelection(TextSelection.create(tr.doc, after + 1 + text.length));
  } else {
    const paragraph = schema.nodes.paragraph;
    if (!paragraph) return false;
    tr.insert(after, paragraph.create(null, schema.text(text)));
    tr.setSelection(TextSelection.create(tr.doc, after + 1 + text.length));
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

/**
 * What `compositionstart` changed, so a cancelled composition can be undone
 * (the browser keeps the in-progress text in the document after a cancel).
 */
export interface CompositionRecord {
  blockPos: number;
  caretStart: number;
  createdParagraph: number | null;
}
const compositionRecords = new WeakMap<EditorView, CompositionRecord>();

/**
 * The range a cancelled composition should delete, or null when the document
 * must be left alone. A stale record (a missed `compositionend`) must never
 * point at different content: the block and the textblock right after it must
 * still be there, the caret must be inside that textblock, and a paragraph we
 * created may hold only composition text.
 */
export function compositionCancelRange(
  doc: PMNode,
  head: number,
  record: CompositionRecord,
): { from: number; to: number; blockPos: number } | null {
  const block = doc.nodeAt(record.blockPos);
  if (!block || !IMAGE_BLOCKS.has(block.type.name)) return null;
  const after = record.blockPos + block.nodeSize;
  const textblock = doc.resolve(after).nodeAfter;
  if (!textblock || !textblock.isTextblock) return null;
  const contentStart = after + 1;
  const contentEnd = contentStart + textblock.content.size;
  if (head < contentStart || head > contentEnd) return null;
  if (record.createdParagraph !== null) {
    if (record.createdParagraph !== after || textblock.type.name !== "paragraph") return null;
    if (textblock.textContent.length !== head - contentStart) return null;
    return { from: after, to: after + textblock.nodeSize, blockPos: record.blockPos };
  }
  if (record.caretStart !== contentStart || head <= record.caretStart) return null;
  return { from: record.caretStart, to: head, blockPos: record.blockPos };
}

/**
 * IME composition starts at the DOM selection before `compositionstart` can
 * stop it. Move the caret into the textblock after the block first (creating an
 * empty paragraph if needed), then let the composition run there.
 */
function moveSelectionAfterSelectedBlock(view: EditorView): boolean {
  const selection = view.state.selection;
  if (!isSelectedImageBlock(selection)) return false;
  const { schema } = view.state;
  const after = selection.from + selection.node.nodeSize;
  const nodeAfter = view.state.doc.resolve(after).nodeAfter;
  const tr = view.state.tr;
  let caretStart: number;
  let createdParagraph: number | null = null;
  if (nodeAfter?.isTextblock) {
    caretStart = after + 1;
    tr.setSelection(TextSelection.create(tr.doc, caretStart));
  } else {
    const paragraph = schema.nodes.paragraph;
    if (!paragraph) return false;
    tr.insert(after, paragraph.create());
    createdParagraph = after;
    caretStart = after + 1;
    tr.setSelection(TextSelection.create(tr.doc, caretStart));
  }
  compositionRecords.set(view, { blockPos: selection.from, caretStart, createdParagraph });
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** A cancelled composition must not leave its partial text (or a new paragraph) behind. */
function finishComposition(view: EditorView, data: string): void {
  const record = compositionRecords.get(view);
  if (!record) return;
  compositionRecords.delete(view);
  if (data) return;
  const range = compositionCancelRange(view.state.doc, view.state.selection.from, record);
  if (!range) return;
  const tr = view.state.tr.delete(range.from, range.to);
  const remaining = tr.doc.nodeAt(range.blockPos);
  if (remaining && IMAGE_BLOCKS.has(remaining.type.name)) tr.setSelection(NodeSelection.create(tr.doc, range.blockPos));
  view.dispatch(tr.scrollIntoView());
}

function imageBlockKeyboardPlugin(): Plugin {
  const select = (view: EditorView, pos: number) => {
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
    return true;
  };
  return new Plugin({
    key: new PluginKey("gumplyImageBlockKeyboard"),
    appendTransaction(_transactions, _oldState, newState) {
      return guardImageBlockSelection(newState);
    },
    props: {
      handleKeyDown(view, event) {
        const { key } = event;
        const selection = view.state.selection;
        // A selected block: Delete/Backspace remove the whole block in one undo
        // step (the default); typing never replaces it — the text goes after it.
        if (isSelectedImageBlock(selection)) {
          if (key === "Delete" || key === "Backspace") return false;
          if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
            return insertTextAfterSelectedBlock(view, key);
          }
          return false;
        }
        if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Delete", "Backspace"].includes(key)) return false;
        // Shift+arrows extend a text selection; never swallow that.
        if (event.shiftKey && key.startsWith("Arrow")) return false;
        // Vertical motion next to an image block selects the block, but only from the
        // visual last/first line of the last/first textblock touching it; anywhere
        // else ProseMirror moves normally (inside a list or a wrapped paragraph).
        if (key === "ArrowDown" || key === "ArrowUp") {
          const $from = view.state.selection.$from;
          const direction = key === "ArrowDown" ? 1 : -1;
          const onEdgeLine = direction > 0
            ? isLastTextblock($from) && view.endOfTextblock("down")
            : isFirstTextblock($from) && view.endOfTextblock("up");
          const adjacent = onEdgeLine ? adjacentImageBlock(view.state, direction) : null;
          if (adjacent !== null) return select(view, adjacent);
        }
        const edges = imageBlockAtCaret(view.state);
        if (edges.inside !== null) {
          if (key === "Delete" || key === "Backspace" || key.startsWith("Arrow")) return select(view, edges.inside);
          return false;
        }
        if ((key === "ArrowRight" || key === "ArrowDown") && edges.after !== null) return select(view, edges.after);
        if ((key === "ArrowLeft" || key === "ArrowUp") && edges.before !== null) return select(view, edges.before);
        if (key === "Delete" && edges.after !== null) return select(view, edges.after);
        if (key === "Backspace" && edges.before !== null) return select(view, edges.before);
        return false;
      },
      handleTextInput(view, _from, _to, text) {
        return insertTextAfterSelectedBlock(view, text);
      },
      handlePaste(view, _event, slice) {
        const selection = view.state.selection;
        if (!isSelectedImageBlock(selection)) return false;
        // Paste never replaces the block either: the content lands after it.
        const after = selection.from + selection.node.nodeSize;
        view.dispatch(view.state.tr.insert(after, slice.content).scrollIntoView());
        return true;
      },
      handleDOMEvents: {
        // IME composition on a selected block must not replace it: move the caret
        // after the block, then let the composition run at the new selection. A
        // cancelled composition is undone in `compositionend`.
        compositionstart(view) {
          // A missed `compositionend` must not leave a record for a later cancel.
          compositionRecords.delete(view);
          moveSelectionAfterSelectedBlock(view);
          return false;
        },
        compositionend(view, event) {
          finishComposition(view, event.data);
          return false;
        },
      },
    },
  });
}

function imageBlockNode(name: ImageBlockKind, view?: typeof ImageCarouselView | typeof ImageGalleryView) {
  return Node.create({
    name,
    group: "block",
    // Image blocks only: a paragraph here would read back as a normal callout.
    // `*`: a slash-inserted empty block offers Add images; it re-reads as a block.
    content: "image*",
    defining: true,

    addAttributes() {
      return {
        label: {
          default: "",
          parseHTML: (element: HTMLElement) => element.getAttribute(GALLERY_LABEL_ATTR) ?? "",
          renderHTML: (attributes: Record<string, unknown>) =>
            attributes.label ? { [GALLERY_LABEL_ATTR]: attributes.label } : {},
        },
        /** Exact Markdown it was read from (written back while unchanged). */
        source: {
          default: null,
          parseHTML: (element: HTMLElement) => element.getAttribute(GALLERY_SOURCE_ATTR),
          // Not copied to the clipboard: a pasted block is written fresh.
          renderHTML: () => ({}),
        },
      };
    },

    parseHTML() {
      return [{ tag: `div[${GALLERY_ATTR}="${name}"]` }];
    },

    renderHTML({ HTMLAttributes }) {
      return ["div", { ...HTMLAttributes, [GALLERY_ATTR]: name, class: `md-${name}` }, 0];
    },

    ...(view ? { addNodeView: () => ReactNodeViewRenderer(view) } : {}),

    addProseMirrorPlugins() {
      // One plugin guards both block types; both extensions are always loaded together.
      return [imageBlockPastePlugin(name), ...(name === "gallery" ? [imageBlockKeyboardPlugin()] : [])];
    },


    addStorage() {
      return {
        markdown: {
          serialize(this: { editor?: Editor }, state: CalloutSerializerState, node: PMNode) {
            serializeImageBlock(state, node, (candidate) => keptImageBlockSource(this.editor, candidate, name));
          },
        },
      };
    },
  });
}

export const Gallery = imageBlockNode("gallery", ImageGalleryView);
export const Carousel = imageBlockNode("carousel", ImageCarouselView);
export const ImageBlocks = [Gallery, Carousel];
