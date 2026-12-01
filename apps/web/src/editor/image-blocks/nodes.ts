/**
 * Editable image gallery and carousel blocks (format v1.5, D50,
 * plan/image-blocks).
 *
 * One top-level block holding image blocks only (`content: "image+"`): a text
 * paragraph inside it would re-parse as a plain callout, a silent type change
 * on reload, so the schema refuses it. An untouched block keeps the callout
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
 * an image. Two guards keep every key path safe:
 *
 * - an `appendTransaction` moves any selection that lands inside an image
 *   block to the nearest text, so a hidden image can never stay selected;
 * - `handleKeyDown` catches an image block next to a paragraph or list: at the
 *   edge the arrow selects the block, and Delete/Backspace select it instead
 *   of editing it; from mid-line a vertical arrow skips the block. Delete and
 *   Backspace on an already selected block also do nothing (the gutter menu
 *   removes it).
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
    // An arrow's vertical motion can land on an image (hidden in a gallery): move
    // to the nearest text instead, so typing and Delete never touch an image.
    const near = TextSelection.near(state.doc.resolve($from.before(depth)), 1);
    if (near instanceof TextSelection) return state.tr.setSelection(near);
    return state.tr.setSelection(NodeSelection.create(state.doc, $from.before(depth)));
  }
  return null;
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
        if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Delete", "Backspace"].includes(key)) return false;
        // Shift+arrows extend a text selection; never swallow that.
        if (event.shiftKey && key.startsWith("Arrow")) return false;
        const selection = view.state.selection;
        // A selected block is only removed from the gutter menu: Delete/Backspace
        // must never take an image out of it.
        if (selection instanceof NodeSelection && IMAGE_BLOCKS.has(selection.node.type.name)) {
          if (key === "Delete" || key === "Backspace") return true;
          return false;
        }
        // Vertical motion next to an image block: at the edge it selects the block;
        // from mid-line it skips the block into the nearest text, so typing there
        // can never replace or split it.
        if (key === "ArrowDown" || key === "ArrowUp") {
          const direction = key === "ArrowDown" ? 1 : -1;
          const adjacent = adjacentImageBlock(view.state, direction);
          if (adjacent !== null) {
            const $from = view.state.selection.$from;
            if (direction > 0 ? atEndOfTopBlock($from) : atStartOfTopBlock($from)) return select(view, adjacent);
            const block = view.state.doc.nodeAt(adjacent);
            if (block) {
              const beyond = direction > 0 ? adjacent + block.nodeSize : adjacent;
              const near = TextSelection.near(view.state.doc.resolve(beyond), direction);
              if (near instanceof TextSelection) {
                view.dispatch(view.state.tr.setSelection(near));
                return true;
              }
            }
            return select(view, adjacent);
          }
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
