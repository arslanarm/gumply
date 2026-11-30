import { describe, expect, it } from "vitest";
import type { BaseConfig, BaseViewResult } from "@gumply/core";
import { defaultCalendarDateProperty } from "../src/bases/labels.js";

// report/hunt-1-0-b finding 1: a new Calendar in a database without a date
// property took another database's `finished` and opened empty.
const films: BaseConfig = {
  views: [
    { type: "table", name: "Table", order: ["file.name", "year", "kind", "moods", "watched"] },
  ],
};
const filmsResult = {
  view: "Table",
  type: "table",
  columns: [
    { id: "file.name", type: "file", editable: false },
    { id: "note.year", type: "number", editable: true },
    { id: "note.kind", type: "text", editable: true },
  ],
  rows: [],
  total: 0,
  warnings: [],
  // The whole vault's properties, including the Reading list's date.
  properties: [{ id: "note.finished", type: "date", count: 3 }],
} as unknown as BaseViewResult;

describe("a new Calendar view's date property (spec/file-format §2.5)", () => {
  it("defaults to file.ctime when this database has no date property, not another database's", () => {
    expect(defaultCalendarDateProperty(films, filmsResult)).toBe("file.ctime");
  });

  it("uses this database's own date property when it has one", () => {
    const config: BaseConfig = { views: [{ type: "table", name: "Table", order: ["file.name", "finished"] }] };
    const result = { ...filmsResult, columns: [{ id: "note.finished", type: "date", editable: true }] } as BaseViewResult;
    expect(defaultCalendarDateProperty(config, result)).toBe("note.finished");
  });

  it("sees a date property another view of the same database uses", () => {
    const config: BaseConfig = {
      views: [
        { type: "table", name: "Table", order: ["file.name"] },
        { type: "calendar", name: "Timeline", dateProperty: "note.finished" },
      ],
    };
    expect(defaultCalendarDateProperty(config, filmsResult)).toBe("note.finished");
  });
});

describe("a date property declared only in the base's properties", () => {
  it("is used even when no view lists it", () => {
    const config: BaseConfig = {
      properties: { "note.finished": { displayName: "Finished" } },
      views: [{ type: "table", name: "Table", order: ["file.name"] }],
    };
    expect(defaultCalendarDateProperty(config, filmsResult)).toBe("note.finished");
  });
});
