import { describe, expect, it } from "vitest";
import { inkHexTone } from "../src/board/colors.js";
import {
  addRecentPenColor,
  DEFAULT_PEN_WIDTH,
  loadPenPref,
  MAX_RECENT_PEN_COLORS,
  normalizePenHex,
  parsePenPref,
  PEN_KEY,
  recentPenColors,
  savePenPref,
  serializePenPref,
} from "../src/board/pen.js";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

describe("board pen preferences", () => {
  it("defaults to the default width, no colour and no recents", () => {
    expect(parsePenPref(null)).toEqual({ width: DEFAULT_PEN_WIDTH, recent: [] });
    expect(parsePenPref("not json")).toEqual({ width: DEFAULT_PEN_WIDTH, recent: [] });
    // Valid JSON that is not an object: null throws when read, [] has neither key.
    expect(parsePenPref("null")).toEqual({ width: DEFAULT_PEN_WIDTH, recent: [] });
    expect(parsePenPref("[]")).toEqual({ width: DEFAULT_PEN_WIDTH, recent: [] });
  });

  it("keeps a preset colour and an offered width", () => {
    expect(parsePenPref(JSON.stringify({ color: "1", width: 8 }))).toEqual({ color: "1", width: 8, recent: [] });
  });

  it("keeps a custom hex colour as lowercase #rrggbb", () => {
    expect(parsePenPref(JSON.stringify({ color: "#FF0000", width: 8 }))).toEqual({
      color: "#ff0000",
      width: 8,
      recent: [],
    });
    expect(parsePenPref(JSON.stringify({ color: "#abc", width: 2 }))).toEqual({
      color: "#aabbcc",
      width: 2,
      recent: [],
    });
    expect(parsePenPref(JSON.stringify({ color: "7", width: "8" }))).toEqual({
      width: DEFAULT_PEN_WIDTH,
      recent: [],
    });
  });

  it("round-trips through storage, recent colours included", () => {
    const storage = memoryStorage();
    const pref = { color: "#12ab34", width: 2 as const, recent: ["#12ab34", "#000000"] };
    savePenPref(storage, pref);
    expect(storage.getItem(PEN_KEY)).toBe(serializePenPref(pref));
    expect(loadPenPref(storage)).toEqual(pref);
  });

  it("falls back when storage is unavailable", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(loadPenPref(broken)).toEqual({ width: DEFAULT_PEN_WIDTH, recent: [] });
    expect(() => savePenPref(broken, { width: 2, recent: [] })).not.toThrow();
  });
});

describe("recent custom pen colours", () => {
  it("normalizes #rgb to lowercase #rrggbb and rejects anything else", () => {
    expect(normalizePenHex("#ABC")).toBe("#aabbcc");
    expect(normalizePenHex(" #A1B2C3 ")).toBe("#a1b2c3");
    expect(normalizePenHex("#abcd")).toBeNull();
    expect(normalizePenHex("red")).toBeNull();
    expect(normalizePenHex("1")).toBeNull();
  });

  it("puts the newest first, dedupes and caps the list at six", () => {
    let recent: string[] = [];
    for (const color of ["#111111", "#222222", "#333333", "#444444", "#555555", "#666666", "#777777"]) {
      recent = addRecentPenColor(recent, color);
    }
    expect(recent).toEqual(["#777777", "#666666", "#555555", "#444444", "#333333", "#222222"]);
    expect(recent).toHaveLength(MAX_RECENT_PEN_COLORS);
    // Re-picking an existing colour moves it to the front instead of duplicating it.
    expect(addRecentPenColor(recent, "#444444")).toEqual([
      "#444444",
      "#777777",
      "#666666",
      "#555555",
      "#333333",
      "#222222",
    ]);
  });

  it("reads a stored list tolerantly: dedupe, lowercase, cap", () => {
    expect(recentPenColors(["#ABC", "#aabbcc", "nope", "#000", null])).toEqual(["#aabbcc", "#000000"]);
    expect(recentPenColors("#abc")).toEqual([]);
    expect(recentPenColors(Array.from({ length: 10 }, (_, index) => `#00000${index}`))).toHaveLength(6);
  });

  it("only extreme hexes ask for a contrasting display halo", () => {
    expect(inkHexTone("#000000")).toBe("dark");
    expect(inkHexTone("#1a1a1a")).toBe("dark");
    expect(inkHexTone("#ffffff")).toBe("light");
    expect(inkHexTone("#fafafa")).toBe("light");
    expect(inkHexTone("#12ab34")).toBeNull();
    expect(inkHexTone("1")).toBeNull();
  });
});
