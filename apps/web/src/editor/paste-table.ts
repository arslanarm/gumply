/**
 * Pasted HTML tables (web pages, Google Sheets, Notion) become a GFM table
 * block, the same raw table block a pasted Markdown table becomes (#y5iqswjf).
 * Without this the schema has no table node and ProseMirror flattened the
 * cells into one line ("AB12").
 *
 * - Header: the first row (whether or not it uses `<th>`).
 * - Inline formatting in cells is kept as Markdown: bold, italic, strike,
 *   code, links. `|` is escaped, line breaks become spaces.
 * - Merged cells fall back to plain cells: a `colspan` cell is followed by
 *   empty cells, a `rowspan` cell's later rows get an empty cell.
 */
import { RAW_BLOCK_ATTR } from "./raw-markdown/markdown-plugin.js";
import { escapeMarkdownText } from "./raw-markdown/text.js";

/** Escape what would break a table cell or turn into Markdown syntax. */
function escapeCell(text: string): string {
  return escapeMarkdownText(text, false).replace(/\|/g, "\\|");
}

/** Inline Markdown for a cell's contents (a small, safe subset). */
export function cellMarkdown(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return escapeCell(node.textContent ?? "");
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const element = node as HTMLElement;
  const tag = element.tagName.toLowerCase();
  if (tag === "br") return " ";
  if (tag === "style" || tag === "script") return "";
  const inner = Array.from(element.childNodes).map(cellMarkdown).join("");
  const wrap = (mark: string) => {
    const trimmed = inner.trim();
    if (!trimmed) return inner;
    const lead = inner.slice(0, inner.length - inner.trimStart().length);
    const tail = inner.slice(inner.trimEnd().length);
    return `${lead}${mark}${trimmed}${mark}${tail}`;
  };
  const style = element.getAttribute("style") ?? "";
  if (tag === "b" || tag === "strong" || /font-weight:\s*(bold|[6-9]00)/.test(style)) return wrap("**");
  if (tag === "i" || tag === "em" || /font-style:\s*italic/.test(style)) return wrap("*");
  if (tag === "s" || tag === "del" || tag === "strike" || /line-through/.test(style)) return wrap("~~");
  if (tag === "code") {
    const text = (element.textContent ?? "").replace(/\|/g, "\\|");
    return text ? `\`${text}\`` : "";
  }
  if (tag === "a") {
    const href = element.getAttribute("href") ?? "";
    if (/^(https?:|mailto:)/i.test(href) && inner.trim()) {
      return `[${inner.trim()}](${href.replace(/[()\s|]/g, encodeURIComponent)})`;
    }
    return inner;
  }
  return inner;
}

function cellText(cell: HTMLTableCellElement): string {
  return cellMarkdown(cell).replace(/\s+/g, " ").trim();
}

/** Rows of cell Markdown, merged cells expanded into plain cells. */
export function tableRows(table: HTMLTableElement): string[][] {
  const rows: string[][] = [];
  const carried: Array<number> = []; // remaining rowspan per column
  for (const row of Array.from(table.rows)) {
    const out: string[] = [];
    let column = 0;
    const take = () => {
      while ((carried[column] ?? 0) > 0) {
        carried[column] = (carried[column] ?? 0) - 1;
        out.push("");
        column += 1;
      }
    };
    for (const cell of Array.from(row.cells)) {
      take();
      const span = Math.max(1, Math.min(50, cell.colSpan || 1));
      const rowSpan = Math.max(1, Math.min(500, cell.rowSpan || 1));
      out.push(cellText(cell));
      for (let i = 1; i < span; i += 1) out.push("");
      for (let i = 0; i < span; i += 1) {
        if (rowSpan > 1) carried[column + i] = rowSpan - 1;
      }
      column += span;
    }
    take();
    rows.push(out);
  }
  return rows.filter((row) => row.length > 0);
}

/** GFM Markdown for rows (first row is the header). */
export function rowsToMarkdown(rows: readonly string[][]): string {
  const width = Math.max(1, ...rows.map((row) => row.length));
  const pad = (row: readonly string[]) =>
    Array.from({ length: width }, (_, index) => row[index] ?? "");
  const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  const [header = [], ...body] = rows;
  return [
    line(pad(header)),
    `|${Array.from({ length: width }, () => "---").join("|")}|`,
    ...body.map((row) => line(pad(row))),
  ].join("\n");
}

/**
 * `<p><img></p>` → `<img>` (#symxj285). The image is a block node here, so
 * ProseMirror lifted it out of the paragraph and left an empty one behind
 * (a visible gap, saved as an extra blank line).
 */
function unwrapImageParagraphs(doc: Document): void {
  for (const paragraph of Array.from(doc.querySelectorAll("p"))) {
    const elements = Array.from(paragraph.children);
    const onlyImages =
      elements.length > 0 &&
      elements.every((child) => child.tagName === "IMG" || child.tagName === "BR") &&
      elements.some((child) => child.tagName === "IMG") &&
      (paragraph.textContent ?? "").trim() === "";
    if (onlyImages && elements.filter((child) => child.tagName === "IMG").length === 1) {
      paragraph.replaceWith(...elements.filter((child) => child.tagName === "IMG"));
    } else {
      // Images that share a paragraph with text (or other images) stay
      // inline, where they were (#2rmk983y).
      for (const image of Array.from(paragraph.querySelectorAll("img"))) {
        image.setAttribute("data-inline-image", "1");
      }
    }
  }
}

/** Word's `<o:p>` wrappers and `<![if …]>` conditional comments carry no text. */
function stripWordArtifacts(inner: string): string {
  return inner
    .replace(/<o:p\b[^>]*>[\s\S]*?<\/o:p>/gi, "")
    .replace(/<o:p\b[^>]*\/?>/gi, "")
    .replace(/<!\[[^\]]*\]>/g, "")
    .trim();
}

/** The leading marker span of a Word list item (the bullet or number and its spacing). */
function splitLeadingMarker(inner: string): { marker: string; rest: string } | null {
  let text = inner.replace(/^\s+/, "");
  text = text.replace(/^(?:<!--[\s\S]*?-->|<!\[[^\]]*\]>|\s)+/g, "");
  if (!/^<span\b/i.test(text)) return null;
  const tags = /<span\b[^>]*>|<\/span>/gi;
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = tags.exec(text))) {
    depth += match[0].slice(0, 2) === "</" ? -1 : 1;
    if (depth === 0) {
      const marker = text
        .slice(0, tags.lastIndex)
        .replace(/<[^>]*>/g, "")
        .replace(/&nbsp;/gi, " ")
        .replace(/\s+/g, "");
      return { marker, rest: text.slice(tags.lastIndex) };
    }
  }
  return null;
}

/** `1.` / `a.` / `i.` are an ordered list; a bullet glyph is not. */
function isOrderedMarker(marker: string): boolean {
  return /^(?:\d{1,3}|[a-zA-Z]|[ivxlcdmIVXLCDM]{1,5})[.)]$/.test(marker);
}

/**
 * #t5pdaztb: Word (and Docs) paste their own paragraph classes: `MsoTitle` for a
 * title, and `mso-list` on each list item with the bullet or number in a leading
 * span. ProseMirror knows nothing of them, so the title landed as a paragraph and
 * each item kept a literal "·". Turn them into an `<h1>`, `<ul>` or `<ol>` before
 * the editor parses the HTML. HTML without those markers is returned untouched.
 */
export function wordHtmlToBlocks(html: string): string {
  if (!/mso-list\s*:/i.test(html) && !/MsoTitle/i.test(html)) return html;
  const out: string[] = [];
  // One open list per nesting level (Word's `level2`, `level3`…): `<ul>`s inside
  // the previous level's last `<li>`. Each list remembers its open `<li>`, because
  // a parent item stays open around a nested list.
  const stack: Array<{ ordered: boolean; level: number; itemOpen: boolean }> = [];
  const closeList = () => {
    const top = stack.pop();
    if (!top) return;
    if (top.itemOpen) out.push("</li>");
    out.push(`</${top.ordered ? "ol" : "ul"}>`);
  };
  const closeLists = () => {
    while (stack.length > 0) closeList();
  };
  const openList = (ordered: boolean, level: number) => {
    stack.push({ ordered, level, itemOpen: false });
    out.push(`<${ordered ? "ol" : "ul"}>`);
  };
  const openItem = (body: string) => {
    const top = stack[stack.length - 1]!;
    top.itemOpen = true;
    out.push(`<li>${body}`);
  };

  const paragraphs = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = paragraphs.exec(html))) {
    const gap = html.slice(last, match.index);
    // Content between list items (a table, image, heading…) must come after the
    // list, not before it: close the list before such a gap.
    if (stack.length > 0 && gap.trim() !== "") closeLists();
    out.push(gap);
    last = paragraphs.lastIndex;
    const attrs = match[1] ?? "";
    const inner = match[2] ?? "";
    if (/mso-list\s*:/i.test(attrs)) {
      const split = splitLeadingMarker(inner);
      const ordered = split !== null && isOrderedMarker(split.marker);
      const level = Math.max(1, Math.min(9, Number(/level(\d+)/i.exec(attrs)?.[1] ?? 1)));
      const body = stripWordArtifacts(split ? split.rest : inner);
      const top = stack[stack.length - 1];
      if (!top) {
        openList(ordered, level);
      } else if (level > top.level) {
        // A nested list opens inside the current item, which stays open.
        openList(ordered, level);
      } else {
        while (stack.length > 0 && stack[stack.length - 1]!.level > level) closeList();
        const current = stack[stack.length - 1];
        if (!current) openList(ordered, level);
        else if (current.level < level) openList(ordered, level); // a skipped depth
        else if (current.ordered !== ordered) {
          // A bulleted run then a numbered one is two lists, not one.
          closeList();
          openList(ordered, level);
        } else if (current.itemOpen) {
          out.push("</li>");
          current.itemOpen = false;
        }
      }
      openItem(body);
    } else {
      closeLists();
      out.push(/MsoTitle/i.test(attrs) ? `<h1>${stripWordArtifacts(inner)}</h1>` : `<p>${stripWordArtifacts(inner)}</p>`);
    }
  }
  const tail = html.slice(last);
  closeLists();
  out.push(tail);
  return out.join("");
}

/**
 * Google Docs' clipboard HTML styles headings as paragraphs: its Title is a
 * 26pt span, Heading 1 20pt, Heading 2 16pt and Heading 3 14pt (real
 * `<h1>`–`<h3>` with an `id="h.…"` sometimes instead, which need no change).
 * When the paste has a Title, the map shifts down by one (Title→h1, Docs
 * Heading 1→h2) so the hierarchy stays under the Title; without a Title the
 * usual levels apply (Docs Heading 1→h1). A real `<h1>` is always left as h1,
 * so a Doc that sends one keeps it whatever the map says.
 *
 * Only a paragraph whose every text span has that one size becomes a heading:
 * one 20pt word inside a paragraph stays body text. The body is the size with
 * the most text (a 14pt body with a short caption stays body; headings are
 * short), so it never becomes a heading. A lone heading (and Title + Heading 1
 * alone) has no body candidate and still converts. Paragraphs inside a list
 * item are left alone (a `<li><p>` must not become `<li><h4>`). Docs' empty `<p>` holding a
 * single space between blocks would save as a blank paragraph, so drop it.
 *
 * One pass over the HTML: list depth is counted as the `<li>`/`<p>` tokens are
 * walked, so a 100-page paste is linear, not quadratic.
 */
const GOOGLE_DOCS_TITLE_PT: Record<string, number> = { "26": 1, "20": 2, "16": 3, "14": 4 };
const GOOGLE_DOCS_PT: Record<string, number> = { "20": 1, "16": 2, "14": 3 };

/** The one font size every text span in `inner` shares, when they all do. */
function paragraphSize(inner: string): string | null {
  let size: string | null = null;
  let text = false;
  let uniform = true;
  for (const match of inner.matchAll(/<span\b([^>]*)>([\s\S]*?)<\/span>/gi)) {
    const content = (match[2] ?? "").replace(/<[^>]*>/g, "").replace(/&nbsp;/gi, " ").trim();
    if (!content) continue;
    text = true;
    const found = /font-size\s*:\s*(\d+(?:\.\d+)?)pt/i.exec(match[1] ?? "")?.[1] ?? null;
    if (found === null) uniform = false;
    else if (size === null) size = found;
    else if (size !== found) uniform = false;
  }
  // Text outside a span has no size of its own: the paragraph isn't uniformly styled.
  const outside = inner.replace(/<span\b[^>]*>[\s\S]*?<\/span>/gi, "").replace(/<[^>]*>/g, "").replace(/&nbsp;/gi, " ").trim();
  if (outside) uniform = false;
  return text && uniform ? size : null;
}

interface DocsParagraph {
  index: number;
  end: number;
  attrs: string;
  inner: string;
  inList: boolean;
  size: string | null;
}

/**
 * #h5s68fvz: Google Docs lists, nested as they are in the document.
 *
 * Docs writes every item of a list in one flat `<ul>`/`<ol>` (or lists side by side)
 * with its depth in `aria-level`, and wraps each item's text in a `<p>`. Pasted as is,
 * every item landed at the top level, and the `<p>`s made the list loose (a blank line
 * between items). The items are put back under the item above them at their level,
 * each keeping its own list type, and the `<p>` is unwrapped.
 */
export function googleDocsListsNested(html: string): string {
  if (!/docs-internal-guid/i.test(html) || !/aria-level/i.test(html)) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const outermost = Array.from(doc.querySelectorAll("ul, ol")).filter((list) => !list.parentElement?.closest("ul, ol"));
  // Lists right after one another are one run: Docs starts a new list where the type changes.
  const runs: Element[][] = [];
  for (const list of outermost) {
    const run = runs[runs.length - 1];
    if (run && run[run.length - 1]!.nextElementSibling === list) run.push(list);
    else runs.push([list]);
  }
  for (const run of runs) {
    const outer = run[0]!;
    const items = run.flatMap((list) => Array.from(list.querySelectorAll("li")));
    if (!items.some((item) => item.hasAttribute("aria-level"))) continue;
    const entries = items.map((item) => {
      const level = Number(item.getAttribute("aria-level"));
      const tag = (item.parentElement?.tagName.toLowerCase() === "ol" ? "ol" : "ul") as "ul" | "ol";
      return { item, tag, level: Number.isInteger(level) && level > 0 ? level : 1 };
    });
    const root = doc.createElement(entries[0]!.tag);
    if (outer.tagName.toLowerCase() === root.tagName.toLowerCase() && outer.hasAttribute("start")) root.setAttribute("start", outer.getAttribute("start")!);
    outer.replaceWith(root);
    for (const list of run.slice(1)) list.remove();
    const stack: Array<{ level: number; list: HTMLElement; last: HTMLElement | null }> = [{ level: 1, list: root, last: null }];
    for (const { item, tag, level } of entries) {
      while (stack.length > 1 && stack[stack.length - 1]!.level > level) stack.pop();
      while (stack[stack.length - 1]!.level < level) {
        const top = stack[stack.length - 1]!;
        if (!top.last) {
          top.last = doc.createElement("li");
          top.list.append(top.last);
        }
        const list = doc.createElement(tag);
        top.last.append(list);
        stack.push({ level: top.level + 1, list, last: null });
      }
      const top = stack[stack.length - 1]!;
      if (top.list.tagName.toLowerCase() !== tag) {
        // Another list type at the same level is another list.
        const list = doc.createElement(tag);
        top.list.after(list);
        top.list = list;
        top.last = null;
      }
      const copy = doc.createElement("li");
      for (const attribute of ["style", "dir"]) if (item.hasAttribute(attribute)) copy.setAttribute(attribute, item.getAttribute(attribute)!);
      // Only the item's own text: its nested lists are items of their own above.
      for (const child of Array.from(item.childNodes)) {
        if (child.nodeType === Node.ELEMENT_NODE && /^(ul|ol)$/i.test((child as Element).tagName)) continue;
        if (child.nodeType === Node.ELEMENT_NODE && (child as Element).tagName.toLowerCase() === "p") copy.append(...Array.from(child.childNodes));
        else copy.append(child);
      }
      top.list.append(copy);
      top.last = copy;
    }
  }
  return doc.body.innerHTML;
}

export function googleDocsHtmlToBlocks(html: string): string {
  // Only Docs' own HTML: its paste marker, or the Title style (26pt) it alone writes.
  const docs = /docs-internal-guid/i.test(html) || /font-size:\s*26pt/i.test(html);
  if (!docs) return html;

  // One walk: `<li>`/`</li>` keep the list depth, `<p>` records the paragraph.
  const paragraphs: DocsParagraph[] = [];
  let listDepth = 0;
  for (const match of html.matchAll(/<(\/?)li\b[^>]*>|<p\b([^>]*)>([\s\S]*?)<\/p>/gi)) {
    if (match[1] !== undefined) {
      listDepth = match[1] ? Math.max(0, listDepth - 1) : listDepth + 1;
      continue;
    }
    const inner = match[3] ?? "";
    paragraphs.push({
      index: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      attrs: match[2] ?? "",
      inner,
      inList: listDepth > 0,
      size: listDepth > 0 ? null : paragraphSize(inner),
    });
  }

  // The body is the size with the most text (headings are short, body is long).
  // A heading size used by a single paragraph is a lone heading, not a body.
  const stats = new Map<string, { chars: number; paragraphs: number }>();
  for (const paragraph of paragraphs) {
    if (!paragraph.size) continue;
    const chars = paragraph.inner.replace(/<[^>]*>/g, "").replace(/&nbsp;/gi, " ").trim().length;
    const current = stats.get(paragraph.size) ?? { chars: 0, paragraphs: 0 };
    stats.set(paragraph.size, { chars: current.chars + chars, paragraphs: current.paragraphs + 1 });
  }
  // Candidates for the body: a size the heading table doesn't name, or a heading
  // size used by at least two paragraphs (a 14pt body). A lone heading has no
  // candidate, so it still converts; Title + Heading 1 alone is all headings.
  // Edge: two H1s around one short caption can make the heading size the body.
  const candidates = [...stats].filter(
    ([size, info]) => !(size in GOOGLE_DOCS_TITLE_PT) || info.paragraphs > 1,
  );
  let bodySize: string | null = null;
  let most = -1;
  for (const [size, info] of candidates) {
    if (info.chars > most || (info.chars === most && bodySize !== null && Number(size) < Number(bodySize))) {
      bodySize = size;
      most = info.chars;
    }
  }

  // A Title shifts every heading down one level; without one, Docs Heading 1 is h1.
  const hasTitle = paragraphs.some((paragraph) => !paragraph.inList && paragraph.size === "26");
  const levels = hasTitle ? GOOGLE_DOCS_TITLE_PT : GOOGLE_DOCS_PT;

  let out = "";
  let last = 0;
  for (const paragraph of paragraphs) {
    out += html.slice(last, paragraph.index);
    last = paragraph.end;
    const level = paragraph.size && paragraph.size !== bodySize ? levels[paragraph.size] : undefined;
    if (level) {
      out += `<h${level}>${paragraph.inner}</h${level}>`;
      continue;
    }
    const text = paragraph.inner.replace(/<[^>]*>/g, "").replace(/&nbsp;/gi, " ").trim();
    if (!paragraph.inList && text === "" && !/<(?:img|table|br)\b/i.test(paragraph.inner)) continue;
    out += `<p${paragraph.attrs}>${paragraph.inner}</p>`;
  }
  out += html.slice(last);
  return out;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * `transformPastedHTML`: replace every top-level `<table>` with an editable
 * table built from its GFM Markdown (#7witbbun), and unwrap image-only
 * paragraphs. `renderMarkdown` is the editor's own Markdown → HTML parser, so
 * a pasted table becomes exactly what the same table loads as. Without it the
 * table is kept as a raw GFM block. Other HTML is returned unchanged.
 */
export function pastedTablesToMarkdown(html: string, renderMarkdown?: (markdown: string) => string): string {
  // Word's title and list paragraphs first (a string pass, so it also works
  // without a table or image in the paste).
  html = wordHtmlToBlocks(html);
  html = googleDocsHtmlToBlocks(html);
  html = googleDocsListsNested(html);
  const hasTable = /<table[\s>]/i.test(html);
  const hasImage = /<img[\s>]/i.test(html);
  if (!hasTable && !hasImage) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (hasImage) unwrapImageParagraphs(doc);
  if (!hasTable) return doc.body.innerHTML;
  const tables = Array.from(doc.querySelectorAll("table")).filter(
    (table) => !table.parentElement?.closest("table"),
  );
  for (const table of tables) {
    const rows = tableRows(table);
    if (rows.length === 0) {
      table.remove();
      continue;
    }
    const markdown = rowsToMarkdown(rows);
    const holder = doc.createElement("div");
    holder.innerHTML = renderMarkdown
      ? renderMarkdown(markdown)
      : `<div ${RAW_BLOCK_ATTR}="${escapeAttr(markdown)}" data-raw-kind="table"></div>`;
    table.replaceWith(...Array.from(holder.childNodes));
  }
  return doc.body.innerHTML;
}
