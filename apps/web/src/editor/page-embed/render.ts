/**
 * Read-only rendering of a page preview (#5dpxwac4). One markdown-it pass
 * turns the embedded Markdown into HTML styled like the editor
 * (`.gumply-editor` typography): headings, lists, read-only task checkboxes,
 * tables, callouts (folded toggles start closed), code, images, `==marks==`,
 * `#tag` chips and `[[links]]`.
 *
 * Safety: `html: false`, so raw HTML in a page is shown as text, never run;
 * everything the renderer adds itself is escaped. The view then fixes image
 * sources (vault files only) and drops unsafe link targets.
 *
 * A page preview inside the preview becomes a placeholder the view fills in
 * (up to a depth); a board embed becomes a link card (never a live board).
 */
import { hasAttachmentExtension, isBoardTarget, readWebEmbed, webEmbedUrl, WIKILINK_INNER, WIKILINK_PART, WIKILINK_TARGET } from "@gumply/core";
import MarkdownIt from "markdown-it";
import { calloutStyle, defaultCalloutTitle } from "../callout/types.js";
import { parseColorTag } from "../color.js";
import { isImageLine } from "../image-blocks/markdown.js";
import { columnsMarkdownPlugin } from "../columns/markdown.js";
import { wikilinkMarkdownPlugin } from "../wikilink/markdown-plugin.js";
import { imageAltMarkdownPlugin } from "../raw-markdown/markdown-plugin.js";
import { parsePageEmbed } from "./markdown-plugin.js";
import { mathMarkdownPlugin } from "../../lib/math-markdown.js";
import { diagramMarkdownPlugin } from "../../lib/diagram-markdown.js";
import { spoilerMarkdownPlugin } from "../spoiler.js";

// markdown-it's types are an optional peer dependency (see the editor plugins).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const CALLOUT_START = /^ {0,3}>\s?\[!([^\]\s]+)\]([+-]?)[ \t]*(.*)$/;

/** `> [!type]± Title` and its `>` lines, rendered as the editor's callout. */
function calloutRule(md: Any) {
  return (state: Any, startLine: number, endLine: number, silent: boolean): boolean => {
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    const first = state.src.slice(state.bMarks[startLine] + state.tShift[startLine] - state.tShift[startLine], state.eMarks[startLine]);
    const match = CALLOUT_START.exec(first.trimStart());
    if (!match) return false;
    if (silent) return true;
    const body: string[] = [];
    let line = startLine + 1;
    for (; line < endLine; line += 1) {
      const text = state.src.slice(state.bMarks[line], state.eMarks[line]);
      const quoted = /^ {0,3}>\s?(.*)$/.exec(text);
      if (!quoted) break;
      body.push(quoted[1] ?? "");
    }
    const type = match[1] ?? "note";
    const fold = match[2] ?? "";
    const title = (match[3] ?? "").trim();
    // format v1.5: an exact-form gallery/carousel callout at the top level.
    const imageBlock =
      fold === "" && (type === "gallery" || type === "carousel") && state.parentType === "root" && body.every((bodyLine) => !bodyLine.trim() || isImageLine(bodyLine))
        ? type
        : null;
    const token = state.push("html_block", "", 0);
    token.map = [startLine, line];
    // A spoiler is a cosmetic hide: a preview shows it revealed, like export and print.
    const reveal = type === "spoiler";
    if (imageBlock) {
      const label = title ? ` data-image-block-label="${escapeHtml(title)}"` : "";
      // One paragraph per image line: consecutive `> ` image lines are one
      // Markdown paragraph, which would defeat the gallery/carousel layout.
      const images = body.filter((bodyLine) => bodyLine.trim()).join("\n\n");
      // The title is outside the layout container: as a child it would become a
      // flex item (carousel) or live in the first column only (gallery).
      const heading = title ? `<div class="md-image-block-title">${md.renderInline(title)}</div>\n` : "";
      token.content = `${heading}<div class="md-${imageBlock}"${label}>\n${md.render(images)}</div>\n`;
      state.line = line;
      return true;
    }
    token.content = [
      `<div class="callout${fold && !reveal ? " is-foldable" : ""}${fold === "-" && !reveal ? " is-closed" : ""}" data-callout="${escapeHtml(type)}" data-callout-style="${calloutStyle(type)}" data-fold="${fold}">`,
      `<span class="callout-icon" data-callout-icon="${escapeHtml(type)}" aria-hidden="true"></span>`,
      `<div class="callout-content"><div class="callout-title">${title ? md.renderInline(title) : escapeHtml(defaultCalloutTitle(type))}</div>`,
      `<div class="callout-body">${md.render(body.join("\n"))}</div></div>`,
      fold && !reveal ? `<button type="button" class="callout-fold" data-callout-fold aria-expanded="${fold === "-" ? "false" : "true"}"></button>` : "",
      "</div>\n",
    ].join("");
    state.line = line;
    return true;
  };
}

/** A page preview or board embed on its own line inside the preview. */
function nestedEmbedRule(state: Any, startLine: number, _endLine: number, silent: boolean): boolean {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const text = state.src.slice(state.bMarks[startLine] + state.tShift[startLine], state.eMarks[startLine]).trim();
  if (!text.startsWith("![[")) return false;
  const page = parsePageEmbed(text);
  // A board or a database view (D34) inside a preview: a card linking to it.
  const board = new RegExp(String.raw`^!\[\[(${WIKILINK_TARGET}+?\.(?:canvas|base))(?:#(${WIKILINK_PART}*))?(?:\|${WIKILINK_INNER}*)?\]\]$`, "i").exec(text);
  if (!page && !board) return false;
  if (silent) return true;
  const token = state.push("html_block", "", 0);
  token.map = [startLine, startLine + 1];
  if (page) {
    token.content = `<div class="page-embed-nested" data-target="${escapeHtml(page.target)}" data-part="${escapeHtml(page.part)}"></div>\n`;
  } else {
    const target = (board![1] ?? "").trim();
    const name = (target.split("/").pop() ?? target).replace(/\.(?:canvas|base)$/i, "");
    // A database view's name (`![[Tasks.base#Board]]`), for the HTML export's snapshot.
    const view = board![2]?.trim() ? ` data-view="${escapeHtml(board![2].trim())}"` : "";
    token.content = `<div class="page-embed-board-card"${view}><span class="page-embed-board-icon" aria-hidden="true"></span><wiki-link data-wikilink-title="${escapeHtml(target)}" data-wikilink-alias="${escapeHtml(name)}">${escapeHtml(name)}</wiki-link></div>\n`;
  }
  state.line = startLine + 1;
  return true;
}

/**
 * A web embed in a preview, the HTML export and print (§3.4/§3.6): a link
 * card, never a frame. The site is never fetched.
 */
function webEmbedCardRule(state: Any, startLine: number, endLine: number, silent: boolean): boolean {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  // A following text line belongs to the same type-6 html_block; not ours.
  if (startLine + 1 < endLine && !state.isEmpty(startLine + 1)) return false;
  const line = state.src.slice(state.bMarks[startLine] + state.tShift[startLine], state.eMarks[startLine]);
  const embed = readWebEmbed(line, state.parentType);
  if (!embed) return false;
  if (silent) return true;
  const address = webEmbedUrl(embed.src);
  const host = address instanceof URL ? address.hostname : embed.src;
  const token = state.push("html_block", "", 0);
  token.map = [startLine, startLine + 1];
  // Only http(s) becomes a link; a `javascript:` src stays text (html: false
  // does not cover our own raw html_block, so this check is ours).
  let href: string | null = null;
  try {
    const parsed = new URL(embed.src);
    href = parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    href = null;
  }
  token.content = href
    ? `<p class="web-embed">🌐 <a href="${escapeHtml(href)}">${escapeHtml(host)}</a></p>\n`
    : `<p class="web-embed">🌐 ${escapeHtml(embed.src)}</p>\n`;
  state.line = startLine + 1;
  return true;
}

/** `- [ ]` / `- [x]` items: the editor's task list markup, checkboxes read-only. */
function taskListRule(state: Any): void {
  const tokens = state.tokens;
  for (let index = 0; index < tokens.length; index += 1) {
    const item = tokens[index];
    if (item.type !== "list_item_open") continue;
    const inline = tokens[index + 2];
    if (tokens[index + 1]?.type !== "paragraph_open" || inline?.type !== "inline") continue;
    // `- [ ] ` with nothing after it is an (empty) task too, as in Obsidian.
    const match = /^\[([ xX])\](?:\s+|$)/.exec(inline.content);
    if (!match) continue;
    const checked = match[1] !== " ";
    item.attrSet("data-checked", String(checked));
    item.attrSet("data-type", "taskItem");
    // The list that holds it is a task list.
    for (let back = index - 1; back >= 0; back -= 1) {
      const open = tokens[back];
      if ((open.type === "bullet_list_open" || open.type === "ordered_list_open") && open.level === item.level - 1) {
        open.attrSet("data-type", "taskList");
        break;
      }
    }
    const first = inline.children?.[0];
    if (first?.type === "text") first.content = first.content.replace(/^\[[ xX]\](?:\s+|$)/, "");
    const markup = `<label contenteditable="false"><input type="checkbox" disabled${checked ? " checked" : ""}><span></span></label><div>`;
    if (tokens[index + 1].hidden) {
      // Tight list: no <p>, so the box goes in front of the text.
      const box = new state.Token("html_inline", "", 0);
      box.content = markup;
      inline.children = [box, ...(inline.children ?? [])];
    } else {
      // Loose list: the item's paragraphs render as <p>, and a <div> opened
      // inside a <p> would split it (checkbox and text on separate lines).
      // Open the content div before the first paragraph instead.
      const box = new state.Token("html_block", "", 0);
      box.content = markup;
      tokens.splice(index + 1, 0, box);
    }
    // The content div holds the whole item, nested lists too (as in the editor).
    for (let close = index + 1; close < tokens.length; close += 1) {
      const token = tokens[close];
      if (token.type === "list_item_close" && token.level === item.level) {
        const end = new state.Token("html_block", "", 0);
        end.content = "</div>";
        tokens.splice(close, 0, end);
        break;
      }
    }
  }
}

/** `==marks==` and `#tag` chips in escaped text. */
function decorate(text: string): string {
  return escapeHtml(text)
    .replace(/==([^=\n]+)==/g, "<mark>$1</mark>")
    .replace(/(^|[\s([{"'])#([\p{L}\p{N}][\p{L}\p{N}_/-]*)/gu, (match: string, before: string, tag: string) =>
      // Obsidian's rule (#9bx3aznb): `#2024` alone isn't a tag.
      /\D/.test(tag) ? `${before}<span class="tag-chip" data-tag="${tag}">#${tag}</span>` : match,
    );
}

/**
 * A colour tag the editor understands (#h368c8ni): the opening tag, a closing
 * tag, or a piece of text between them. markdown-it has `html: false`, so a
 * tag arrives as literal text and may share a token with the words around it
 * — or sit in another token entirely (a span around a link or a wikilink).
 */
interface ColourPiece {
  kind: "text" | "open" | "close" | "token";
  text?: string;
  raw?: string;
  color?: NonNullable<ReturnType<typeof parseColorTag>>;
  name?: string;
  token?: Any;
  paired?: boolean;
}

const CLOSING_COLOUR_TAG = /^<\/(span|mark|font)\s*>$/i;

/** Split a text token into literal text and the colour tags in it. */
function splitColourTags(content: string): ColourPiece[] {
  const pieces: ColourPiece[] = [];
  const pushText = (text: string) => {
    if (text) pieces.push({ kind: "text", text });
  };
  let last = 0;
  for (const match of content.matchAll(/<[^<>]*>/g)) {
    pushText(content.slice(last, match.index));
    const raw = match[0];
    const color = parseColorTag(raw);
    const closing = CLOSING_COLOUR_TAG.exec(raw);
    if (color) pieces.push({ kind: "open", raw, color, name: color.tag });
    else if (closing) pieces.push({ kind: "close", raw, name: closing[1]!.toLowerCase() });
    else pushText(raw);
    last = (match.index ?? 0) + raw.length;
  }
  pushText(content.slice(last));
  return pieces;
}

/** The inline tokens between an open and its close don't cross a link or other markup. */
function balancedColour(parts: ColourPiece[], from: number, to: number): boolean {
  let depth = 0;
  for (let index = from + 1; index < to; index += 1) {
    const part = parts[index];
    if (part?.kind !== "token") continue;
    depth += part.token.nesting ?? 0;
    if (depth < 0) return false;
  }
  return depth === 0;
}

/** Pair colour tags across the whole inline run, as the editor does. */
function pairColourTags(parts: ColourPiece[]): void {
  const stack: number[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (part.kind === "open") {
      stack.push(index);
      continue;
    }
    if (part.kind !== "close") continue;
    let at = stack.length - 1;
    while (at >= 0 && parts[stack[at]!]!.name !== part.name) at -= 1;
    if (at < 0) continue;
    const open = stack[at]!;
    stack.length = at;
    if (!balancedColour(parts, open, index)) continue;
    parts[open]!.paired = true;
    part.paired = true;
  }
}

/**
 * `#tags` as chips, `==text==` as marks and colour tags as colours, in text
 * only (never in code). A colour span may wrap a link or other markup; the
 * value is re-checked, never copied as markup. Anything unpaired or unknown
 * stays text, as before (`html: false`).
 */
function textDecorations(state: Any): void {
  for (const block of state.tokens) {
    if (block.type !== "inline" || !block.children) continue;
    const parts: ColourPiece[] = [];
    for (const child of block.children) {
      if (child.type === "text") parts.push(...splitColourTags(String(child.content)));
      else parts.push({ kind: "token", token: child });
    }
    pairColourTags(parts);
    const out: Any[] = [];
    const pushHtml = (content: string) => {
      if (!content) return;
      const token = new state.Token("html_inline", "", 0);
      token.content = content;
      out.push(token);
    };
    // Plain text and tags that aren't paired colour spans stay one run, so
    // `==` and `#` decorations still work across a literal `<…>`.
    let run = "";
    const flush = () => {
      if (!run) return;
      pushHtml(decorate(run));
      run = "";
    };
    for (const part of parts) {
      if (part.kind === "token") {
        flush();
        out.push(part.token);
      } else if (part.kind === "open" && part.paired && part.color) {
        flush();
        const style = part.color.kind === "text" ? `color: ${part.color.value}` : `background-color: ${part.color.value}`;
        pushHtml(`<span class="${part.color.kind === "text" ? "md-color" : "md-bg-color"}" style="${escapeHtml(style)}">`);
      } else if (part.kind === "close" && part.paired) {
        flush();
        pushHtml("</span>");
      } else {
        run += part.kind === "text" ? part.text! : (part.raw ?? "");
      }
    }
    flush();
    block.children = out;
  }
}

/** Obsidian block ids (` ^abc123` at a line's end, or alone on a line) aren't shown. */
export function stripBlockIds(markdown: string): string {
  let fence: string | null = null;
  return markdown
    .split("\n")
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence) {
        if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
        return line;
      }
      if (marker) {
        fence = marker;
        return line;
      }
      if (/^\s*\^[A-Za-z0-9-]+\s*$/.test(line)) return "";
      return line.replace(/\s+\^[A-Za-z0-9-]+\s*$/, "");
    })
    .join("\n");
}

function createRenderer(): Any {
  const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
  wikilinkMarkdownPlugin(md as Any);
  // format v1.5: a preview and the HTML export show a spoiler revealed (no script to reveal it).
  spoilerMarkdownPlugin(md as Any);
  const markOpen = (tokens: Any[], index: number, options: Any) =>
    tokens[index]?.meta === "spoiler" ? '<span class="md-spoiler md-spoiler-open">' : null;
  md.renderer.rules.mark_open = (tokens: Any[], index: number, options: Any, _env: Any, self: Any) =>
    markOpen(tokens, index, options) ?? self.renderToken(tokens, index, options);
  md.renderer.rules.mark_close = (tokens: Any[], index: number, options: Any, _env: Any, self: Any) =>
    tokens[index]?.meta === "spoiler" ? "</span>" : self.renderToken(tokens, index, options);
  // #3zpgenmw: `\|`, `\_`, `&amp;` stay in an image's alt, as in the editor.
  imageAltMarkdownPlugin(md as Any);
  md.block.ruler.before("blockquote", "callout", calloutRule(md), { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.block.ruler.before("paragraph", "nested_embed", nestedEmbedRule);
  md.block.ruler.before("html_block", "web_embed_card", webEmbedCardRule);
  md.core.ruler.push("task_list", taskListRule);
  md.core.ruler.push("text_decorations", textDecorations);
  // F1: math placeholders, typeset by the view (hydrateMath) with the editor's own detection rules.
  mathMarkdownPlugin(md as Any);
  // F2: ```mermaid fences become diagram placeholders (drawn by hydrateDiagrams).
  diagramMarkdownPlugin(md as Any);
  // spec/columns: a preview shows columns as the editor does (same classes; widths as flex shares).
  columnsMarkdownPlugin(md as Any);
  md.renderer.rules.gumply_columns_open = () => '<div class="md-columns">\n';
  md.renderer.rules.gumply_column_open = (tokens: Any[], index: number) => {
    // The column's share of the row (bare columns split what the set widths leave).
    const width = Number(tokens[index].meta?.width);
    const share = Math.round(Number(tokens[index].meta?.share) * 100) / 100;
    return `<div class="md-column"${width > 0 || share > 0 ? ` style="flex: ${share > 0 ? share : width} 1 0"` : ""}>\n`;
  };
  // Code keeps its language for the highlighter; content is escaped by markdown-it.
  return md;
}

let renderer: Any = null;

/** HTML for an embedded part of a page (see the module comment). */
export function renderEmbeddedMarkdown(markdown: string): string {
  renderer ??= createRenderer();
  return renderer.render(stripBlockIds(markdown));
}

/** Attachment-looking names the wikilink plugin renders as images or files. */
export function isAttachmentName(name: string): boolean {
  return hasAttachmentExtension(name) && !isBoardTarget(name);
}
