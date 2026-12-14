/**
 * Keep an untouched list's bytes (#fmmght8w).
 *
 * The editor models lists as nodes; their Markdown details were lost on the
 * way in, so saving any change rewrote lists the user never touched:
 *
 * - ordered numbers: `1.` / `10.` became `1.` / `2.`, and ` 9.` / `10.`
 *   padding was guessed;
 * - an upper-case `[X]` became `[x]`;
 * - one tight list mixing plain and to-do items is two editor lists (bullet
 *   and task), written with a blank line between them; a loose one lost
 *   blank lines because each half guessed its own tightness.
 *
 * A core rule records what the source says on each list item, and the nodes
 * keep it as attributes (never copied to a new item on Enter):
 *
 * - `data-md-number`: the item's number as written, with the spaces before
 *   it (relative padding is worked out when writing);
 * - `data-md-check`: `X` for an upper-case check;
 * - `data-md-gap`: blank lines before the item, used when splitting a mixed
 *   list (see markdown-task-list-fix);
 * - `data-md-blank-before`: the same count, `0` included, on every item but a
 *   list's first: a loose list writes each item's own gap back (#fy7pas58).
 *
 * - `data-md-marker-gap`: the spaces after the item's marker when there are 2 to 4
 *   (`*    item`, `1.   item`); one space is the default and isn't recorded
 *   (#kwiis9tp). The item's continuation and nested lines are then indented to
 *   its own content column, so nesting keeps its meaning.
 *
 * And on a list: `data-md-after-text` when it starts right under a line of
 * text with no blank line (a nested list under its item's text, even in a
 * loose list).
 */
import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import { changedBlocks } from "../changed-blocks.js";

export const NUMBER_ATTR = "data-md-number";
export const CHECK_ATTR = "data-md-check";
export const GAP_ATTR = "data-md-gap";
export const BLANK_BEFORE_ATTR = "data-md-blank-before";
/** On the second half of a split list: a blank line separated the halves. */
/* Not `data-md-join`: that's the block-join stamp (#54prcupx), and sharing
 * the name made the list split drop it (#q7ajxdr4). */
export const LOOSE_JOIN_ATTR = "data-md-loose-join";
export const AFTER_TEXT_ATTR = "data-md-after-text";
export const MARKER_GAP_ATTR = "data-md-marker-gap";

/** A recorded marker gap: 2 to 4 spaces (1 is the default; 5 or more would start indented code). */
export function markerGap(value: unknown): number | null {
  const gap = typeof value === "number" ? value : typeof value === "string" && /^[2-4]$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(gap) && gap >= 2 && gap <= 4 ? gap : null;
}

const LIST_OPEN = new Set(["bullet_list_open", "ordered_list_open"]);

/* markdown-it is untyped here (see wikilink plugin). */
/* eslint-disable @typescript-eslint/no-explicit-any */

/** Blank once quote markers are set aside (a `>` line inside a quote). */
const isBlank = (line: string | undefined) => line !== undefined && /^[ \t>]*$/.test(line);

export function listSourceRule(state: any): void {
  const lines = String(state.src).split("\n");
  const tokens = state.tokens as any[];
  // Lines that already gave an item its marker gap: an item nested on its parent's line
  // (`* * x`) would otherwise read the parent's marker.
  const gapLines = new Set<number>();
  tokens.forEach((token, index) => {
    if (LIST_OPEN.has(token.type) && token.map && tokens[index - 1]?.type === "paragraph_close") {
      if (!isBlank(lines[(token.map[0] as number) - 1])) token.attrSet(AFTER_TEXT_ATTR, "true");
      return;
    }
    if (token.type !== "list_item_open" || !token.map) return;
    const first = token.map[0] as number;
    let gap = 0;
    while (first - gap - 1 >= 0 && isBlank(lines[first - gap - 1])) gap += 1;
    if (gap > 0) token.attrSet(GAP_ATTR, String(gap));

    const line = lines[first] ?? "";
    // #kwiis9tp: the spaces between the marker and the item's text, as written.
    const itemMarker = /^\d+$/.test(String(token.info ?? "")) ? `${token.info}${token.markup}` : String(token.markup ?? "");
    if (itemMarker && !gapLines.has(first)) {
      gapLines.add(first);
      const afterQuotes = line.replace(/^(?:[ \t]*>[ \t]?)*/, "");
      const escaped = itemMarker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const spaces = new RegExp(`^[ \\t]*${escaped}( +)\\S`).exec(afterQuotes)?.[1];
      if (spaces && markerGap(String(spaces.length)) !== null) token.attrSet(MARKER_GAP_ATTR, String(spaces.length));
    }
    if (/^\d+$/.test(String(token.info ?? "")) && (token.markup === "." || token.markup === ")")) {
      const marker = `${token.info}${token.markup}`;
      const at = line.indexOf(marker);
      if (at >= 0) {
        const pad = /[ \t]*$/.exec(line.slice(0, at))?.[0] ?? "";
        // Tabs before a number are rare; leave such lists to renumbering.
        if (!pad.includes("\t")) token.attrSet(NUMBER_ATTR, `${pad}${token.info}`);
      }
    }

    const inline = tokens[index + 2];
    const paragraph = tokens[index + 1]?.type === "paragraph_open" && inline?.type === "inline";
    // An empty task: `- [ ] ` with its trailing space is a task in Obsidian
    // (without the space it's a bullet reading "[ ]"). markdown-it trims the
    // line, so markdown-it-task-lists would miss it: give the space back
    // (#54prcupx).
    if (paragraph && /^\[[ xX]\]$/.test(inline.content) && /\[[ xX]\][ \t]+$/.test(line)) {
      inline.content = `${inline.content} `;
    }
    if (paragraph && /^\[X\][ \t]/.test(inline.content)) {
      token.attrSet(CHECK_ATTR, "X");
    }
    if (!LIST_OPEN.has(tokens[index - 1]?.type)) token.attrSet(BLANK_BEFORE_ATTR, String(gap));
  });
}

/** Item attributes, and the loose-join mark on bullet/task lists. */
/** Every item's written number, or null when one has none. */
function writtenNumbers(list: PMNode): number[] | null {
  const numbers: number[] = [];
  let all = true;
  list.forEach((item) => {
    const value = item.attrs.markdownNumber;
    if (typeof value === "string" && /^\s*\d+$/.test(value)) numbers.push(Number(value.trim()));
    else all = false;
  });
  return all && numbers.length > 0 ? numbers : null;
}

/**
 * `1. 2. 3.`, `1. 1. 1.`, or an item dropped in with its neighbour's number (`1. 2. 2. 3.`,
 * #2kafk39m): each number the one before or one more. CommonMark shows all of these in order.
 */
function inSequence(numbers: number[]): boolean {
  return numbers.every((value, index) => index === 0 || value - numbers[index - 1]! === 0 || value - numbers[index - 1]! === 1);
}

/**
 * #h5s68fvz: an ordered list that was numbered in sequence stays in sequence after an edit.
 *
 * Each item keeps its number as written, so joining two items or indenting one left
 * `1.` `3.` in the file. When an edit leaves such a list out of sequence, its items lose
 * the written numbers and the list is numbered again from its start. A list written with
 * gaps on purpose (`1.` `10.`) and lists the edit didn't reach keep their numbers; edits
 * from another device are left as they arrive (that device numbers its own).
 */
export function renumberAfterEdit(transactions: readonly Transaction[], oldDoc: PMNode, newDoc: PMNode, tr: Transaction): boolean {
  if (!transactions.some((step) => step.docChanged) || transactions.some((step) => step.getMeta("y-sync$"))) return false;
  // #eps9wgvi: only the top-level blocks the edit changed (a list it didn't reach is the same node).
  const change = changedBlocks(oldDoc, newDoc);
  if (!change) return false;
  const back = new Mapping();
  for (const step of transactions) back.appendMapping(step.mapping);
  const inverted = back.invert();
  let changed = false;
  newDoc.nodesBetween(change.from, change.toNew, (node, pos) => {
    if (node.type.name !== "orderedList") return true;
    const now = writtenNumbers(node);
    if (!now || inSequence(now)) return true;
    // The same node as before the edit: untouched, as written.
    const before = oldDoc.nodeAt(inverted.map(pos, 1));
    if (before === node) return true;
    if (before?.type === node.type) {
      const then = writtenNumbers(before);
      if (then && !inSequence(then)) return true;
    }
    let offset = pos + 1;
    node.forEach((item) => {
      tr.setNodeMarkup(offset, undefined, { ...item.attrs, markdownNumber: null });
      offset += item.nodeSize;
    });
    changed = true;
    return true;
  });
  return changed;
}

export const MarkdownListSource = Extension.create({
  name: "markdownListSource",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("markdownListNumbers"),
        appendTransaction: (transactions, oldState, newState) => {
          const tr = newState.tr;
          return renumberAfterEdit(transactions, oldState.doc, newState.doc, tr) ? tr : null;
        },
      }),
    ];
  },

  addGlobalAttributes() {
    return [
      {
        types: ["listItem"],
        attributes: {
          markdownGapBefore: {
            default: null,
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => {
              const gap = element.getAttribute(BLANK_BEFORE_ATTR);
              return gap !== null && /^\d+$/.test(gap) ? Number(gap) : null;
            },
            renderHTML: () => ({}),
          },
          markdownNumber: {
            default: null,
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => element.getAttribute(NUMBER_ATTR),
            renderHTML: () => ({}),
          },
          markdownMarkerGap: {
            default: null,
            // A new item split off this one keeps its spacing, like its neighbours.
            keepOnSplit: true,
            parseHTML: (element: HTMLElement) => markerGap(element.getAttribute(MARKER_GAP_ATTR)),
            renderHTML: () => ({}),
          },
        },
      },
      {
        types: ["taskItem"],
        attributes: {
          markdownGapBefore: {
            default: null,
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => {
              const gap = element.getAttribute(BLANK_BEFORE_ATTR);
              return gap !== null && /^\d+$/.test(gap) ? Number(gap) : null;
            },
            renderHTML: () => ({}),
          },
          markdownCheck: {
            default: null,
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => (element.getAttribute(CHECK_ATTR) === "X" ? "X" : null),
            renderHTML: () => ({}),
          },
          markdownMarkerGap: {
            default: null,
            // A new item split off this one keeps its spacing, like its neighbours.
            keepOnSplit: true,
            parseHTML: (element: HTMLElement) => markerGap(element.getAttribute(MARKER_GAP_ATTR)),
            renderHTML: () => ({}),
          },
        },
      },
      {
        types: ["bulletList", "taskList", "orderedList"],
        attributes: {
          markdownAfterText: {
            default: false,
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => element.getAttribute(AFTER_TEXT_ATTR) === "true",
            renderHTML: () => ({}),
          },
        },
      },
      {
        types: ["bulletList", "taskList"],
        attributes: {
          markdownLooseJoin: {
            default: false,
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => element.getAttribute(LOOSE_JOIN_ATTR) === "loose",
            renderHTML: () => ({}),
          },
        },
      },
    ];
  },
});

/**
 * The numbers to write for an ordered list: as recorded when every item has
 * one, they never fall, and the first is the list's start; otherwise null
 * (renumber).
 */
export function recordedNumbers(node: PMNode, start: number): string[] | null {
  const recorded: string[] = [];
  node.forEach((child) => {
    const value = child.attrs.markdownNumber;
    if (typeof value === "string") recorded.push(value);
  });
  if (recorded.length !== node.childCount || recorded.length === 0) return null;
  const values = recorded.map((value) => Number(value.trim()));
  if (values[0] !== start) return null;
  // Never falling: equal neighbours are kept as written (`1.` `1.` `1.`, or an item dropped in
  // with its neighbour's number, #2kafk39m), as CommonMark renders them in sequence anyway.
  for (let i = 1; i < values.length; i += 1) if (!(values[i]! >= values[i - 1]!)) return null;
  // Keep padding relative to the least-indented number.
  const least = Math.min(...recorded.map((value) => value.length - value.trimStart().length));
  return recorded.map((value) => value.slice(least));
}

interface RenderListState {
  closed?: unknown;
  inTightList?: boolean;
  options?: { tightLists?: boolean };
  flushClose(size?: number): void;
  wrapBlock(delim: string, firstDelim: string | null, node: PMNode, render: () => void): void;
  render(node: PMNode, parent: PMNode, index: number): void;
}

/**
 * prosemirror-markdown's `renderList`, keeping each item's own gap (#fy7pas58).
 *
 * Tightness is the whole list's: one item holding two blocks with a blank line
 * between them makes the list loose, and every item then got a blank line
 * before it, also where the source had none. In a loose list an item now gets
 * the blank lines it was read with; an item with no record (a new one) follows
 * the list, as before. A tight list is written as before.
 */
/** A prefix's width in columns (a tab counts to the next multiple of 4). */
function columns(prefix: string): number {
  let width = 0;
  for (const char of prefix) width = char === "\t" ? width + 4 - (width % 4) : width + 1;
  return width;
}

export function renderListKeepingGaps(
  state: RenderListState,
  node: PMNode,
  delim: string,
  firstDelim: (index: number) => string,
): void {
  const closed = state.closed as PMNode | null | undefined;
  if (closed && closed.type === node.type) state.flushClose(3);
  else if (state.inTightList) state.flushClose(1);
  const tight = typeof node.attrs.tight !== "undefined" ? Boolean(node.attrs.tight) : Boolean(state.options?.tightLists);
  const previousTight = state.inTightList;
  state.inTightList = tight;
  node.forEach((child, _offset, index) => {
    if (index) {
      const gap = child.attrs.markdownGapBefore as number | null | undefined;
      if (tight) state.flushClose(1);
      else if (typeof gap === "number") state.flushClose(gap + 1);
    }
    // #kwiis9tp: an item read with 2-4 spaces after its marker is written with them, and its
    // continuation and nested lines are indented to its own content column (at least the list's
    // usual indent), so a nested list stays nested.
    const first = firstDelim(index);
    const spaces = markerGap(child.attrs.markdownMarkerGap);
    if (spaces !== null && first.endsWith(" ")) {
      const spaced = `${first.slice(0, -1)}${" ".repeat(spaces)}`;
      const itemDelim = columns(delim) >= spaced.length ? delim : " ".repeat(spaced.length);
      state.wrapBlock(itemDelim, spaced, node, () => state.render(child, node, index));
      return;
    }
    state.wrapBlock(delim, first, node, () => state.render(child, node, index));
  });
  state.inTightList = previousTight;
}
