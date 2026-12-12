/**
 * Slash-menu catalogue. Keys double as `data-testid="slash-menu-item-<key>"`
 * values (UI contract in wiki `spec/e2e-tests`).
 */
import { requestDatabase } from "./base-embed/actions.js";
import { createNodeFromContent, type Editor, type Range } from "@tiptap/core";
import { requestAttachmentPicker } from "./attachments/store.js";
import { requestEmojiPicker } from "./emoji/store.js";
import { requestWhiteboard } from "./whiteboard-link.js";
import { t } from "../i18n/index.js";
import { requestEmbedPicker, requestPagePreviewPicker } from "./wikilink/suggestion-extension.js";
import { requestPageTemplate } from "./page-template.js";
import { insertColumns } from "./columns/commands.js";
import { insertEmptyImageBlock } from "./image-blocks/commands.js";
import { requestWebEmbedUrl } from "./web-embed/url-prompt.js";

/** F2: what /mermaid starts with: small, and shows how arrows and labels work. */
const MERMAID_STARTER = "flowchart LR\n  A[Idea] --> B{Worth it?}\n  B -- yes --> C[Do it]\n  B -- no --> D[Park it]";

/** Insert a math atom and open it for editing (its node view edits on click). */
function insertMath(editor: Editor, range: Range, content: { type: string; attrs: Record<string, string> }): void {
  editor.chain().focus().deleteRange(range).insertContent(content).run();
  const { from } = editor.state.selection;
  // insertContent leaves the caret after the atom: find it just before.
  window.setTimeout(() => {
    for (const pos of [from - 1, from - 2, from]) {
      if (pos < 0) continue;
      const node = editor.view.nodeDOM(pos);
      if (node instanceof HTMLElement && (node.dataset.testid === "raw-block" || node.dataset.testid === "raw-inline")) {
        node.click();
        return;
      }
    }
  }, 0);
}

/** The menu's sections, in display order (#gdk8rv3n). */
export const SLASH_GROUPS = ["basic", "lists", "media", "embeds", "boards", "advanced"] as const;
export type SlashGroup = (typeof SLASH_GROUPS)[number];

export interface SlashItem {
  key: string;
  readonly title: string;
  readonly hint: string;
  readonly keywords: string[];
  run: (editor: Editor, range: Range) => void;
}

/** A catalogue item with its section and, where markdown has one, the shortcut that makes it. */
export interface GroupedSlashItem extends SlashItem {
  group: SlashGroup;
  shortcut?: string;
}

/** English keywords plus the current language's (comma-separated in the message file). */
function withLocalKeywords(english: string[], local: string): string[] {
  const extra = local.split(",").map((word) => word.trim().toLowerCase()).filter(Boolean);
  return extra.length > 0 ? [...english, ...extra] : english;
}

/**
 * Titles, hints and keywords are getters: they're read when the menu renders,
 * so they follow the interface language (#7h5utv23).
 */
const CATALOGUE: SlashItem[] = [
  {
    key: "text",
    get title() {
      return t("slash.text.title");
    },
    get hint() {
      return t("slash.text.hint");
    },
    get keywords() {
      return withLocalKeywords(["text", "paragraph", "plain"], t("slash.text.keywords"));
    },
    run: (editor, range) => editor.chain().focus().deleteRange(range).setParagraph().run(),
  },
  {
    key: "heading-1",
    get title() {
      return t("slash.heading1.title");
    },
    get hint() {
      return t("slash.heading1.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["h1", "title", "heading"], t("slash.heading1.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setHeading({ level: 1 }).run(),
  },
  {
    key: "heading-2",
    get title() {
      return t("slash.heading2.title");
    },
    get hint() {
      return t("slash.heading2.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["h2", "subtitle", "heading"], t("slash.heading2.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setHeading({ level: 2 }).run(),
  },
  {
    key: "heading-3",
    get title() {
      return t("slash.heading3.title");
    },
    get hint() {
      return t("slash.heading3.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["h3", "heading"], t("slash.heading3.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setHeading({ level: 3 }).run(),
  },
  {
    key: "bullet-list",
    get title() {
      return t("slash.bulletList.title");
    },
    get hint() {
      return t("slash.bulletList.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["ul", "bullet", "unordered", "list"], t("slash.bulletList.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).toggleBulletList().run(),
  },
  {
    key: "ordered-list",
    get title() {
      return t("slash.orderedList.title");
    },
    get hint() {
      return t("slash.orderedList.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["ol", "number", "ordered", "list"], t("slash.orderedList.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).toggleOrderedList().run(),
  },
  {
    key: "todo",
    get title() {
      return t("slash.todo.title");
    },
    get hint() {
      return t("slash.todo.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["todo", "task", "checkbox", "checklist"], t("slash.todo.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).toggleTaskList().run(),
  },
  {
    key: "quote",
    get title() {
      return t("slash.quote.title");
    },
    get hint() {
      return t("slash.quote.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["quote", "blockquote", "citation"], t("slash.quote.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).toggleBlockquote().run(),
  },
  {
    key: "callout",
    get title() {
      return t("slash.callout.title");
    },
    get hint() {
      return t("slash.callout.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["callout", "admonition", "box", "note", "info", "highlight"], t("slash.callout.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setCallout({ type: "note" }).run(),
  },
  {
    key: "spoiler",
    get title() {
      return t("slash.spoiler.title");
    },
    get hint() {
      return t("slash.spoiler.hint");
    },
    get keywords() {
      return withLocalKeywords(["spoiler", "hide", "reveal", "secret", "fold"], t("slash.spoiler.keywords"));
    },
    // A closed callout ("[!spoiler]-"); the caret goes into the body.
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setCallout({ type: "spoiler", fold: "-", textInto: "body" }).run(),
  },
  {
    key: "toggle",
    get title() {
      return t("slash.toggle.title");
    },
    get hint() {
      return t("slash.toggle.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["toggle", "collapse", "collapsible", "fold", "details", "expand", "dropdown"], t("slash.toggle.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setCallout({ type: "note", fold: "-", textInto: "title" }).run(),
  },
  // spec/columns: 2, 3 or 4 columns side by side (the block's text goes in the first).
  ...([2, 3, 4] as const).map(
    (count): SlashItem => ({
      key: `columns-${count}`,
      get title() {
        return t(`slash.columns${count}.title`);
      },
      get hint() {
        return t("slash.columnsHint");
      },
      get keywords() {
        return withLocalKeywords(["columns", "column", "side by side", "layout", "split", String(count)], t("slash.columnsKeywords"));
      },
      run: (editor, range) => {
        editor.chain().focus().deleteRange(range).run();
        const tr = insertColumns(editor.state, count);
        if (tr) editor.view.dispatch(tr);
      },
    }),
  ),
  {
    key: "note",
    get title() {
      return t("slash.note.title");
    },
    get hint() {
      return t("slash.note.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["note", "callout"], t("slash.note.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setCallout({ type: "note" }).run(),
  },
  {
    key: "tip",
    get title() {
      return t("slash.tip.title");
    },
    get hint() {
      return t("slash.tip.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["tip", "hint", "callout"], t("slash.tip.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setCallout({ type: "tip" }).run(),
  },
  {
    key: "warning",
    get title() {
      return t("slash.warning.title");
    },
    get hint() {
      return t("slash.warning.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["warning", "caution", "callout"], t("slash.warning.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setCallout({ type: "warning" }).run(),
  },
  {
    key: "code",
    get title() {
      return t("slash.code.title");
    },
    get hint() {
      return t("slash.code.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["code", "pre", "snippet"], t("slash.code.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).toggleCodeBlock().run(),
  },
  {
    // F2: a ```mermaid block with a small starter diagram, source open.
    key: "mermaid",
    get title() {
      return t("slash.mermaid.title");
    },
    get hint() {
      return t("slash.mermaid.hint");
    },
    get keywords() {
      return withLocalKeywords(["mermaid", "diagram", "chart", "flowchart", "graph", "sequence"], t("slash.mermaid.keywords"));
    },
    run: (editor, range) =>
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertContent({ type: "codeBlock", attrs: { language: "mermaid" }, content: [{ type: "text", text: MERMAID_STARTER }] })
        .run(),
  },
  {
    // F1: a `$$…$$` block, opened as source right away.
    key: "math",
    get title() {
      return t("slash.math.title");
    },
    get hint() {
      return t("slash.math.hint");
    },
    get keywords() {
      return withLocalKeywords(["math", "latex", "tex", "katex", "formula", "block"], t("slash.math.keywords"));
    },
    run: (editor, range) => insertMath(editor, range, { type: "rawBlock", attrs: { kind: "math", source: "$$\n\n$$" } }),
  },
  {
    // F1: an inline `$…$`, opened as source right away.
    key: "equation",
    get title() {
      return t("slash.equation.title");
    },
    get hint() {
      return t("slash.equation.hint");
    },
    get keywords() {
      return withLocalKeywords(["equation", "inline", "math", "latex", "tex", "formula"], t("slash.equation.keywords"));
    },
    run: (editor, range) => insertMath(editor, range, { type: "rawInline", attrs: { kind: "math", source: "$x$" } }),
  },
  {
    key: "table",
    get title() {
      return t("slash.table.title");
    },
    get hint() {
      return t("slash.table.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["table", "grid", "rows", "columns", "spreadsheet"], t("slash.table.keywords"));
    },
    run: (editor, range) =>
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
        .run(),
  },
  {
    key: "emoji",
    get title() {
      return t("slash.emoji.title");
    },
    get hint() {
      return t("slash.emoji.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["emoji", "smiley", "icon", "face"], t("slash.emoji.keywords"));
    },
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run();
      requestEmojiPicker();
    },
  },
  {
    key: "image",
    get title() {
      return t("slash.image.title");
    },
    get hint() {
      return t("slash.image.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["image", "photo", "picture", "upload", "attachment"], t("slash.image.keywords"));
    },
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run();
      requestAttachmentPicker("image");
    },
  },
  {
    key: "gallery",
    get title() {
      return t("slash.gallery.title");
    },
    get hint() {
      return t("slash.gallery.hint");
    },
    get keywords() {
      return withLocalKeywords(["gallery", "images", "photos", "wall", "masonry", "галерея"], t("slash.gallery.keywords"));
    },
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run();
      const tr = insertEmptyImageBlock(editor.state, "gallery", range.from);
      if (tr) {
        editor.view.dispatch(tr);
        editor.view.focus();
      }
    },
  },
  {
    key: "carousel",
    get title() {
      return t("slash.carousel.title");
    },
    get hint() {
      return t("slash.carousel.hint");
    },
    get keywords() {
      return withLocalKeywords(["carousel", "slides", "slideshow", "images", "карусель"], t("slash.carousel.keywords"));
    },
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run();
      const tr = insertEmptyImageBlock(editor.state, "carousel", range.from);
      if (tr) {
        editor.view.dispatch(tr);
        editor.view.focus();
      }
    },
  },
  {
    key: "file",
    get title() {
      return t("slash.file.title");
    },
    get hint() {
      return t("slash.file.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["file", "attachment", "upload", "pdf"], t("slash.file.keywords"));
    },
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run();
      requestAttachmentPicker("file");
    },
  },
  {
    key: "whiteboard",
    get title() {
      return t("slash.whiteboard.title");
    },
    get hint() {
      return t("slash.whiteboard.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["whiteboard", "board", "canvas", "miro", "sticky", "diagram", "draw", "new board here"], t("slash.whiteboard.keywords"));
    },
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run();
      requestWhiteboard();
    },
  },
  {
    key: "board-template",
    get title() {
      return t("slash.boardTemplate.title");
    },
    get hint() {
      return t("slash.boardTemplate.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["template", "whiteboard", "board", "kanban", "mind map", "retrospective", "retro", "flowchart", "weekly", "plan"], t("slash.boardTemplate.keywords"));
    },
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run();
      requestWhiteboard({ pickTemplate: true });
    },
  },
  {
    key: "page-template",
    get title() {
      return t("slash.pageTemplate.title");
    },
    get hint() {
      return t("slash.pageTemplate.hint");
    },
    // "template" finds both this and "Board from template…" (#5hrsrqsj).
    get keywords() {
      return withLocalKeywords(["template", "templates", "page", "insert"], t("slash.pageTemplate.keywords"));
    },
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run();
      const at = editor.state.selection.from;
      requestPageTemplate({
        empty: editor.isEmpty,
        // As blocks: tiptap-markdown's insertContentAt would parse a string
        // inline (one paragraph with line breaks). An empty line is replaced.
        insert: (markdown) => {
          const storage = editor.storage as unknown as { markdown?: { parser?: { parse(text: string): string } } };
          const html = storage.markdown?.parser?.parse(markdown) ?? markdown;
          const fragment = createNodeFromContent(html, editor.schema, { parseOptions: editor.options.parseOptions });
          editor.chain().focus().insertContentAt(at, fragment).run();
        },
      });
    },
  },
  {
    key: "page-preview",
    get title() {
      return t("slash.pagePreview.title");
    },
    get hint() {
      return t("slash.pagePreview.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["embed", "page", "preview", "transclude", "synced", "include", "section", "block"], t("slash.pagePreview.keywords"));
    },
    run: (editor, range) => {
      // `![[` opens the page menu; picking a page then offers its outline.
      requestPagePreviewPicker();
      editor.chain().focus().deleteRange(range).insertContent("![[").run();
    },
  },
  {
    key: "embed-whiteboard",
    get title() {
      return t("slash.embedWhiteboard.title");
    },
    get hint() {
      return t("slash.embedWhiteboard.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["whiteboard", "board", "canvas", "embed", "existing", "miro", "diagram"], t("slash.embedWhiteboard.keywords"));
    },
    // `![[` opens the link menu with boards only (D30).
    run: (editor, range) => {
      requestEmbedPicker("whiteboard");
      editor.chain().focus().deleteRange(range).insertContent("![[").run();
    },
  },
  {
    key: "database",
    get title() {
      return t("slash.database.title");
    },
    get hint() {
      return t("slash.database.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["database", "base", "table", "view", "notion", "collection", "inline database"], t("slash.database.keywords"));
    },
    run: (editor, range) => {
      editor.chain().focus().deleteRange(range).run();
      requestDatabase();
    },
  },
  {
    key: "embed-database",
    get title() {
      return t("slash.embedDatabase.title");
    },
    get hint() {
      return t("slash.embedDatabase.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["database", "base", "embed", "existing", "table", "view"], t("slash.embedDatabase.keywords"));
    },
    // `![[` opens the link menu with database views only (D34).
    run: (editor, range) => {
      requestEmbedPicker("base");
      editor.chain().focus().deleteRange(range).insertContent("![[").run();
    },
  },
  {
    key: "divider",
    get title() {
      return t("slash.divider.title");
    },
    get hint() {
      return t("slash.divider.hint");
    },
    // English words always match; the current language adds its own.
    get keywords() {
      return withLocalKeywords(["divider", "hr", "rule", "separator", "line"], t("slash.divider.keywords"));
    },
    run: (editor, range) =>
      editor.chain().focus().deleteRange(range).setHorizontalRule().run(),
  },
  {
    key: "web-page",
    get title() {
      return t("slash.webPage.title");
    },
    get hint() {
      return t("slash.webPage.hint");
    },
    get keywords() {
      return withLocalKeywords(["web", "embed", "iframe", "site", "url"], t("slash.webPage.keywords"));
    },
    run: (editor, range) => {
      requestWebEmbedUrl((url) => {
        editor
          .chain()
          .focus()
          .deleteRange(range)
          .insertContentAt(range.from, { type: "webEmbed", attrs: { src: url, height: 400, source: null } })
          .run();
      });
    },
  },
];

/**
 * #gdk8rv3n: each section's items, in display order. Every catalogue item is in exactly one
 * (a unit test checks it), so a new item can't go missing from the menu.
 */
const SECTIONS: Record<SlashGroup, readonly string[]> = {
  basic: ["text", "heading-1", "heading-2", "heading-3", "quote", "callout", "note", "tip", "warning", "spoiler", "divider"],
  lists: ["bullet-list", "ordered-list", "todo", "toggle"],
  media: ["image", "gallery", "carousel", "file", "emoji"],
  embeds: ["page-preview", "embed-whiteboard", "embed-database", "web-page"],
  boards: ["database", "whiteboard", "board-template"],
  advanced: ["table", "columns-2", "columns-3", "columns-4", "code", "mermaid", "math", "equation", "page-template"],
};

/** What typed at the start of a line makes the same block. */
const SHORTCUTS: Readonly<Record<string, string>> = {
  "heading-1": "#",
  "heading-2": "##",
  "heading-3": "###",
  quote: ">",
  divider: "---",
  "bullet-list": "-",
  "ordered-list": "1.",
  todo: "[]",
  code: "```",
  math: "$$",
};

/** The catalogue, section by section. Items keep their getters: titles follow the language. */
export const SLASH_ITEMS: GroupedSlashItem[] = SLASH_GROUPS.flatMap((group) =>
  SECTIONS[group].map((key) => {
    const item = CATALOGUE.find((entry) => entry.key === key);
    if (!item) throw new Error(`slash item ${key} is not in the catalogue`);
    return Object.defineProperties(item, {
      group: { value: group, enumerable: true },
      ...(SHORTCUTS[key] ? { shortcut: { value: SHORTCUTS[key], enumerable: true } } : {}),
    }) as GroupedSlashItem;
  }),
);

/** Every catalogue key, for the test that no item is left out of a section. */
export const SLASH_CATALOGUE_KEYS: readonly string[] = CATALOGUE.map((item) => item.key);

/** Items with their section, in runs: one entry per section that has any. */
export function groupSlashItems<T extends { group: SlashGroup }>(items: readonly T[]): Array<{ group: SlashGroup; items: T[] }> {
  const sections: Array<{ group: SlashGroup; items: T[] }> = [];
  for (const item of items) {
    const last = sections[sections.length - 1];
    if (last?.group === item.group) last.items.push(item);
    else sections.push({ group: item.group, items: [item] });
  }
  return sections;
}

/**
 * The item to highlight for a query (#gdk8rv3n): the one whose key or an alias is the query
 * ("/whiteboard" → a new board, "/h2" → Heading 2), else the first whose name starts with it
 * ("/page" → "Page preview", #vcbjketm), else the first match. Among several exact aliases, one
 * whose name also starts with the query wins ("/board" → Board from template). The list itself
 * stays in section order.
 */
export function bestSlashIndex(items: readonly SlashItem[], query: string): number {
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;
  const exactKey = items.findIndex((item) => item.key === needle);
  if (exactKey !== -1) return exactKey;
  const named = (item: SlashItem) => item.title.toLowerCase().startsWith(needle);
  const exact = items.flatMap((item, index) => (item.keywords.some((keyword) => keyword.toLowerCase() === needle) ? [index] : []));
  if (exact.length > 0) return exact.find((index) => named(items[index]!)) ?? exact[0]!;
  const index = items.findIndex(named);
  return index === -1 ? 0 : index;
}

/** Case-insensitive filter over title, key and keywords, in menu (section) order. */
export function filterSlashItems<T extends SlashItem>(items: readonly T[], query: string): T[] {
  // #vcbjketm: a query that starts with a space is prose, not a command ("A / B",
  // "Either / or"): the slash is punctuation, so nothing matches. A trailing
  // space is just a name being typed ("page ").
  if (/^\s/.test(query)) return [];
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [...items];

  // Sections stay together, so the best match is highlighted (bestSlashIndex), not moved up.
  return items.filter((item) => {
    if (item.title.toLowerCase().includes(needle)) return true;
    if (item.key.toLowerCase().includes(needle)) return true;
    return item.keywords.some((keyword) => keyword.toLowerCase().includes(needle));
  });
}
