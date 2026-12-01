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
import { NodeSelection, Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { ImageCarouselView } from "../../components/ImageCarouselView.js";
import { ImageGalleryView } from "../../components/ImageGalleryView.js";
import { imageBlockPastePlugin } from "./paste.js";
import { withoutBlockSourceMarkers } from "../raw-markdown/block-source.js";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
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
 * The gallery's images live in a hidden content source (the tiles are the
 * display). ProseMirror's default keys can still reach that source: an arrow
 * from the paragraph above selects an invisible image, and Delete then removes
 * or lifts it out. This plugin keeps the caret out of a gallery: arrows from
 * an edge select the whole block, and Delete/Backspace at an edge never edits
 * an image.
 */
function galleryAtCaret(state: EditorState): { after: number | null; before: number | null; inside: number | null } {
  const selection = state.selection;
  if (selection instanceof NodeSelection && selection.node.type.name === "image") {
    const $pos = state.doc.resolve(selection.from);
    if ($pos.parent.type.name === "gallery") {
      return { after: null, before: null, inside: $pos.before($pos.depth) };
    }
  }
  const result = { after: null as number | null, before: null as number | null, inside: null as number | null };
  if (!selection.empty) return result;
  const $from = selection.$from;
  if (!$from.parent.isTextblock) return result;
  if ($from.parentOffset === $from.parent.content.size) {
    const after = $from.after($from.depth);
    const node = state.doc.nodeAt(after);
    if (node?.type.name === "gallery") result.after = after;
  }
  if ($from.parentOffset === 0) {
    const before = $from.before($from.depth);
    const nodeBefore = state.doc.resolve(before).nodeBefore;
    if (nodeBefore?.type.name === "gallery") result.before = before - nodeBefore.nodeSize;
  }
  return result;
}

function galleryKeyboardPlugin(): Plugin {
  const select = (view: EditorView, pos: number) => {
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
    return true;
  };
  return new Plugin({
    key: new PluginKey("gumplyGalleryKeyboard"),
    props: {
      handleKeyDown(view, event) {
        const { key } = event;
        if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Delete", "Backspace"].includes(key)) return false;
        const edges = galleryAtCaret(view.state);
        if (edges.inside !== null) {
          if (key === "Delete" || key === "Backspace") return select(view, edges.inside);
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
      return [imageBlockPastePlugin(name), ...(name === "gallery" ? [galleryKeyboardPlugin()] : [])];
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
