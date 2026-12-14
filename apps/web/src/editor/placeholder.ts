/**
 * #eps9wgvi: tiptap's Placeholder with `showOnlyCurrent` and no `includeChildren` decorates at most
 * the top-level blocks around the caret, but finds them by walking every top-level block on each
 * view update (~3.4 ms per key on a 25,000-block page). This one looks them up by position and
 * gives the same decorations (classes, `data-placeholder`, the `placeholder()` arguments) in the
 * same order. Any other configuration falls back to tiptap's own plugin.
 */
import { isNodeEmpty } from "@tiptap/core";
import Placeholder from "@tiptap/extension-placeholder";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

/** The top-level blocks that contain `anchor`, ends included (two at a block boundary), in order. */
export function blocksAround(doc: PMNode, anchor: number): Array<{ node: PMNode; pos: number }> {
  const size = doc.content.size;
  if (doc.childCount === 0 || anchor < 0 || anchor > size) return [];
  // `resolve` is cached per document, and the selection's anchor is usually resolved already.
  const $anchor = doc.resolve(anchor);
  const index = $anchor.index(0);
  const offset = $anchor.posAtIndex(index, 0);
  const out: Array<{ node: PMNode; pos: number }> = [];
  if (offset === anchor && index > 0) {
    const before = doc.child(index - 1);
    out.push({ node: before, pos: offset - before.nodeSize });
  }
  if (index < doc.childCount) out.push({ node: doc.child(index), pos: offset });
  return out;
}

/** `isNodeEmpty(doc)` (tiptap's `editor.isEmpty`), stopping at the first block with content. */
function docIsEmpty(doc: PMNode): boolean {
  for (let index = 0; index < doc.childCount; index += 1) {
    if (!isNodeEmpty(doc.child(index))) return false;
  }
  return true;
}

export const CaretPlaceholder = Placeholder.extend({
  addProseMirrorPlugins() {
    if (!this.options.showOnlyCurrent || this.options.includeChildren) return this.parent?.() ?? [];
    return [
      new Plugin({
        key: new PluginKey("placeholder"),
        props: {
          decorations: ({ doc, selection }) => {
            const active = this.editor.isEditable || !this.options.showOnlyWhenEditable;
            if (!active) return null;
            const { anchor } = selection;
            const decorations: Decoration[] = [];
            for (const { node, pos } of blocksAround(doc, anchor)) {
              if (node.isLeaf || !isNodeEmpty(node)) continue;
              const classes = [this.options.emptyNodeClass];
              if (docIsEmpty(doc)) classes.push(this.options.emptyEditorClass);
              decorations.push(
                Decoration.node(pos, pos + node.nodeSize, {
                  class: classes.join(" "),
                  "data-placeholder":
                    typeof this.options.placeholder === "function"
                      ? this.options.placeholder({ editor: this.editor, node, pos, hasAnchor: true })
                      : this.options.placeholder,
                }),
              );
            }
            return DecorationSet.create(doc, decorations);
          },
        },
      }),
    ];
  },
});
