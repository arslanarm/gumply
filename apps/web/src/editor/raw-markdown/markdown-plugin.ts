/**
 * Keep Markdown the editor doesn't model byte-for-byte (#82x82ek7).
 *
 * Opening a note from an existing (Obsidian) vault and fixing one typo used
 * to rewrite the whole file through the editor's schema: tables were
 * flattened to text, callouts merged into one line, footnotes and HTML
 * escaped. Now such constructs become opaque "raw" nodes holding their exact
 * source, which the serializer writes back unchanged:
 *
 * - blocks (top level): footnote definitions (`[^1]: …`), math blocks
 *   (`$$ … $$`), and HTML blocks at any depth (callouts are editable nodes
 *   now, see editor/callout);
 * - inline: footnote references `[^1]`, inline math `$x$`, inline HTML
 *   (`<kbd>`, `<br>`, `<!-- -->`). `==highlight==` is an editable mark now
 *   (editor/highlight.ts, #bg3cb83t).
 *
 * HTML is recognised (markdown-it `html: true`) only so it can be captured:
 * every HTML token is rendered as an escaped `data-` attribute and never
 * reaches the DOM as markup.
 *
 * Hard breaks also remember their source style (two trailing spaces vs
 * backslash) so an unrelated edit doesn't rewrite them.
 */

/* markdown-it is an untyped optional peer dep here (see wikilink plugin). */
/* eslint-disable @typescript-eslint/no-explicit-any */

import { calloutRule, installCalloutRenderer } from "../callout/markdown.js";
import { installImageBlockRenderer } from "../image-blocks/markdown.js";
import { markupRule } from "./markup.js";
import { listSourceRule } from "./list-source.js";
import { blockJoinRule, JOIN_ATTR } from "./block-joins.js";
import { inlineImageRule } from "../attachments/inline-image.js";
import { editorAcceptsHref } from "../link-uri.js";

export const RAW_BLOCK_ATTR = "data-raw-md";
export const RAW_INLINE_ATTR = "data-raw-md-inline";
export const BREAK_STYLE_ATTR = "data-md-break";
/** #iatezw4m: whitespace around a soft break, `[before, after]` as JSON. */
export const BREAK_SPACE_ATTR = "data-md-space";

export function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const FOOTNOTE_DEF = /^\[\^[^\]\s]+\]:/;

function isBlank(line: string | undefined): boolean {
  return line === undefined || line.trim().length === 0;
}

/** Index of the token closing the block opened at `start` (same level). */
function closingIndex(tokens: any[], start: number): number {
  const open = tokens[start];
  if (open.nesting !== 1) return start;
  let depth = 0;
  for (let i = start; i < tokens.length; i += 1) {
    depth += tokens[i].nesting;
    if (depth === 0) return i;
  }
  return tokens.length - 1;
}

/** Cells in a GFM table row: split on unescaped pipes (code spans too, per GFM). */
export function countRowCells(line: string): number {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  let cells = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === "|") cells += 1;
  }
  return cells;
}

/**
 * A GFM table whose rows have more cells than its header (typically an
 * unescaped `|` in code or `[[Page|alias]]`): markdown-it drops the extra
 * cells, so editing it as a table would lose that text. Keep it raw.
 */
function tableOverflows(source: string): boolean {
  const lines = source.split("\n").filter((line) => line.trim().length > 0);
  const header = lines[0];
  if (!header) return false;
  const width = countRowCells(header);
  return lines.slice(2).some((line) => countRowCells(line) > width);
}

/** Which top-level block starting at `index` must be kept as raw source. */
function rawKind(tokens: any[], index: number, source: string): string | null {
  const token = tokens[index];
  if (token.type === "table_open" && tableOverflows(source)) return "table";
  if (token.type === "paragraph_open") {
    if (FOOTNOTE_DEF.test(source)) return "footnote";
    const trimmed = source.trim();
    if (isMathBlockSource(trimmed)) return "math";
    // Obsidian block comment `%%\n…\n%%`.
    if (trimmed.startsWith("%%") && trimmed.endsWith("%%") && trimmed.length >= 4) return "comment";
  }
  return null;
}

/**
 * Sources of the top-level GFM tables of the last parse, in document order
 * (#7witbbun). Tables are real editable nodes; the editor pairs these with
 * them on load so an untouched table is written back byte-for-byte.
 */
let lastTableSources: Array<string | null> = [];

/** Sources of every editable table of the last parse, in document order (null: re-serialize). */
export function lastParsedTableSources(): Array<string | null> {
  return lastTableSources;
}

/** Marks a rendered top-level paragraph/heading with its slice index (#2e82b7a7). */
export const BLOCK_SOURCE_ATTR = "data-md-source-id";
/** Sync spike: the block's source bytes, so they travel with the document (D37). */
export const BLOCK_SOURCE_TEXT_ATTR = "data-md-source";
/** Sync spike: fingerprint of the block when its source was stored (set by the editor, not the parser). */
export const BLOCK_SOURCE_HASH_ATTR = "data-md-source-hash";
/** Sync spike: the source of a GFM table, so it travels with the document (D37). */
export const TABLE_SOURCE_ATTR = "data-md-table-source";
export const TABLE_SOURCE_HASH_ATTR = "data-md-table-source-hash";

/** A paragraph or heading whose exact source can be reused while its node is untouched. */
export interface ParsedBlockSource {
  kind: "paragraph" | "heading";
  source: string;
  /** Plain text the source describes (text + code_inline), for the per-pair check at load. */
  text: string;
  /** Which parse produced it; a marker from another parse is a stale module array and is rejected. */
  generation: number;
}

let lastBlockSources: ParsedBlockSource[] = [];
/** Every parse's slices, by generation: a parse running between the constructor and onCreate can't
 * replace the array the editor's markers belong to. */
const blockSourcesByGeneration = new Map<number, ParsedBlockSource[]>();
/** Incremented for every parse that runs rawBlocksRule; copied into each marker. */
let lastBlockGeneration = 0;

/**
 * #2e82b7a7/#5m3rijrf: sources of the paragraphs and headings of the last parse, in document
 * order. A block without a source is re-serialized (raw blocks, edited blocks, a lazy quote line).
 */
export function lastParsedBlockSources(): ParsedBlockSource[] {
  return lastBlockSources;
}

/** The slices of one parse (the generation its markers carry). */
export function blockSourcesForGeneration(generation: number): ParsedBlockSource[] | undefined {
  return blockSourcesByGeneration.get(generation);
}

/**
 * Source of a table nested in a list item, dedented to its own column so it
 * can be written back inside the item or quote (prefixes are re-added by the
 * serializer). Lazily continued quote lines can't be paired (null).
 */
function nestedTableSource(lines: string[], [start, end]: [number, number]): string | null {
  let last = end;
  while (last > start && isBlank(lines[last - 1])) last -= 1;
  let block = lines.slice(start, last);
  // Inside a quote: strip the quote markers; the serializer writes them back.
  const depth = (/^\s*((?:>\s?)+)/.exec(block[0] ?? "")?.[1] ?? "").replace(/[^>]/g, "").length;
  if (depth > 0) {
    const prefix = new RegExp(`^\\s*(?:>\\s?){${depth}}`);
    if (!block.every((line) => prefix.test(line))) return null;
    block = block.map((line) => line.replace(prefix, ""));
  }
  // A table starting on the list marker line (`- | a |`) can't be dedented.
  if (/^\s*([-*+]|\d+[.)])\s/.test(block[0] ?? "")) return null;
  const indent = Math.min(...block.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length));
  return block.map((line) => line.slice(Math.min(indent, line.length - line.trimStart().length))).join("\n");
}

/* #5m3rijrf: markdown-it-task-lists treats a list item as a to-do when its inline content starts
 * with `[ ] ` / `[x] ` / `[X] ` (three characters, the trailing space included). The checkbox is
 * then part of the item's marker line, not the paragraph text. */
const TASK_PREFIX = /^\[[ xX]\] /;

function isTaskInline(content: string): boolean {
  return TASK_PREFIX.test(content);
}

/** The paragraph text a task's inline content stands for once the checkbox is removed. */
function withoutTaskPrefix(text: string): string {
  return TASK_PREFIX.test(text) ? text.slice(3) : text;
}

/** An open container that adds a prefix the serializer re-applies. */
interface BlockContainer {
  type: string;
  map?: [number, number];
  token: any;
}

function quoteMarker(line: string): RegExpExecArray | null {
  return /^[ \t]*>[ \t]?/.exec(line);
}

function itemMarker(line: string): RegExpExecArray | null {
  return /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)/.exec(line);
}

/**
 * Strip one enclosing container's prefix from a line. `lineNumber` is the source line's index when
 * the block itself is being stripped: a list item's marker (and a task's checkbox) is only on its
 * own first line; every other line carries the content indent. During prefix-length precalculation
 * the line is always a later line of the outer item, so it is stripped as a continuation.
 */
function stripContainerLine(
  line: string,
  container: BlockContainer,
  itemPrefix: number,
  lineNumber?: number,
): string | null {
  if (container.type === "blockquote_open" || container.type === "gumply_callout_open") {
    const match = quoteMarker(line);
    return match ? line.slice(match[0].length) : null;
  }
  if (container.type === "list_item_open" && container.map) {
    if (lineNumber !== undefined && lineNumber === container.map[0]) {
      return line.length >= itemPrefix ? line.slice(itemPrefix) : null;
    }
    // A continuation line (or an outer item's line): the content indent, needed in full.
    if (line.length < itemPrefix || /[^ \t]/.test(line.slice(0, itemPrefix))) return null;
    return line.slice(itemPrefix);
  }
  return line;
}

/**
 * #5m3rijrf: a nested paragraph/heading's own source: the enclosing containers' prefixes are
 * stripped here and re-applied by the serializer (wrapBlock writes `> `, the list marker and the
 * item indent). Null when a line doesn't carry the expected prefix (a lazy continuation line) or a
 * list marker can't be found: that block is then serialised normally, exactly as today.
 */
function nestedBlockSource(
  lines: string[],
  [start, end]: [number, number],
  chain: BlockContainer[],
  itemTask: Map<any, boolean>,
): string | null {
  let contentEnd = end;
  while (contentEnd > start && isBlank(lines[contentEnd - 1])) contentEnd -= 1;
  if (contentEnd <= start) return null;

  // A multi-line paragraph inside a list item is left to the soft-break path (#iatezw4m): it keeps
  // each continuation line's own indent, while a slice would get the serializer's `wrapBlock`
  // indent (the page's list style). When the two differ — a tab-indented list, a mixed one —
  // writing the slice changed bytes nobody touched (#5m3rijrf regression, soft-breaks.spec). A
  // blockquote/callout prefix is canonical (`> `), so multi-line blocks there still get a slice.
  if (contentEnd - start > 1 && chain.some((container) => container.type === "list_item_open")) return null;

  // The marker+indent width of each list item in the chain, measured on its own first line after
  // the outer containers are stripped.
  const itemPrefix: number[] = [];
  for (let ci = 0; ci < chain.length; ci += 1) {
    const container = chain[ci]!;
    if (container.type !== "list_item_open" || !container.map) continue;
    let head = lines[container.map[0]] ?? "";
    for (let before = 0; before < ci; before += 1) {
      const next = stripContainerLine(head, chain[before]!, itemPrefix[before] ?? 0);
      if (next === null) return null;
      head = next;
    }
    const marker = itemMarker(head);
    if (!marker) return null;
    let width = marker[0].length;
    if (itemTask.get(container.token)) {
      const checkbox = /^\[[ xX]\] /.exec(head.slice(width));
      if (checkbox) width += checkbox[0].length;
    }
    itemPrefix[ci] = width;
  }

  const result: string[] = [];
  for (let line = start; line < contentEnd; line += 1) {
    let current: string | null = lines[line] ?? "";
    for (let ci = 0; ci < chain.length && current !== null; ci += 1) {
      current = stripContainerLine(current, chain[ci]!, itemPrefix[ci] ?? 0, line);
    }
    if (current === null) return null;
    result.push(current);
  }
  return result.join("\n");
}

function rawBlocksRule(state: any): void {
  const generation = (lastBlockGeneration += 1);
  const lines: string[] = state.src.split("\n");
  const tokens: any[] = state.tokens;
  const out: any[] = [];
  const tableSources: Array<string | null> = [];
  const blockSources: ParsedBlockSource[] = [];

  // Whether a list item's first paragraph is a to-do (markdown-it-task-lists' own criterion). The
  // plugin runs after `inline`; read the raw inline content here so the marker line can keep its
  // checkbox when the block's source is written back.
  const itemTask = new Map<any, boolean>();
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type !== "list_item_open") continue;
    const paragraph = tokens[i + 1];
    const inline = tokens[i + 2];
    const content = paragraph?.type === "paragraph_open" && inline?.type === "inline" ? String(inline.content) : "";
    itemTask.set(tokens[i], isTaskInline(content));
  }

  // Open block containers above the current token. A block directly inside
  // columns (#8uqd657j) is written unindented, like a top-level one, so its
  // paragraph rules ($$ math, %% comments, footnotes) apply there too.
  const open: any[] = [];
  const openTypes = () => open.map((token) => token.type as string);
  const inColumnsOnly = () => open.length > 0 && openTypes().every((type) => type === "gumply_columns_open" || type === "gumply_column_open");

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.nesting === -1) {
      const opened = open.pop();
      // A later hidden paragraph was given a real `<p>` below; its closing token follows suit.
      if (opened?.__unhideClose) token.hidden = false;
    }
    if (token.type === "table_open" && token.level > 0 && token.map) {
      tableSources.push(nestedTableSource(lines, token.map as [number, number]));
    }
    const topLevel = token.level === 0;
    const inColumn = !topLevel && token.type === "paragraph_open" && inColumnsOnly();
    // #5m3rijrf: a paragraph/heading nested in a quote, callout or list item. Its own lines are
    // dedented here; the serializer's wrapBlock re-adds the container prefixes.
    const nestedBlock =
      !topLevel &&
      !inColumn &&
      token.nesting === 1 &&
      token.map &&
      (token.type === "paragraph_open" || token.type === "heading_open");
    if (nestedBlock) {
      const hasColumn = openTypes().some((type) => type === "gumply_columns_open" || type === "gumply_column_open");
      const chain: BlockContainer[] = open
        .filter((container) => container.type === "blockquote_open" || container.type === "gumply_callout_open" || container.type === "list_item_open")
        .map((container) => ({ type: container.type as string, map: container.map as [number, number] | undefined, token: container }));
      const inline = tokens[i + 1];
      const rawContent = inline?.type === "inline" ? String(inline.content) : "";
      // An empty paragraph (`- `, an empty to-do) has no inline spelling to keep; empty-lines.ts
      // owns its contextual form.
      const emptyTask = /^\[[ xX]\]$/.test(rawContent);
      // A tight list hides every `<p>`. Its **first** paragraph sits on the `<li>` line and is carried
      // by the `<li>` marker. A later hidden paragraph has no carrier of its own, so it used to be
      // paired with the first one (#5m3rijrf review must: the bold could be lost from an untouched
      // block). Give such a paragraph a real `<p>` instead: then its own marker, its join attribute
      // and its slice travel to the editor, and `data-tight` keeps the list tight on reload.
      let carrierItem = token.hidden
        ? [...open].reverse().find((container) => container.type === "list_item_open")
        : undefined;
      const firstHidden =
        !!carrierItem &&
        !!carrierItem.map &&
        token.map[0] === carrierItem.map[0] &&
        carrierItem.attrGet?.(BLOCK_SOURCE_ATTR) === null;
      const hasText = !emptyTask && withoutTaskPrefix(rawContent).length > 0;
      if (token.hidden && !firstHidden && hasText) {
        token.hidden = false;
        token.__unhideClose = true;
        const list = [...open].reverse().find((container) => container.type === "bullet_list_open" || container.type === "ordered_list_open");
        list?.attrSet("data-tight", "true");
        carrierItem = undefined;
      }
      if (!hasColumn && chain.length > 0 && hasText) {
        const source = nestedBlockSource(lines, token.map as [number, number], chain, itemTask);
        if (source !== null) {
          const marker = `${generation}:${blockSources.length}`;
          // The marker on the token is read by the text rule; a tight list hides its `<p>` in the
          // DOM, so the enclosing `<li>` carries it to the editor as well (first paragraph only).
          token.attrSet(BLOCK_SOURCE_ATTR, marker);
          if (carrierItem) carrierItem.attrSet(BLOCK_SOURCE_ATTR, marker);
          blockSources.push({
            kind: token.type === "paragraph_open" ? "paragraph" : "heading",
            source,
            text: "",
            generation,
          });
        }
      }
      open.push(token);
      out.push(token);
      continue;
    }
    if ((!topLevel && !inColumn) || token.nesting !== 1 || !token.map) {
      if (token.nesting === 1) open.push(token);
      out.push(token);
      continue;
    }
    const [startLine, endLine] = token.map as [number, number];
    let contentEnd = endLine;
    while (contentEnd > startLine && isBlank(lines[contentEnd - 1])) contentEnd -= 1;
    const source = lines.slice(startLine, contentEnd).join("\n");

    const kind = rawKind(tokens, i, source);
    if (token.type === "table_open" && !kind) tableSources.push(source);
    // #2e82b7a7: a plain top-level paragraph/heading keeps its exact inline source byte for byte
    // while its node object is unchanged; raw blocks keep their own source instead.
    if (topLevel && !kind && (token.type === "paragraph_open" || token.type === "heading_open")) {
      // The slice travels with the rendered element, so the editor can pair it with exactly this
      // node instead of guessing by order (#2e82b7a7 review).
      token.attrSet(BLOCK_SOURCE_ATTR, `${generation}:${blockSources.length}`);
      blockSources.push({
        kind: token.type === "paragraph_open" ? "paragraph" : "heading",
        source,
        text: "",
        generation,
      });
    }

    if (!kind) {
      open.push(token);
      out.push(token);
      continue;
    }
    const raw = new state.Token("gumply_raw_block", "div", 0);
    raw.block = true;
    raw.level = token.level;
    raw.map = [startLine, contentEnd];
    raw.content = source;
    raw.info = kind;
    out.push(raw);
    i = closingIndex(tokens, i);
  }
  state.tokens = out;
  lastTableSources = tableSources;
  lastBlockSources = blockSources;
  blockSourcesByGeneration.set(generation, blockSources);
  // Keep the map small: only the current editor's parses matter.
  if (blockSourcesByGeneration.size > 16) {
    const oldest = blockSourcesByGeneration.keys().next().value;
    if (oldest !== undefined) blockSourcesByGeneration.delete(oldest);
  }
}

/**
 * #2e82b7a7: fill each slice's plain text from its inline tokens (text + code_inline, as the reviewer
 * asked). Atoms (wiki links, images, math, escapes) have no text in the editor either, so they are
 * skipped on both sides; a mismatch at load means the slice isn't this block's and nothing is reused.
 */
function blockSourceTextRule(state: any): void {
  const tokens: any[] = state.tokens;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "paragraph_open" && token.type !== "heading_open") continue;
    const marker = String(token.attrGet?.(BLOCK_SOURCE_ATTR) ?? "");
    if (!marker) continue;
    const [generation, id] = marker.split(":");
    const index = Number(id);
    const slice = Number.isInteger(index) ? lastBlockSources[index] : undefined;
    const inline = tokens[i + 1];
    if (!slice || slice.generation !== Number(generation) || !inline || inline.type !== "inline" || !inline.children) continue;
    let text = "";
    let taskCheckbox = false;
    for (const child of inline.children as any[]) {
      // markdown-it-task-lists injects the box as an html_inline token; the editor never shows it.
      if (child.type === "html_inline" && /task-list-item-checkbox/.test(String(child.content ?? ""))) {
        taskCheckbox = true;
        continue;
      }
      if (child.type === "text" || child.type === "code_inline") text += String(child.content ?? "");
    }
    // A to-do's `[ ] ` may or may not be removed by markdown-it-task-lists by now; the editor never
    // shows it, so drop it here for both orders (the plugin leaves the space after the box behind).
    slice.text = taskCheckbox ? text.replace(/^[ \t]/, "") : withoutTaskPrefix(text);
  }
}

/** A top-level (or column-level) paragraph that is a `$$…$$` math block (F1 previews share this rule). */
export function isMathBlockSource(trimmed: string): boolean {
  return trimmed.startsWith("$$") && trimmed.endsWith("$$") && trimmed.length >= 4;
}

/**
 * Obsidian's inline math rule, at `rest = src.slice(pos)` with `before` the
 * character before it: no space inside the delimiters, no digit right after,
 * not `$$`, not escaped. So `$5 and $10` and `$ x $` stay text. Returns the
 * whole `$…$`, or null. Shared with the F1 preview renderers.
 */
export function matchInlineMath(rest: string, before: string | undefined): string | null {
  if (rest[0] !== "$" || rest[1] === "$" || before === "\\") return null;
  const match = /^\$(?=\S)[^$\n]*?\S\$(?!\d)/.exec(rest) ?? /^\$[^\s$]\$(?!\d)/.exec(rest);
  return match ? match[0] : null;
}

/** `[^id]` and Obsidian-style `$math$` as raw inline atoms. */
function rawInlineRule(state: any, silent: boolean): boolean {
  const src: string = state.src;
  const pos: number = state.pos;
  const rest = src.slice(pos);
  let match: RegExpExecArray | null = null;
  let kind = "";

  if (src[pos] === "[" && src[pos + 1] === "^") {
    match = /^\[\^[^\]\s]+\]/.exec(rest);
    kind = "footnote-ref";
  } else if (src[pos] === "$") {
    const math = matchInlineMath(rest, src[pos - 1]);
    match = math === null ? null : ([math] as unknown as RegExpExecArray);
    kind = "math";
  }
  if (!match) return false;

  if (!silent) {
    const token = state.push("gumply_raw_inline", "span", 0);
    token.content = match[0];
    token.info = kind;
  }
  state.pos += match[0].length;
  return true;
}

/**
 * Record each hard break's source style. Inline tokens carry their raw text,
 * so the n-th break token matches the n-th `  \n` / `\\\n` in it.
 */
function breakStyleRule(state: any): void {
  const sourceLines = (state.src as string).split("\n");
  for (const block of state.tokens as any[]) {
    if (block.type !== "inline" || !block.children) continue;
    softBreakSpaces(block, sourceLines);
    const breaks = (block.children as any[]).filter((t) => t.type === "hardbreak");
    if (breaks.length === 0) continue;
    const styles = [...(block.content as string).matchAll(/( {2,}|\\)\n/g)].map((m) =>
      m[1] === "\\" ? "backslash" : "spaces",
    );
    if (styles.length !== breaks.length) continue;
    breaks.forEach((token, index) => token.attrSet(BREAK_STYLE_ATTR, styles[index]));
  }
}

/**
 * #iatezw4m: a soft break (a single `\n` inside a paragraph) keeps the
 * whitespace around it, which markdown-it drops: one trailing space before
 * the newline, and the next line's indent. The indent is recorded twice:
 * relative to the block (`after`, for lines under a quote's `>`), and as the
 * source line's whole leading whitespace (`lead`), which a list item's
 * continuation line needs verbatim (`- item` + `  more`, Obsidian's
 * Shift+Enter). The n-th break token is the n-th newline outside code spans;
 * when they don't line up nothing is recorded and the break is written plainly.
 */
function softBreakSpaces(block: any, sourceLines: readonly string[]): void {
  const breaks = (block.children as any[]).filter((t) => t.type === "softbreak" || t.type === "hardbreak");
  if (!breaks.some((t) => t.type === "softbreak")) return;
  const content = block.content as string;
  // Newlines inside a code span aren't breaks (the span stays raw, see below).
  const inCode: Array<[number, number]> = [];
  for (const match of content.matchAll(/(`+)[\s\S]*?\1/g)) inCode.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
  const newlines = [...content.matchAll(/([ \t]*)\n([ \t]*)/g)].filter((match) => {
    const at = (match.index ?? 0) + match[1]!.length;
    return !inCode.some(([from, to]) => at > from && at < to);
  });
  if (newlines.length !== breaks.length) return;
  // Source line of each newline's next line (paragraph lines are contiguous).
  const allNewlines = [...content.matchAll(/\n/g)].map((match) => match.index ?? 0);
  const firstLine = Array.isArray(block.map) ? (block.map[0] as number) : null;
  breaks.forEach((token, index) => {
    if (token.type !== "softbreak") return;
    const match = newlines[index]!;
    const [, before = "", after = ""] = match;
    const at = (match.index ?? 0) + before.length;
    const lineIndex = firstLine === null ? null : firstLine + allNewlines.indexOf(at) + 1;
    const source = lineIndex === null ? undefined : sourceLines[lineIndex];
    const lead = source === undefined ? undefined : (/^[ \t]*/.exec(source)?.[0] ?? "");
    const next = content.slice(at + 1 + after.length, at + 1 + after.length + 1);
    // A line under a quote starts with `>`: its prefix is the block's, not raw.
    const usable = source !== undefined && lead !== undefined && !source.slice(lead.length).startsWith(">") && source.slice(lead.length).startsWith(next);
    // #ftx3awn7: a quote line's own prefix as written (`>> `, `> ` for a lazy
    // line of a nested quote), so markers are written back as read.
    const prefix = source !== undefined && source.slice(lead?.length ?? 0).startsWith(">") ? (/^[ \t>]*/.exec(source)?.[0] ?? "") : null;
    const quoted = prefix !== null && source!.slice(prefix.length).startsWith(next) ? prefix : null;
    token.attrSet(
      BREAK_SPACE_ATTR,
      JSON.stringify(usable ? [before, after, lead] : quoted !== null ? [before, after, "", quoted] : [before, after]),
    );
  });
}

/**
 * Keep HTML entities as typed (`&nbsp;`, `&copy;`): markdown-it decodes them
 * into the text, so an edit used to write a literal NBSP / ©. Backslash
 * escapes are kept the same way. Runs before
 * markdown-it joins `text_special` tokens back into plain text.
 */
function entityRule(state: any): void {
  for (const block of state.tokens as any[]) {
    if (block.type !== "inline" || !block.children) continue;
    for (const token of block.children as any[]) {
      if (token.type === "text_special" && token.info === "entity" && /^&[#\w]+;$/.test(token.markup)) {
        token.type = "gumply_raw_inline";
        token.content = token.markup;
        token.info = "entity";
      } else if (token.type === "text_special" && token.info === "escape" && /^\\[!-/:-@[-`{-~]$/.test(token.markup)) {
        // Only real escapes (a backslash before ASCII punctuation): markdown-it
        // also emits `\n` / `\U` here with the backslash kept, and those are
        // plain text already (shown and written as typed).
        // Every backslash escape is kept exactly as written (#628e927t, D37):
        // markdown-it drops the backslash, and the writer only re-escapes
        // what it thinks needs it, so `\$5`, `\,` (LaTeX spacing), `\[`,
        // `\*` and `\\` lost theirs on any save. An escaped `\=` was the
        // first case (#bg3cb83t): highlight pairing around it can't be
        // rebuilt from the text alone. The atom shows the character itself.
        token.type = "gumply_raw_inline";
        token.content = token.markup;
        token.info = "escape";
      }
    }
  }
}

/**
 * Escapes and entities in an image's alt text (#3zpgenmw, D37). markdown-it
 * turns `\|` or `&amp;` into a `text_special` token, and its `text_join` rule
 * makes those text again, but only at the top level: inside an image's own
 * children they stay `text_special`, and the alt renderer skips that type. So
 * `![A\|300](a.png)` read as alt "A300", and `![my\_photo](…)` (as Gumply
 * writes the caption "my_photo") as "myphoto". Here they become text, so the
 * alt has the character itself, as CommonMark says. The image's source is kept
 * as written elsewhere (`data-md-raw`), so an untouched image keeps its bytes.
 */
export function imageAltRule(state: any): void {
  const fix = (tokens: any[] | null | undefined): void => {
    for (const token of tokens ?? []) {
      if (token.type !== "image") continue;
      for (const child of token.children ?? []) {
        if (child.type === "text_special") child.type = "text";
      }
      fix(token.children);
    }
  };
  for (const block of state.tokens as any[]) {
    if (block.type === "inline") fix(block.children);
  }
}

/**
 * Tabs inside text (#ftx3awn7, D37): the editor's HTML parse collapses
 * whitespace, so `two⇥⇥tabs` came back as `two tabs`. Each tab becomes a raw
 * `tab` atom, written back as is and shown at a tab's width. Indentation is
 * structure, not text, so it never reaches here.
 */
function tabRule(state: any): void {
  for (const block of state.tokens as any[]) {
    if (block.type !== "inline" || !block.children) continue;
    if (!(block.children as any[]).some((token) => token.type === "text" && token.content.includes("\t"))) continue;
    const out: any[] = [];
    for (const token of block.children as any[]) {
      if (token.type !== "text" || !token.content.includes("\t")) {
        out.push(token);
        continue;
      }
      token.content.split(/(\t)/).forEach((part: string) => {
        if (part === "") return;
        if (part === "\t") {
          const tab = new state.Token("gumply_raw_inline", "", 0);
          tab.content = "\t";
          tab.info = "tab";
          out.push(tab);
        } else {
          const text = new state.Token("text", "", 0);
          text.content = part;
          out.push(text);
        }
      });
    }
    block.children = out;
  }
}

export const AUTOLINK_ATTR = "data-md-autolink";

export const IMAGE_RAW_ATTR = "data-md-raw";

/** #he3ed9uz: how a link was written, as JSON (see recordLinkSource). */
export const LINK_SOURCE_ATTR = "data-md-link";

/**
 * End of a `[label](dest "title")` / `![…](…)` whose destination markdown-it
 * refuses (`javascript:`, `vbscript:`, `file:`, non-image `data:`), or -1.
 * Such links used to degrade to text and be saved escaped (`!\[c\](…)`),
 * which changes the file and its meaning in other tools (#2ijnyid6).
 */
function blockedLinkEnd(state: any, isImage: boolean): number {
  const src: string = state.src;
  const max: number = state.posMax;
  const open = isImage ? state.pos + 1 : state.pos;
  if (src[open] !== "[") return -1;
  const labelEnd = state.md.helpers.parseLinkLabel(state, open, !isImage);
  if (labelEnd < 0 || src[labelEnd + 1] !== "(") return -1;
  let pos = labelEnd + 2;
  while (pos < max && /\s/.test(src[pos]!)) pos += 1;
  const dest = state.md.helpers.parseLinkDestination(src, pos, max);
  if (!dest.ok) return -1;
  if (state.md.validateLink(state.md.normalizeLink(dest.str))) return -1;
  pos = dest.pos;
  const afterDest = pos;
  while (pos < max && /\s/.test(src[pos]!)) pos += 1;
  const title = state.md.helpers.parseLinkTitle(src, pos, max);
  if (pos < max && pos !== afterDest && title.ok) {
    pos = title.pos;
    while (pos < max && /\s/.test(src[pos]!)) pos += 1;
  }
  return src[pos] === ")" ? pos + 1 : -1;
}

/**
 * Wrap markdown-it's `image` / `link` rules:
 * - a parsed image remembers its exact source (`![a](<my pic.png>)`), written
 *   back while src/alt/title are unchanged;
 * - a link/image with a refused scheme becomes an inert raw inline atom: shown
 *   as text, never live, written back verbatim.
 */
/**
 * #iatezw4m: a code span wrapped across lines (`` `x\ny` ``) would come back
 * joined (CommonMark turns its newline into a space). Keep it as an inert raw
 * atom holding its exact source; one-line spans stay normal code marks.
 */
function wrapCodeSpans(md: any): void {
  const rules = md.inline.ruler.__rules__ as Array<{ name: string; fn: any }>;
  const original = rules.find((rule) => rule.name === "backticks")?.fn;
  if (!original) return;
  md.inline.ruler.at("backticks", (state: any, silent: boolean) => {
    const start = state.pos;
    if (!original(state, silent)) return false;
    const source = state.src.slice(start, state.pos) as string;
    // The span is the last token (pending text before it is flushed first).
    if (!silent && source.includes("\n")) {
      const token = state.tokens[state.tokens.length - 1];
      if (token?.type === "code_inline") {
        token.type = "gumply_raw_inline";
        token.tag = "span";
        token.content = source;
        token.info = "code";
      }
    }
    return true;
  });
}

/**
 * #he3ed9uz (D37): a link remembers how its destination was written (the
 * part after the label: `(Files/a%20b.pdf "Title")`, `(<a b.pdf>)`, `[ref]`,
 * `[]` or nothing for a shortcut reference) and its label source, so an
 * untouched link is written back byte for byte (see editor/link.ts). A link
 * with an empty label (`[](x.pdf)`), or one whose href the link mark refuses
 * (`//host/x`, `obsidian://…`), would lose its markup: it becomes an inert raw
 * atom holding its source.
 */
function recordLinkSource(state: any, from: number, start: number, labelEnd: number): void {
  const tokens: any[] = state.tokens;
  let open = from;
  while (open < tokens.length && tokens[open].type !== "link_open") open += 1;
  const token = tokens[open];
  if (!token) return;
  const src: string = state.src;
  // No text to carry a mark, or an href the link mark refuses (`//host`,
  // `obsidian://…`, an empty one): it would come back as plain text.
  if (labelEnd === start + 1 || !editorAcceptsHref(String(token.attrGet("href") ?? ""))) {
    const raw = new state.Token("gumply_raw_inline", "span", 0);
    raw.content = src.slice(start, state.pos);
    raw.info = "inert";
    raw.level = token.level;
    tokens.splice(open, tokens.length - open, raw);
    return;
  }
  token.attrSet(
    LINK_SOURCE_ATTR,
    JSON.stringify({
      href: token.attrGet("href") ?? "",
      title: token.attrGet("title") ?? null,
      label: src.slice(start + 1, labelEnd),
      tail: src.slice(labelEnd + 1, state.pos),
    }),
  );
}

/**
 * #he3ed9uz: link reference definitions (`[r1]: Files/report.pdf`) produce no
 * token in markdown-it, so they vanished on save and the links using them came
 * back as text. Keep each one as a raw block (it still defines its label).
 */
function wrapReferenceRule(md: any): void {
  const rules = md.block.ruler.__rules__ as Array<{ name: string; fn: any }>;
  const original = rules.find((rule) => rule.name === "reference")?.fn;
  if (!original) return;
  md.block.ruler.at("reference", (state: any, startLine: number, endLine: number, silent: boolean) => {
    if (!original(state, startLine, endLine, silent)) return false;
    if (silent) return true;
    let last = state.line as number;
    while (last > startLine && state.isEmpty(last - 1)) last -= 1;
    const token = state.push("gumply_raw_block", "div", 0);
    token.block = true;
    token.map = [startLine, last];
    token.content = String(state.getLines(startLine, last, state.blkIndent, false));
    token.info = "reference";
    return true;
  });
}

function wrapLinkRules(md: any): void {
  const rules = md.inline.ruler.__rules__ as Array<{ name: string; fn: any }>;
  for (const name of ["image", "link"]) {
    const original = rules.find((rule) => rule.name === name)?.fn;
    if (!original) continue;
    const isImage = name === "image";
    md.inline.ruler.at(name, (state: any, silent: boolean) => {
      const start = state.pos;
      const before = state.tokens.length;
      // Label end, read before the rule runs (parseLinkLabel restores pos).
      const labelEnd = !isImage && state.src[start] === "[" ? state.md.helpers.parseLinkLabel(state, start, true) : -1;
      if (original(state, silent)) {
        if (!silent && isImage) {
          const token = state.tokens[state.tokens.length - 1];
          if (token?.type === "image") token.attrSet(IMAGE_RAW_ATTR, state.src.slice(start, state.pos));
        }
        if (!silent && !isImage && labelEnd > start) recordLinkSource(state, before, start, labelEnd);
        return true;
      }
      if (isImage ? state.src[start] !== "!" : state.src[start] !== "[") return false;
      const end = blockedLinkEnd(state, isImage);
      if (end < 0) return false;
      if (!silent) {
        const token = state.push("gumply_raw_inline", "span", 0);
        token.content = state.src.slice(start, end);
        token.info = "inert";
      }
      state.pos = end;
      return true;
    });
  }
}

const INSTALLED = Symbol.for("gumply.rawMarkdown");

const IMAGE_ALT = Symbol.for("gumply.imageAlt");

/**
 * #3zpgenmw: only the image alt fix, for the other Markdown renderers (page
 * embeds, board cards), so a caption reads the same everywhere. Idempotent.
 */
export function imageAltMarkdownPlugin(md: any): void {
  if (md[IMAGE_ALT]) return;
  md[IMAGE_ALT] = true;
  md.core.ruler.after("inline", "gumply_image_alt", imageAltRule);
}

export function rawMarkdownPlugin(md: any): void {
  if (md[INSTALLED]) return;
  md[INSTALLED] = true;

  // Recognise HTML so it can be captured below; it is never rendered as HTML.
  md.set({ html: true });

  md.core.ruler.after("block", "gumply_callouts", calloutRule);
  md.core.ruler.after("gumply_callouts", "gumply_raw_blocks", rawBlocksRule);
  md.core.ruler.after("gumply_raw_blocks", "gumply_markup", markupRule);
  md.core.ruler.after("gumply_markup", "gumply_list_source", listSourceRule);
  md.core.ruler.after("gumply_list_source", "gumply_block_joins", blockJoinRule);
  md.core.ruler.after("inline", "gumply_break_style", breakStyleRule);
  md.core.ruler.after("gumply_break_style", "gumply_block_source_text", blockSourceTextRule);
  md.core.ruler.after("gumply_break_style", "gumply_inline_images", inlineImageRule);
  if (!md[IMAGE_ALT]) md.core.ruler.after("gumply_inline_images", "gumply_image_alt", imageAltRule);
  md[IMAGE_ALT] = true;
  if (md.core.ruler.__find__("text_join") !== -1) {
    md.core.ruler.before("text_join", "gumply_entities", entityRule);
    md.core.ruler.after("text_join", "gumply_tabs", tabRule);
  } else {
    md.core.ruler.after("gumply_inline_images", "gumply_tabs", tabRule);
  }
  md.inline.ruler.before("link", "gumply_raw_inline", rawInlineRule);
  wrapLinkRules(md);
  wrapReferenceRule(md);
  wrapCodeSpans(md);

  // #54prcupx: a raw block written right under its previous sibling.
  const joinOf = (token: any) => {
    const join = token.attrGet?.(JOIN_ATTR);
    return join ? ` ${JOIN_ATTR}="${escapeAttr(join)}"` : "";
  };
  const block = (source: string, kind: string, token?: any) =>
    `<div ${RAW_BLOCK_ATTR}="${escapeAttr(source)}" data-raw-kind="${escapeAttr(kind)}"${token ? joinOf(token) : ""}></div>`;
  const inline = (source: string, kind: string) =>
    `<span ${RAW_INLINE_ATTR}="${escapeAttr(source)}" data-raw-kind="${escapeAttr(kind)}"></span>`;

  installCalloutRenderer(md);
  installImageBlockRenderer(md);
  md.renderer.rules.gumply_raw_block = (tokens: any[], index: number) =>
    block(tokens[index].content, tokens[index].info, tokens[index]);
  md.renderer.rules.gumply_raw_inline = (tokens: any[], index: number) =>
    inline(tokens[index].content, tokens[index].info);
  md.renderer.rules.html_block = (tokens: any[], index: number) =>
    block(String(tokens[index].content).replace(/\n+$/, ""), "html", tokens[index]);
  md.renderer.rules.html_inline = (tokens: any[], index: number) => {
    const content = String(tokens[index].content);
    // markdown-it-task-lists injects its checkbox as an html_inline token;
    // that one is ours, not vault HTML.
    if (/^<input class="task-list-item-checkbox"[^<>]*>$/.test(content)) return content;
    return inline(content, "html");
  };
  // `<https://x>` keeps its angle brackets on save (see editor/link.ts).
  const linkOpen =
    md.renderer.rules.link_open ??
    ((tokens: any[], index: number, options: any, _env: any, self: any) =>
      self.renderToken(tokens, index, options));
  md.renderer.rules.link_open = (tokens: any[], index: number, ...rest: any[]) => {
    if (tokens[index].markup === "autolink") tokens[index].attrSet(AUTOLINK_ATTR, "1");
    return linkOpen(tokens, index, ...rest);
  };

  // #iatezw4m: a single newline in a paragraph is a line break in the editor
  // (as in Obsidian, "Strict line breaks" off) and is written back as `\n`.
  md.renderer.rules.softbreak = (tokens: any[], index: number) => {
    const space = tokens[index].attrGet(BREAK_SPACE_ATTR);
    return `<br ${BREAK_STYLE_ATTR}="soft"${space ? ` ${BREAK_SPACE_ATTR}="${escapeAttr(space)}"` : ""}>`;
  };
  md.renderer.rules.hardbreak = (tokens: any[], index: number) => {
    const style = tokens[index].attrGet(BREAK_STYLE_ATTR);
    return style ? `<br ${BREAK_STYLE_ATTR}="${style}">` : "<br>";
  };
}
