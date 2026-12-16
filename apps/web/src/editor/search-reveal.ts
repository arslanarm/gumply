/**
 * Opening a body match from Ctrl+K (#rfg9y92w): scroll to the first
 * occurrence, put the caret at its start and draw a brief highlight.
 *
 * The highlight is a ProseMirror inline decoration that fades and is removed
 * after about two seconds. Nothing in the document changes, so the page is
 * never dirtied or saved just for opening it.
 */
import { findFoldedRanges } from "@gumply/core";
import { Extension, type Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { scrollBehavior } from "../lib/motion.js";
import { revealWindowIndex } from "./windowing/index.js";

/** How long the highlight stays in the document before it is removed. */
export const SEARCH_REVEAL_MS = 2000;

interface RevealRange {
  from: number;
  to: number;
}

const revealKey = new PluginKey<ReadonlyArray<RevealRange> | null>("gumplySearchReveal");

/** The document's text (textblocks separated by `\n`) with each unit's position. */
function textWithPositions(doc: ProseMirrorNode): { text: string; positions: number[] } {
  const chars: string[] = [];
  const positions: number[] = [];

  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      // A block boundary is a word boundary: a query never matches across it.
      if (chars.length > 0) {
        chars.push("\n");
        positions.push(pos);
      }
      return true;
    }
    if (!node.isText) return true;
    const value = node.text ?? "";
    for (let index = 0; index < value.length; index += 1) {
      chars.push(value.charAt(index));
      positions.push(pos + index);
    }
    return false;
  });

  return { text: chars.join(""), positions };
}

/** The first occurrence of `query` in the document, accent-folded like search. */
export function findRevealRange(doc: ProseMirrorNode, query: string): RevealRange | null {
  const { text, positions } = textWithPositions(doc);
  for (const range of findFoldedRanges(text, query)) {
    if (text.slice(range.start, range.end).includes("\n")) continue;
    const from = positions[range.start];
    const last = positions[range.end - 1];
    if (from === undefined || last === undefined || last + 1 <= from) continue;
    return { from, to: last + 1 };
  }
  return null;
}

/** Scroll the match's block into view and put the caret at its start. */
export function revealSearchMatch(editor: Editor, query: string): boolean {
  const match = findRevealRange(editor.state.doc, query);
  if (!match) return false;

  // #4ynb2s8t: bring the target's top-level block into the rendered window before
  // domAtPos/scrollIntoView; off-window blocks are placeholders with no content DOM.
  const $match = editor.state.doc.resolve(match.from);
  const blockIndex = $match.depth > 0 ? $match.index(0) : 0;
  revealWindowIndex(editor.view, blockIndex);

  const transaction = editor.state.tr
    .setSelection(TextSelection.create(editor.state.doc, match.from))
    .setMeta(revealKey, [match]);
  editor.view.dispatch(transaction);
  editor.view.focus();

  const { node } = editor.view.domAtPos(match.from);
  const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node instanceof HTMLElement ? node : null;
  element?.scrollIntoView({ block: "center", behavior: scrollBehavior() });
  return true;
}

/** Clear the highlight now (the editor timer also does this after `SEARCH_REVEAL_MS`). */
export function clearSearchReveal(editor: Editor): void {
  if (editor.isDestroyed) return;
  editor.view.dispatch(editor.state.tr.setMeta(revealKey, "clear"));
}

export const SearchReveal = Extension.create({
  name: "searchReveal",
  addProseMirrorPlugins() {
    return [
      new Plugin<ReadonlyArray<RevealRange> | null>({
        key: revealKey,
        state: {
          init: () => null,
          apply(transaction, previous) {
            const meta = transaction.getMeta(revealKey) as ReadonlyArray<RevealRange> | "clear" | undefined;
            if (meta === "clear") return null;
            if (meta !== undefined) return meta;
            // Typing or any other edit ends the brief highlight.
            return transaction.docChanged ? null : previous;
          },
        },
        props: {
          decorations(state) {
            const ranges = revealKey.getState(state);
            if (!ranges || ranges.length === 0) return null;
            return DecorationSet.create(
              state.doc,
              ranges.map((range) =>
                Decoration.inline(range.from, range.to, {
                  class: "search-reveal",
                  "data-testid": "search-reveal",
                }),
              ),
            );
          },
        },
      }),
    ];
  },
});
