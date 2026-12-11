/**
 * Keep the absence of a blank line between two blocks (#54prcupx, D37).
 *
 * prosemirror-markdown writes every pair of sibling blocks with one blank
 * line between them. Obsidian notes are full of blocks that touch
 * (`## Heading` ⏎ `Text`, `# Title` ⏎ `- list`, `> quote` ⏎ `## Next`…),
 * so the first edit anywhere in such a note inserted blank lines into lines
 * the user never touched.
 *
 * - **Read:** a markdown-it core rule stamps every block that starts right
 *   under its previous sibling (no blank line between them in the source)
 *   with `data-md-join="<previous kind>><kind>"`. Kinds: `p`, `h`, `quote`
 *   (callouts too), `code`, `table`, `raw`, `hr:<char>`, `ul:<marker>`,
 *   `ol:<delimiter>`. It works at every depth (inside quotes, callouts and
 *   loose list items).
 * - **Keep:** the node attribute `markdownJoin` (never rendered, so copy and
 *   paste don't carry it; not kept on split).
 * - **Write:** while the previous sibling and this block are still the
 *   recorded kinds, the block follows with a single newline. A change that
 *   could alter how the file parses (a heading turned into text, a list
 *   marker changed, an ordered list no longer starting at 1 under text, an
 *   `hr` that would be written `---` under text…) changes a kind, and the
 *   normal blank line comes back. Blocks the user made, split off, pasted or
 *   moved have no recorded join.
 */
import { Extension } from "@tiptap/core";
import Blockquote from "@tiptap/extension-blockquote";
import { MarkdownSerializerState } from "@tiptap/pm/markdown";
import type { Node as PMNode } from "@tiptap/pm/model";
import { keptBlockSource, protectSliceEscapes } from "./block-source.js";

export const JOIN_ATTR = "data-md-join";

/* markdown-it is untyped here (see wikilink plugin). */
/* eslint-disable @typescript-eslint/no-explicit-any */

/** A `>`-only line inside a quote is blank too. */
const isBlank = (line: string | undefined) => line === undefined || /^[ \t>]*$/.test(line);

/** The kind of a block token, or null for tokens that aren't blocks we track. */
function tokenKind(token: any): string | null {
  switch (token.type) {
    case "paragraph_open":
      return "p";
    case "heading_open":
      return "h";
    case "blockquote_open":
    case "gumply_callout_open":
      return "quote";
    case "fence":
    case "code_block":
      return "code";
    case "table_open":
      return "table";
    case "hr":
      return `hr:${String(token.markup ?? "-").charAt(0)}`;
    case "bullet_list_open":
      return `ul:${token.markup}`;
    case "ordered_list_open":
      return `ol:${token.markup}`;
    case "gumply_raw_block":
    case "html_block":
      return "raw";
    // spec/columns: a columns row (its closing fence ends it).
    case "gumply_columns_open":
      return "cols";
    default:
      return null;
  }
}

/** Block-level tokens that start a sibling (list items are their list's own). */
const startsBlock = (token: any) => token.block && token.nesting >= 0 && token.map && token.type !== "list_item_open";

/** #ftx3awn7: a top-level paragraph's first-line indent (0–3 spaces), as read. */
export const INDENT_ATTR = "data-md-indent";
/** #ftx3awn7: a nested quote whose `>` sits right after the outer one (`>>`). */
export const QUOTE_TIGHT_ATTR = "data-md-quote-tight";
/** #smcensum: the spaces after a quote's own `>` (0, 2, 3 or 4; one space is the default). */
export const QUOTE_GAP_ATTR = "data-md-quote-gap";

/** A recorded quote gap: 0, 2, 3 or 4 spaces (1 is the default and isn't recorded). */
export function quoteGap(value: unknown): number | null {
  const gap = typeof value === "number" ? value : typeof value === "string" && /^[0234]$/.test(value) ? Number(value) : NaN;
  return gap === 0 || gap === 2 || gap === 3 || gap === 4 ? gap : null;
}

/** Positions of the `>` markers at the start of a line (`> >` and `>>` alike). */
function quoteMarkers(line: string): number[] {
  const markers: number[] = [];
  let i = 0;
  for (;;) {
    while (line[i] === " " || line[i] === "\t") i += 1;
    if (line[i] !== ">") return markers;
    markers.push(i);
    i += 1;
  }
}

export function blockJoinRule(state: any): void {
  const lines = String(state.src).split("\n");
  // The previous sibling's kind at each nesting level ("" = none yet).
  const previous: string[] = [];
  let quoteDepth = 0;
  const tokens = state.tokens as any[];
  tokens.forEach((token, at) => {
    if (token.type === "blockquote_close" || token.type === "gumply_callout_close") quoteDepth -= 1;
    if (token.type === "blockquote_open" || token.type === "gumply_callout_open") {
      quoteDepth += 1;
      // #smcensum: the spaces after this quote's own `>` on its first line, as written (0 to 4;
      // indented code would need 5 or more, so its spaces are never taken for a gap). A first
      // paragraph or heading carries its extra spaces in its own source, so for those only
      // "no space" (`>text`) is recorded.
      const next = tokens[at + 1]?.type;
      if (token.type === "blockquote_open" && token.map) {
        const line = lines[token.map[0] as number] ?? "";
        const own = quoteMarkers(line)[quoteDepth - 1];
        if (own !== undefined) {
          const spaces = /^ */.exec(line.slice(own + 1))![0].length;
          const rest = line.slice(own + 1 + spaces);
          const textFirst = next === "paragraph_open" || next === "heading_open";
          if (rest.length > 0 && rest[0] !== "\t" && quoteGap(String(spaces)) !== null && (!textFirst || spaces === 0)) {
            token.attrSet(QUOTE_GAP_ATTR, String(spaces));
          }
        }
      }
      // `>>`: this quote's marker right after the outer one, no space between.
      if (quoteDepth > 1 && token.type === "blockquote_open" && token.map) {
        const markers = quoteMarkers(lines[token.map[0] as number] ?? "");
        const own = markers[quoteDepth - 1];
        const outer = markers[quoteDepth - 2];
        if (own !== undefined && outer !== undefined && own === outer + 1) token.attrSet(QUOTE_TIGHT_ATTR, "true");
      }
    }
    // An indented first line (`  Text`, up to 3 spaces), top level only.
    if (token.type === "paragraph_open" && token.level === 0 && token.map) {
      const indent = /^( {1,3})\S/.exec(lines[token.map[0] as number] ?? "");
      if (indent) token.attrSet(INDENT_ATTR, indent[1]);
    }
    if (token.nesting === 1) previous[token.level + 1] = "";
    if (!startsBlock(token)) return;
    const level = token.level as number;
    const kind = tokenKind(token) ?? "?";
    const before = previous[level];
    const first = token.map[0] as number;
    if (before && before !== "?" && kind !== "?" && first > 0 && !isBlank(lines[first - 1])) {
      token.attrSet(JOIN_ATTR, `${before}>${kind}`);
    }
    previous[level] = kind;
    if (token.nesting === 1) previous[level + 1] = "";
  });
}

const JOIN_TYPES = [
  "paragraph",
  "heading",
  "blockquote",
  "callout",
  "codeBlock",
  "table",
  "horizontalRule",
  "rawBlock",
  "columns",
  "bulletList",
  "taskList",
  "orderedList",
];

/** The kind of an editor block as it would be written now, or null. */
export function nodeKind(node: PMNode): string | null {
  const markup = node.attrs.markdownMarkup as string | null | undefined;
  switch (node.type.name) {
    case "paragraph":
      return node.childCount === 0 ? null : "p";
    case "heading":
      return "h";
    case "blockquote":
    case "callout":
      return "quote";
    case "codeBlock":
      return "code";
    case "table":
      return "table";
    case "horizontalRule":
      return `hr:${/^(\*{3,}|-{3,}|_{3,})$/.test(markup ?? "") ? markup!.charAt(0) : "-"}`;
    case "bulletList":
    case "taskList":
      return markup ? `ul:${markup}` : null;
    case "orderedList":
      return markup === ")" || markup === "." ? `ol:${markup}` : null;
    case "rawBlock":
      return "raw";
    case "columns":
      return "cols";
    default:
      return null;
  }
}

/** True when `node` was written right under `previous` and still can be. */
export function joinsPrevious(previous: PMNode | null, node: PMNode): boolean {
  const recorded = node.attrs.markdownJoin as string | null | undefined;
  if (!recorded || !previous) return false;
  const before = nodeKind(previous);
  const own = nodeKind(node);
  if (!before || !own || recorded !== `${before}>${own}`) return false;
  // Only `1.` can follow text directly and still be a list.
  if (before === "p" && node.type.name === "orderedList" && Number(node.attrs.start ?? 1) !== 1) return false;
  return true;
}

export const MarkdownBlockJoins = Extension.create({
  name: "markdownBlockJoins",
  addGlobalAttributes() {
    return [
      {
        types: JOIN_TYPES,
        attributes: {
          markdownJoin: {
            default: null,
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) =>
              element.getAttribute(JOIN_ATTR) ?? element.firstElementChild?.getAttribute(JOIN_ATTR) ?? null,
            renderHTML: () => ({}),
          },
        },
      },
      {
        types: ["paragraph"],
        attributes: {
          markdownIndent: {
            default: null,
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => {
              const value = element.getAttribute(INDENT_ATTR);
              return value && /^ {1,3}$/.test(value) ? value : null;
            },
            renderHTML: () => ({}),
          },
        },
      },
      {
        types: ["blockquote"],
        attributes: {
          markdownTight: {
            default: false,
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => element.getAttribute(QUOTE_TIGHT_ATTR) === "true",
            renderHTML: () => ({}),
          },
          markdownQuoteGap: {
            default: null,
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => quoteGap(element.getAttribute(QUOTE_GAP_ATTR)),
            renderHTML: () => ({}),
          },
        },
      },
    ];
  },
});

interface QuoteState {
  delim: string;
  out: string;
  wrapBlock(delim: string, firstDelim: string | null, node: PMNode, f: () => void): void;
  renderContent(node: PMNode): void;
  render(node: PMNode, parent: PMNode, index: number): void;
}

/** Blocks that carry their own source, extra leading spaces included (a quote's gap is theirs). */
const TEXT_BLOCKS = new Set(["paragraph", "heading"]);

/**
 * #smcensum: a quote's content with its recorded gap after `>` (`gapPrefix`, e.g. `>  `) only
 * where the source had it: the quote's first line (wrapBlock's first prefix) and the lines of its
 * other blocks (lists, code, nested quotes). A paragraph's or heading's lines keep the canonical
 * `> ` because their own source already holds any extra spaces; adding the gap there would double
 * them, or strip a canonical space for a gap of 0.
 */
function renderQuoteContent(state: QuoteState, node: PMNode, gapPrefix: string | null): void {
  if (gapPrefix === null) {
    state.renderContent(node);
    return;
  }
  const inner = state.delim;
  const gapped = `${inner.slice(0, inner.length - "> ".length)}${gapPrefix}`;
  node.forEach((child, _offset, index) => {
    const start = state.out.length;
    state.render(child, node, index);
    if (TEXT_BLOCKS.has(child.type.name)) return;
    // Only whole lines this block started: the text before the first newline continues a line
    // whose prefix was written earlier (the quote's first line already has the gap).
    const written = state.out.slice(start).split("\n");
    const fixed = written.map((line, i) => (i > 0 && line.startsWith(inner) ? gapped + line.slice(inner.length) : line));
    state.out = state.out.slice(0, start) + fixed.join("\n");
  });
}

/**
 * Blockquotes, with nested markers kept as written (#ftx3awn7): a quote read
 * as `>>` (its `>` right after the outer one) is written `>>`, not `> >`.
 */
export const MarkdownBlockquote = Blockquote.extend({
  addStorage() {
    return {
      ...this.parent?.(),
      markdown: {
        serialize(state: QuoteState, node: PMNode) {
          // #smcensum: the spaces after `>` as read, on the lines that had them (one by default).
          const gap = quoteGap(node.attrs.markdownQuoteGap);
          const gapPrefix = gap === null ? null : `>${" ".repeat(gap)}`;
          if (!node.attrs.markdownTight || !/>\s*$/.test(state.delim)) {
            state.wrapBlock("> ", gapPrefix, node, () => renderQuoteContent(state, node, gapPrefix));
            return;
          }
          const outer = state.delim;
          const tight = outer.replace(/[ \t]+$/, "");
          // The outer quote may already have written its prefix on this line
          // (`>> first` starts the outer quote too): drop its trailing space.
          const lineStart = state.out.lastIndexOf("\n") + 1;
          if (state.out.slice(lineStart) === outer) state.out = state.out.slice(0, lineStart) + tight;
          state.delim = tight;
          state.wrapBlock("> ", gapPrefix, node, () => renderQuoteContent(state, node, gapPrefix));
          state.delim = outer;
        },
      },
    };
  },
});

interface JoinState {
  closed: unknown;
  flushClose(size?: number): void;
  text(text: string, escape?: boolean): void;
  closeBlock(node: PMNode): void;
}

const PATCHED = Symbol.for("gumply.blockJoins");

/**
 * Install the write side once: before a block is rendered, a recorded join
 * replaces the usual blank line with a single newline. tiptap-markdown's
 * state class calls this one through `super.render`.
 */
export function installBlockJoins(): void {
  const proto = MarkdownSerializerState.prototype as unknown as {
    render(node: PMNode, parent: PMNode, index: number): void;
    [PATCHED]?: boolean;
  };
  if (proto[PATCHED]) return;
  proto[PATCHED] = true;
  const render = proto.render;
  proto.render = function (this: JoinState, node: PMNode, parent: PMNode, index: number) {
    if (this.closed && parent && index > 0 && node.isBlock && joinsPrevious(parent.child(index - 1), node)) {
      this.flushClose(1);
    }
    // #2e82b7a7/#5m3rijrf: an untouched paragraph/heading is written from its exact source, at the
    // top level and inside quotes, lists and callouts. The enclosing wrapBlock's `state.delim` adds
    // the container prefix on every line. The node-identity map misses an edited block, which then
    // serializes normally (the join above still applies).
    const source = keptBlockSource(node);
    if (source !== null) {
      this.text(protectSliceEscapes(source), false);
      this.closeBlock(node);
      return;
    }
    render.call(this, node, parent, index);
  };
}

installBlockJoins();
