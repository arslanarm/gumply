/**
 * Turn into for image blocks (format v1.5, D50, plan/image-blocks): a run of
 * image blocks becomes a gallery/carousel, a gallery becomes a carousel and
 * back, and a gallery/carousel unwraps to its image blocks. The image lines
 * themselves are the same nodes, so their text stays as written.
 */
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection, Selection, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { VaultImage } from "@gumply/core";
import type { BlockRef } from "../../lib/blocks.js";
import { hrefForAttachment } from "../../lib/attachment-links.js";
import { fileNameWithoutExtension } from "../../lib/files.js";

export type ImageTurnKind = "gallery" | "carousel" | "images";

function imageRun(state: EditorState, block: BlockRef): { from: number; to: number; images: PMNode[] } | null {
  const { from, to } = state.selection;
  const covered: Array<{ node: PMNode; pos: number }> = [];
  // The block's own parent, not the document: a block can sit inside a column.
  const $block = state.doc.resolve(block.from);
  const parent = $block.parent;
  const start = $block.start($block.depth);
  parent.forEach((node, offset) => {
    const pos = start + offset;
    if (pos + node.nodeSize > from && pos < to) covered.push({ node, pos });
  });
  // A selection can cover several blocks; only a run of image blocks becomes
  // an image block. A single image block always works.
  const run = covered.length > 0 ? covered : [{ node: block.node, pos: block.from }];
  if (run.some((item) => item.node.type.name !== "image")) {
    return block.node.type.name === "image" ? { from: block.from, to: block.to, images: [block.node] } : null;
  }
  const first = run[0]!;
  const last = run[run.length - 1]!;
  return { from: first.pos, to: last.pos + last.node.nodeSize, images: run.map((item) => item.node) };
}

/** The document change for a Turn into, or null when it doesn't apply. */
export function turnIntoImageBlock(state: EditorState, input: BlockRef, kind: ImageTurnKind): Transaction | null {
  // A block menu opened over an image inside a gallery acts on the gallery.
  let block = input;
  if (block.node.type.name === "image") {
    const $pos = state.doc.resolve(block.from);
    const parent = $pos.parent;
    if (parent.type.name === "gallery" || parent.type.name === "carousel") {
      block = { from: $pos.before($pos.depth), to: $pos.before($pos.depth) + parent.nodeSize, node: parent, depth: $pos.depth };
    }
  }
  const type = block.node.type.name;
  if (type === "gallery" || type === "carousel") {
    if (kind === "images") {
      const images: PMNode[] = [];
      block.node.forEach((child) => {
        if (child.type.name === "image") images.push(child);
      });
      const paragraph = state.schema.nodes.paragraph;
      if (!paragraph) return null;
      const tr = state.tr.replaceWith(block.from, block.to, images.length > 0 ? images : [paragraph.create()]);
      const first = tr.doc.nodeAt(block.from);
      tr.setSelection(first && first.type.name === "image" ? NodeSelection.create(tr.doc, block.from) : Selection.near(tr.doc.resolve(block.from)));
      return tr;
    }
    if (kind === type) return null;
    // Same images, same label; the source is dropped so the canonical form is written.
    const tr = state.tr.setNodeMarkup(block.from, state.schema.nodes[kind] ?? block.node.type, {
      ...block.node.attrs,
      source: null,
    });
    tr.setSelection(NodeSelection.create(tr.doc, block.from));
    return tr;
  }

  const run = imageRun(state, block);
  const target = state.schema.nodes[kind];
  if (!run || !target) return null;
  const tr = state.tr.replaceWith(run.from, run.to, target.create({ label: "", source: null }, run.images));
  tr.setSelection(NodeSelection.create(tr.doc, run.from));
  return tr;
}

/** Whether Turn into → gallery/carousel/images can act on this block (it holds at least one image). */
export function canTurnIntoImageBlock(state: EditorState, block: BlockRef, kind: ImageTurnKind): boolean {
  if (block.node.type.name === "gallery" || block.node.type.name === "carousel") return true;
  if (kind === "images" && block.node.type.name === "image") return true;
  return imageRun(state, block) !== null;
}

/** The block reference at a node-view's position (its own block, wherever it is nested). */
export function imageBlockRef(state: EditorState, pos: number): BlockRef | null {
  const node = state.doc.nodeAt(pos);
  if (!node || (node.type.name !== "gallery" && node.type.name !== "carousel")) return null;
  // Inside a column the block is not at depth 1.
  return { from: pos, to: pos + node.nodeSize, node, depth: state.doc.resolve(pos).depth + 1 };
}

/** Insert an empty gallery/carousel at `at` (the slash entry), with a paragraph after it. */
export function insertEmptyImageBlock(state: EditorState, kind: "gallery" | "carousel", at: number): Transaction | null {
  const type = state.schema.nodes[kind];
  const paragraph = state.schema.nodes.paragraph;
  if (!type || !paragraph) return null;
  const block = type.create({ label: "", source: null });
  const after = paragraph.create();
  const $at = state.doc.resolve(Math.min(at, state.doc.content.size));
  if ($at.depth === 0) {
    const tr = state.tr.insert(at, [block, after]);
    tr.setSelection(NodeSelection.create(tr.doc, at));
    return tr;
  }

  // A block reads back as an image block only directly in the document or a
  // column. Find the outermost ancestor that sits there (a list, a quote, a
  // callout…); a block inserted elsewhere would read back as a plain callout.
  let direct = $at.depth;
  while (direct > 1) {
    const parent = $at.node(direct - 1);
    if (parent.type.name === "doc" || parent.type.name === "column") break;
    direct -= 1;
  }
  const parent = $at.node(direct - 1);
  if (parent.type.name !== "doc" && parent.type.name !== "column") return null;

  const insertAfter = (pos: number) => {
    const tr = state.tr.insert(pos, [block, after]);
    tr.setSelection(NodeSelection.create(tr.doc, pos));
    return tr;
  };
  if (direct !== $at.depth) {
    // The caret is nested: place the block after the whole list/quote/callout,
    // leaving that ancestor untouched.
    return insertAfter($at.after(direct));
  }

  const node = $at.parent;
  if (!node.isTextblock) return insertAfter($at.after($at.depth));
  const offset = $at.parentOffset;
  // Replace the textblock only when it is empty; otherwise split it at the caret
  // and put the block between the halves, so no user text is deleted.
  const replacement =
    node.content.size === 0
      ? [block, after]
      : [
          ...(offset > 0 ? [node.copy(node.content.cut(0, offset))] : []),
          block,
          ...(offset < node.content.size ? [node.copy(node.content.cut(offset))] : [after]),
        ];
  const index = $at.index($at.depth - 1);
  if (!parent.canReplace(index, index + 1, Fragment.fromArray(replacement))) return insertAfter($at.after($at.depth));
  const from = $at.before($at.depth);
  const tr = state.tr.replaceWith(from, from + node.nodeSize, replacement);
  const blockOffset = replacement[0] === block ? 0 : replacement[0]!.nodeSize;
  tr.setSelection(NodeSelection.create(tr.doc, from + blockOffset));
  return tr;
}

/** The block with one more image at the end; the source is dropped (canonical write). */
export function addImageToBlock(state: EditorState, block: BlockRef, image: PMNode): Transaction | null {
  return appendImagesToBlock(state, block, [image]);
}

/** The block with `images` appended in one transaction (one undo step). */
export function appendImagesToBlock(state: EditorState, block: BlockRef, images: PMNode[]): Transaction | null {
  if (images.length === 0) return null;
  const children: PMNode[] = [];
  block.node.forEach((child) => children.push(child));
  children.push(...images);
  const tr = state.tr.replaceWith(block.from, block.to, block.node.type.create({ ...block.node.attrs, source: null }, children));
  tr.setSelection(NodeSelection.create(tr.doc, block.from));
  return tr;
}

/** The image node for a vault file, by reference (no copy and no upload). */
export function imageNodeForVaultImage(state: EditorState, image: VaultImage): PMNode | null {
  const type = state.schema.nodes.image;
  if (!type) return null;
  return type.create({ src: hrefForAttachment(image.path), alt: fileNameWithoutExtension(image.name) });
}

/** Append vault images by reference in one transaction (one undo step). */
export function appendVaultImagesToBlock(state: EditorState, block: BlockRef, images: readonly VaultImage[]): Transaction | null {
  const nodes = images.map((image) => imageNodeForVaultImage(state, image)).filter((node): node is PMNode => node !== null);
  return appendImagesToBlock(state, block, nodes);
}

/** Remove the image at `index`; the last image leaves the block empty, keeping its label. */
export function removeImageFromBlock(state: EditorState, block: BlockRef, index: number): Transaction | null {
  if (index < 0 || index >= block.node.childCount) return null;
  const children: PMNode[] = [];
  block.node.forEach((child, _offset, childIndex) => {
    if (childIndex !== index) children.push(child);
  });
  return state.tr.replaceWith(block.from, block.to, block.node.type.create({ ...block.node.attrs, source: null }, children));
}

/** Move the image at `from` to `to`; only the block's own line order changes. */
export function moveImageInBlock(state: EditorState, block: BlockRef, from: number, to: number): Transaction | null {
  if (from === to || from < 0 || to < 0 || from >= block.node.childCount || to >= block.node.childCount) return null;
  const children: PMNode[] = [];
  block.node.forEach((child) => children.push(child));
  const [moved] = children.splice(from, 1);
  if (!moved) return null;
  children.splice(to, 0, moved);
  return state.tr.replaceWith(block.from, block.to, block.node.type.create({ ...block.node.attrs, source: null }, children));
}
