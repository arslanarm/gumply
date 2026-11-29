import { describe, expect, it } from "vitest";
import { findFolded, findFoldedRanges, foldAccents } from "../src/search-fold.js";

describe("foldAccents", () => {
  it("folds Latin diacritics both ways", () => {
    expect(foldAccents("Café")).toBe("cafe");
    expect(foldAccents("Ünïcödé")).toBe("unicode");
    expect(foldAccents("cafe")).toBe("cafe");
  });

  it("keeps Cyrillic letters distinct, but treats ё = е", () => {
    expect(foldAccents("Мой")).toBe("мой");
    expect(foldAccents("Мои")).toBe("мои");
    expect(foldAccents("й")).not.toBe(foldAccents("и"));
    expect(foldAccents("Ёлка")).toBe("елка");
  });
});

describe("findFoldedRanges", () => {
  it("returns ranges in the original accented text", () => {
    expect(findFoldedRanges("Café ideas", "cafe")).toEqual([{ start: 0, end: 4 }]);
    expect(findFoldedRanges("Café ideas", "Café")).toEqual([{ start: 0, end: 4 }]);
    expect(findFoldedRanges("Ünïcödé test", "unicode")).toEqual([{ start: 0, end: 7 }]);
  });

  it("finds every occurrence", () => {
    expect(findFoldedRanges("Café and cafe", "cafe")).toEqual([
      { start: 0, end: 4 },
      { start: 9, end: 13 },
    ]);
  });

  it("matches й only as й", () => {
    expect(findFolded("Мой дом", "мой")).toEqual({ start: 0, end: 3 });
    expect(findFolded("Мой дом", "мои")).toBeNull();
  });

  it("finds a decomposed combining mark in the original text", () => {
    const text = "Cafe\u0301 ideas";
    expect(findFolded(text, "cafe")).toEqual({ start: 0, end: 5 });
  });
});
