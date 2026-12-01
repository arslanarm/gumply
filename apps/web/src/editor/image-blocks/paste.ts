/**
 * Keeping non-image content out of a gallery/carousel block (format v1.5,
 * D50, plan/image-blocks).
 *
 * The block's schema holds image blocks only. ProseMirror's fitter would
 * otherwise close the block around a pasted or dropped paragraph and split it
 * into two galleries — a structural change the user didn't ask for. Here
 * non-image content lands right after the block instead; image content still
 * goes in.
 */
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

export const IMAGE_BLOCK_NAMES = new Set(["gallery", "carousel"]);

/** The image block whose range holds `pos` (as a child, or as a node selection). */
function blockAt(state: EditorState, pos: number): { pos: number; node: PMNode } | null {
  const $pos = state.doc.resolve(pos);
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const node = $pos.node(depth);
    if (IMAGE_BLOCK_NAMES.has(node.type.name)) return { pos: $pos.before(depth), node };
  }
  const after = $pos.nodeAfter;
  if (after && IMAGE_BLOCK_NAMES.has(after.type.name)) return { pos: $pos.pos, node: after };
  return null;
}

/** Every node is an image, or a paragraph holding only images (what an image paste looks like). */
function onlyImages(fragment: Fragment): boolean {
  if (fragment.size === 0) return false;
  let images = 0;
  let other = false;
  fragment.forEach((node) => {
    if (node.type.name === "image") {
      images += 1;
      return;
    }
    if (node.type.name === "paragraph") {
      node.forEach((child) => {
        if (child.type.name === "image") images += 1;
        else if (!child.isText || (child.text ?? "").trim().length > 0) other = true;
      });
      return;
    }
    other = true;
  });
  return !other && images > 0;
}

function placeAfter(view: EditorView, block: { pos: number; node: PMNode }, content: Fragment): boolean {
  const at = block.pos + block.node.nodeSize;
  view.dispatch(view.state.tr.insert(at, content).scrollIntoView());
  return true;
}

/** The plugin for one block type; `name` keeps the two plugin keys apart. */
export function imageBlockPastePlugin(name: string): Plugin {
  return new Plugin({
    key: new PluginKey(`gumplyImageBlockPaste-${name}`),
    props: {
      handlePaste(view, _event, slice) {
        const block = blockAt(view.state, view.state.selection.from);
        if (!block || block.node.type.name !== name) return false;
        if (onlyImages(slice.content)) return false;
        return placeAfter(view, block, slice.content);
      },
      handleDrop(view, event, slice) {
        const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
        const block = blockAt(view.state, coords?.pos ?? view.state.selection.from);
        if (!block || block.node.type.name !== name) return false;
        if (onlyImages(slice.content)) return false;
        event.preventDefault();
        // An in-editor move is one transaction: delete the source, then place
        // the slice after the block at its mapped position. Returning true
        // skips ProseMirror's own drop, which would otherwise delete twice or
        // duplicate the content.
        const tr = view.state.tr;
        let at = block.pos + block.node.nodeSize;
        if (view.dragging?.move) {
          tr.deleteSelection();
          at = tr.mapping.map(at);
        }
        view.dispatch(tr.insert(at, slice.content).scrollIntoView());
        return true;
      },
    },
  });
}
