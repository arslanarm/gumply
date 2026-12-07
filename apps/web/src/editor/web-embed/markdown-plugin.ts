/**
 * markdown-it rule for web embeds (format v1.7, D51, spec/web-embeds §1.1).
 *
 * A raw `<iframe …></iframe>` line at the page's top level or directly in a
 * column becomes a `web_embed` token before the generic `html_block` rule sees
 * it. Every other iframe line (nested, `srcdoc`, two elements) stays a raw HTML
 * block, byte for byte.
 *
 * markdown-it's types are an optional peer dep of tiptap-markdown, hence `any`.
 */
import { webEmbedFromMarkdown } from "./markdown.js";

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function blockRule(state: any, startLine: number, endLine: number, silent: boolean): boolean {
  // Indented 4+ is a code block.
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  // `iframe` is a type-6 HTML block name: the next line belongs to the same
  // html_block up to a blank line. Only an element alone on its line is ours.
  if (startLine + 1 < endLine && !state.isEmpty(startLine + 1)) return false;
  const start = state.bMarks[startLine] + state.tShift[startLine];
  const end = state.eMarks[startLine];
  const attrs = webEmbedFromMarkdown(state.src.slice(start, end), state.parentType);
  if (!attrs) return false;
  if (silent) return true;
  const token = state.push("web_embed", "web-embed", 0);
  token.meta = attrs;
  token.map = [startLine, startLine + 1];
  token.block = true;
  state.line = startLine + 1;
  return true;
}

export function webEmbedMarkdownPlugin(md: any): void {
  md.block.ruler.before("html_block", "web_embed", blockRule);
  md.renderer.rules.web_embed = (tokens: any[], index: number): string => {
    const attrs = tokens[index]?.meta as ReturnType<typeof webEmbedFromMarkdown>;
    if (!attrs) return "";
    const source = attrs.source === null ? "" : ` data-source="${escapeHtml(attrs.source)}"`;
    return `<web-embed data-src="${escapeHtml(attrs.src)}" data-height="${attrs.height}"${source}></web-embed>\n`;
  };
}
