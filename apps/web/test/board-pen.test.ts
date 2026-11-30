import { describe, expect, it } from "vitest";
import {
  DEFAULT_PEN_WIDTH,
  loadPenPref,
  parsePenPref,
  PEN_KEY,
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
  it("defaults to the default width and no colour", () => {
    expect(parsePenPref(null)).toEqual({ width: DEFAULT_PEN_WIDTH });
    expect(parsePenPref("not json")).toEqual({ width: DEFAULT_PEN_WIDTH });
    // Valid JSON that is not an object: null throws when read, [] has neither key.
    expect(parsePenPref("null")).toEqual({ width: DEFAULT_PEN_WIDTH });
    expect(parsePenPref("[]")).toEqual({ width: DEFAULT_PEN_WIDTH });
  });

  it("keeps a preset colour and an offered width", () => {
    expect(parsePenPref(JSON.stringify({ color: "1", width: 8 }))).toEqual({ color: "1", width: 8 });
  });

  it("ignores a colour that is not a preset and a width the picker doesn't offer", () => {
    expect(parsePenPref(JSON.stringify({ color: "#ff0000", width: 99 }))).toEqual({ width: DEFAULT_PEN_WIDTH });
    expect(parsePenPref(JSON.stringify({ color: "7", width: "8" }))).toEqual({ width: DEFAULT_PEN_WIDTH });
  });

  it("round-trips through storage", () => {
    const storage = memoryStorage();
    savePenPref(storage, { color: "4", width: 2 });
    expect(storage.getItem(PEN_KEY)).toBe(serializePenPref({ color: "4", width: 2 }));
    expect(loadPenPref(storage)).toEqual({ color: "4", width: 2 });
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
    expect(loadPenPref(broken)).toEqual({ width: DEFAULT_PEN_WIDTH });
    expect(() => savePenPref(broken, { width: 2 })).not.toThrow();
  });
});
