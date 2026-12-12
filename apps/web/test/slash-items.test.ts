import { afterEach, describe, expect, it } from "vitest";
import { setLanguage, t } from "../src/i18n/index.js";
import { bestSlashIndex, filterSlashItems, groupSlashItems, SLASH_CATALOGUE_KEYS, SLASH_GROUPS, SLASH_ITEMS } from "../src/editor/slash-items.js";

const keys = (items: readonly { key: string }[]): string[] => items.map((item) => item.key);

describe("filterSlashItems", () => {
  it("returns every block for an empty query, section by section (#gdk8rv3n)", () => {
    expect(keys(filterSlashItems(SLASH_ITEMS, ""))).toEqual([
      "text", "heading-1", "heading-2", "heading-3", "quote", "callout", "note", "tip", "warning", "spoiler", "divider",
      "bullet-list", "ordered-list", "todo", "toggle",
      "image", "gallery", "carousel", "file", "emoji",
      "page-preview", "embed-whiteboard", "embed-database", "web-page",
      "database", "whiteboard", "board-template",
      "table", "columns-2", "columns-3", "columns-4", "code", "mermaid", "math", "equation", "page-template",
    ]);
  });

  it("finds Whiteboard from template by template words (#yewapn9k)", () => {
    for (const query of ["template", "kanban", "retro", "flowchart", "mind"]) {
      expect(keys(filterSlashItems(SLASH_ITEMS, query))).toContain("board-template");
    }
    // `/whiteboard` + Enter still makes a blank board right away: it is the one highlighted.
    const found = filterSlashItems(SLASH_ITEMS, "whiteboard");
    expect(found[bestSlashIndex(found, "whiteboard")]!.key).toBe("whiteboard");
  });

  it("finds /whiteboard by board words", () => {
    for (const query of ["white", "board", "canvas", "miro"]) {
      expect(keys(filterSlashItems(SLASH_ITEMS, query))).toContain("whiteboard");
    }
  });

  it("matches headings by title and h1/h2/h3 aliases", () => {
    expect(keys(filterSlashItems(SLASH_ITEMS, "head"))).toEqual([
      "heading-1",
      "heading-2",
      "heading-3",
    ]);
    expect(keys(filterSlashItems(SLASH_ITEMS, "h2"))).toEqual(["heading-2"]);
  });

  it("matches keywords, not just titles", () => {
    expect(keys(filterSlashItems(SLASH_ITEMS, "task"))).toEqual(["todo"]);
    expect(keys(filterSlashItems(SLASH_ITEMS, "checkbox"))).toEqual(["todo"]);
    expect(keys(filterSlashItems(SLASH_ITEMS, "hr"))).toEqual(["divider"]);
    expect(keys(filterSlashItems(SLASH_ITEMS, "photo"))).toEqual(["image", "gallery"]);
    expect(keys(filterSlashItems(SLASH_ITEMS, "attachment"))).toEqual(["image", "file"]);
  });

  it("is case-insensitive and trims a trailing space", () => {
    // A leading space is prose (#vcbjketm), so only the trailing one is trimmed.
    expect(keys(filterSlashItems(SLASH_ITEMS, "CODE "))).toEqual(["code"]);
  });

  it("returns nothing for unknown queries", () => {
    expect(filterSlashItems(SLASH_ITEMS, "zzz")).toEqual([]);
  });

  it("\"template\" finds both the board and the page template (#5hrsrqsj)", () => {
    expect(keys(filterSlashItems(SLASH_ITEMS, "template"))).toEqual(["board-template", "page-template"]);
  });

  it("matches a whole name across spaces (#vcbjketm)", () => {
    expect(keys(filterSlashItems(SLASH_ITEMS, "page preview"))).toEqual(["page-preview"]);
    expect(keys(filterSlashItems(SLASH_ITEMS, "embed existing board"))).toEqual(["embed-whiteboard"]);
    expect(keys(filterSlashItems(SLASH_ITEMS, "page template"))).toEqual(["page-template"]);
    expect(keys(filterSlashItems(SLASH_ITEMS, "2 columns"))).toEqual(["columns-2"]);
  });

  it("treats a query that starts with whitespace as prose (#vcbjketm)", () => {
    // "A / B": the space right after "/" means the slash is punctuation.
    expect(filterSlashItems(SLASH_ITEMS, " b")).toEqual([]);
    expect(filterSlashItems(SLASH_ITEMS, " or this")).toEqual([]);
    // A trailing space is still a query being typed.
    expect(keys(filterSlashItems(SLASH_ITEMS, "page "))).toEqual(["page-preview", "web-page", "page-template"]);
  });

  it("highlights a name that starts with the query over one that only contains it (#vcbjketm)", () => {
    // "Page preview" starts with "page"; "Insert page template…" only contains it.
    const page = filterSlashItems(SLASH_ITEMS, "page");
    expect(keys(page)).toEqual(["page-preview", "web-page", "page-template"]);
    expect(page[bestSlashIndex(page, "page")]!.key).toBe("page-preview");
    // Sections keep their order; the best match is highlighted where it is.
    const board = filterSlashItems(SLASH_ITEMS, "board");
    expect(keys(board)).toEqual(["embed-whiteboard", "whiteboard", "board-template"]);
    expect(board[bestSlashIndex(board, "board")]!.key).toBe("board-template");
    // No name starts with it: the first match.
    const photo = filterSlashItems(SLASH_ITEMS, "photo");
    expect(bestSlashIndex(photo, "photo")).toBe(0);
    expect(bestSlashIndex(SLASH_ITEMS, "")).toBe(0);
    // A key typed whole wins over a name that starts with it: "/code" → Code, "/todo" → To-do.
    const code = filterSlashItems(SLASH_ITEMS, "code");
    expect(code[bestSlashIndex(code, "code")]!.key).toBe("code");
    // So does an alias typed whole, before a name that only starts with it.
    const best = (query: string) => {
      const found = filterSlashItems(SLASH_ITEMS, query);
      return found[bestSlashIndex(found, query)]!.key;
    };
    expect(best("h2")).toBe("heading-2");
    expect(best("hr")).toBe("divider");
    expect(best("ul")).toBe("bullet-list");
    // "callout" is a key; "note" a key too, though Callout has it as an alias.
    expect(best("note")).toBe("note");
    // Several exact aliases: the one whose name starts with the query.
    expect(best("table")).toBe("table");
    expect(best("database")).toBe("database");
    expect(best("checkbox")).toBe("todo");
    // No key or alias typed whole: the first name that starts with the query,
    // even when an earlier section has a match that only contains it.
    expect(keys(filterSlashItems(SLASH_ITEMS, "pa"))[0]).not.toBe("page-preview");
    expect(best("pa")).toBe("page-preview");
    expect(keys(filterSlashItems(SLASH_ITEMS, "to"))[0]).not.toBe("todo");
    expect(best("to")).toBe("todo");
  });

  it("ranks the same way in Russian (#vcbjketm)", async () => {
    await setLanguage("ru");
    expect(keys(filterSlashItems(SLASH_ITEMS, "заг"))).toEqual(["heading-1", "heading-2", "heading-3"]);
    const text = filterSlashItems(SLASH_ITEMS, "текст");
    expect(text[bestSlashIndex(text, "текст")]!.key).toBe("text");
  });
});

describe("the menu's sections (#gdk8rv3n)", () => {
  it("puts every block in exactly one section, and keeps them all", () => {
    expect([...keys(SLASH_ITEMS)].sort()).toEqual([...SLASH_CATALOGUE_KEYS].sort());
    expect(new Set(keys(SLASH_ITEMS)).size).toBe(SLASH_ITEMS.length);
    for (const item of SLASH_ITEMS) expect(SLASH_GROUPS).toContain(item.group);
  });

  it("keeps each section's blocks together, in section order", () => {
    const sections = groupSlashItems(SLASH_ITEMS);
    expect(sections.map((section) => section.group)).toEqual([...SLASH_GROUPS]);
    expect(sections.find((section) => section.group === "lists")!.items.map((item) => item.key)).toEqual(["bullet-list", "ordered-list", "todo", "toggle"]);
  });

  it("filters across sections and leaves out the empty ones", () => {
    const sections = groupSlashItems(filterSlashItems(SLASH_ITEMS, "list"));
    expect(sections.map((section) => section.group)).toEqual(["lists"]);
    const embeds = groupSlashItems(filterSlashItems(SLASH_ITEMS, "embed"));
    expect(embeds.map((section) => section.group)).toEqual(["embeds"]);
    const mixed = groupSlashItems(filterSlashItems(SLASH_ITEMS, "image"));
    expect(mixed.map((section) => [section.group, section.items.map((item) => item.key)])).toEqual([["media", ["image", "gallery", "carousel"]]]);
    expect(groupSlashItems(filterSlashItems(SLASH_ITEMS, "zzz"))).toEqual([]);
  });

  it("shows the markdown shortcut where there is one", () => {
    const shortcut = (key: string) => SLASH_ITEMS.find((item) => item.key === key)!.shortcut;
    expect(shortcut("heading-2")).toBe("##");
    expect(shortcut("bullet-list")).toBe("-");
    expect(shortcut("todo")).toBe("[]");
    expect(shortcut("code")).toBe("```");
    expect(shortcut("whiteboard")).toBeUndefined();
  });

  it("names every section in English and Russian", async () => {
    for (const language of ["en", "ru"] as const) {
      await setLanguage(language);
      for (const group of SLASH_GROUPS) {
        const title = t(`slash.groups.${group}`);
        expect(title).not.toBe(`slash.groups.${group}`);
        expect(title.length).toBeGreaterThan(0);
      }
      expect(SLASH_ITEMS.find((item) => item.key === "text")!.title).not.toContain("slash.");
    }
  });
});

afterEach(async () => {
  await setLanguage("en");
});

