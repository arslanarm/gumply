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
import { keptBlockSource, nodeFingerprint, protectSliceEscapes } from "./block-source.js";
import type { Transaction } from "@tiptap/pm/state";
import type { AttrBatch } from "./attr-batch.js";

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
/**
 * #smcensum: the spaces after a quote's own `>` on each of its source lines, as read: a
 * comma-separated count per line, `-` for a lazy line with no `>`. Recorded only when some line
 * differs from the default (one space before text, none on a blank line).
 */
export const QUOTE_LINES_ATTR = "data-md-quote-lines";

/** A recorded per-line spacing list, or null when it isn't one. */
export function quoteLines(value: unknown): string | null {
  return typeof value === "string" && /^(?:-|\d{1,2})(?:,(?:-|\d{1,2}))*$/.test(value) ? value : null;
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
      // #smcensum: the spaces after this quote's own `>` on every one of its lines, as read.
      // A tab after the marker isn't recorded at all (the quote is then written canonically).
      if (token.type === "blockquote_open" && token.map) {
        const counts: string[] = [];
        let differs = false;
        let usable = true;
        for (let at = token.map[0] as number; at < (token.map[1] as number); at += 1) {
          const line = lines[at] ?? "";
          const own = quoteMarkers(line)[quoteDepth - 1];
          if (own === undefined) {
            counts.push("-");
            continue;
          }
          const spaces = /^ */.exec(line.slice(own + 1))![0].length;
          const rest = line.slice(own + 1 + spaces);
          if (rest.startsWith("\t")) {
            usable = false;
            break;
          }
          if (rest.length > 0 ? spaces !== 1 : spaces !== 0) differs = true;
          counts.push(String(spaces));
        }
        if (usable && differs) token.attrSet(QUOTE_LINES_ATTR, counts.join(","));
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
          markdownQuoteLines: {
            default: null,
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => quoteLines(element.getAttribute(QUOTE_LINES_ATTR)),
            renderHTML: () => ({}),
          },
          /** Fingerprint of the quote when its lines were read: they're used only while it matches. */
          markdownQuoteHash: {
            default: null,
            keepOnSplit: false,
            parseHTML: () => null,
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
}

/**
 * #smcensum: stamp each quote that has recorded line spacing with a fingerprint of itself, once,
 * right after the page is read (like `stampBlockSources`). The spacing is then used only while the
 * quote still matches it: an edited quote is written canonically.
 */
export function stampQuoteLines(batch: AttrBatch): boolean {
  const stamp: Array<[number, PMNode]> = [];
  batch.doc.descendants((node, pos) => {
    if (node.type.name === "blockquote" && quoteLines(node.attrs.markdownQuoteLines) && typeof node.attrs.markdownQuoteHash !== "string") {
      stamp.push([pos, node]);
    }
    return true;
  });
  for (const [pos, node] of stamp) batch.set(pos, { markdownQuoteHash: nodeFingerprint(node) });
  return stamp.length > 0;
}

/** The quote's per-line spacing while it is untouched, else null. */
function keptQuoteLines(node: PMNode): string[] | null {
  const recorded = quoteLines(node.attrs.markdownQuoteLines);
  const hash = node.attrs.markdownQuoteHash;
  if (!recorded || typeof hash !== "string" || hash !== nodeFingerprint(node)) return null;
  return recorded.split(",");
}

/**
 * #smcensum: rewrite the spaces after this quote's `>` on each line it wrote (from `begin` in the
 * output) to the counts read from its source. Applied only to an untouched quote whose output has
 * exactly as many lines as its source, so every line maps to the line it came from; anything else
 * leaves the canonical `> ` output alone. `outer` is the container prefix in front of the quote's
 * `>` on every line but the first (which may start mid-line, after a list marker).
 */
function applyQuoteLines(state: QuoteState, begin: number, outer: string, counts: string[]): void {
  const written = state.out.slice(begin);
  const lead = /^\n*/.exec(written)![0];
  const segments = written.slice(lead.length).split("\n");
  if (segments.length !== counts.length) return;
  const firstAtLineStart = begin + lead.length === 0 || state.out[begin + lead.length - 1] === "\n";
  const rewritten: string[] = [];
  for (let at = 0; at < segments.length; at += 1) {
    const segment = segments[at]!;
    const count = counts[at]!;
    const prefix = at === 0 && !firstAtLineStart ? "" : outer;
    if (count === "-") {
      rewritten.push(segment);
      continue;
    }
    if (!segment.startsWith(`${prefix}>`)) return;
    const after = segment.slice(prefix.length + 1).replace(/^ +/, "");
    rewritten.push(`${prefix}>${" ".repeat(Number(count))}${after}`);
  }
  state.out = state.out.slice(0, begin) + lead + rewritten.join("\n");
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
          // #smcensum: an untouched quote gets back the spaces after `>` that each line had.
          const counts = keptQuoteLines(node);
          const begin = state.out.length;
          if (!node.attrs.markdownTight || !/>\s*$/.test(state.delim)) {
            const outer = state.delim;
            state.wrapBlock("> ", null, node, () => state.renderContent(node));
            if (counts) applyQuoteLines(state, begin, outer, counts);
            return;
          }
          const outer = state.delim;
          const tight = outer.replace(/[ \t]+$/, "");
          // The outer quote may already have written its prefix on this line
          // (`>> first` starts the outer quote too): drop its trailing space.
          const lineStart = state.out.lastIndexOf("\n") + 1;
          if (state.out.slice(lineStart) === outer) state.out = state.out.slice(0, lineStart) + tight;
          state.delim = tight;
          const tightBegin = Math.min(begin, state.out.length);
          state.wrapBlock("> ", null, node, () => state.renderContent(node));
          state.delim = outer;
          if (counts) applyQuoteLines(state, tightBegin, tight, counts);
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
