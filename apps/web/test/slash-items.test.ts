import { afterEach, describe, expect, it } from "vitest";
import { setLanguage } from "../src/i18n/index.js";
import { filterSlashItems, SLASH_ITEMS } from "../src/editor/slash-items.js";

const keys = (items: readonly { key: string }[]): string[] => items.map((item) => item.key);

describe("filterSlashItems", () => {
  it("returns every block for an empty query, in menu order", () => {
    expect(keys(filterSlashItems(SLASH_ITEMS, ""))).toEqual([
      "heading-1",
      "heading-2",
      "heading-3",
      "bullet-list",
      "ordered-list",
      "todo",
      "quote",
      "callout",
      "spoiler",
      "toggle",
      "columns-2",
      "columns-3",
      "columns-4",
      "note",
      "tip",
      "warning",
      "code",
      "mermaid",
      "math",
      "equation",
      "table",
      "emoji",
      "image",
      "gallery",
      "carousel",
      "file",
      "whiteboard",
      "board-template",
      "page-template",
      "page-preview",
      "embed-whiteboard",
      "database",
      "embed-database",
      "divider",
      "web-page",
    ]);
  });

  it("finds Whiteboard from template by template words (#yewapn9k)", () => {
    for (const query of ["template", "kanban", "retro", "flowchart", "mind"]) {
      expect(keys(filterSlashItems(SLASH_ITEMS, query))).toContain("board-template");
    }
    // `/whiteboard` + Enter still makes a blank board right away.
    expect(keys(filterSlashItems(SLASH_ITEMS, "whiteboard"))[0]).toBe("whiteboard");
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
    expect(keys(filterSlashItems(SLASH_ITEMS, "page "))).toEqual(["page-preview", "page-template", "web-page"]);
  });

  it("ranks a name that starts with the query above one that only contains it (#vcbjketm)", () => {
    // "Page preview" starts with "page"; "Insert page template…" only contains it.
    expect(keys(filterSlashItems(SLASH_ITEMS, "page"))).toEqual(["page-preview", "page-template", "web-page"]);
    // Ties keep the menu order.
    expect(keys(filterSlashItems(SLASH_ITEMS, "board"))).toEqual([
      "board-template",
      "whiteboard",
      "embed-whiteboard",
    ]);
  });

  it("ranks the same way in Russian (#vcbjketm)", async () => {
    await setLanguage("ru");
    expect(keys(filterSlashItems(SLASH_ITEMS, "заг"))).toEqual(["heading-1", "heading-2", "heading-3"]);
  });
});

afterEach(async () => {
  await setLanguage("en");
});

