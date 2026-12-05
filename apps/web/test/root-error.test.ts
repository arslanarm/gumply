import { describe, expect, it } from "vitest";
import {
  forgetRenderCrash,
  rememberRenderCrash,
  renderCrashIsRecent,
  safeErrorName,
  withoutRenderCrash,
} from "../src/lib/root-error.js";

function memory(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => void map.delete(key),
    setItem: (key: string, value: string) => void map.set(key, value),
  };
}

/** #e6zd94ma: the root error screen names the error but never shows its message. */
describe("safeErrorName", () => {
  it("uses an Error's name, not its message", () => {
    const error = new TypeError("vault/Secret note.md could not render");
    expect(safeErrorName(error)).toBe("TypeError");
  });

  it("falls back to Error for things that are not errors or have no name", () => {
    expect(safeErrorName("vault/Secret note.md")).toBe("Error");
    expect(safeErrorName(null)).toBe("Error");
    const unnamed = new Error("boom");
    unnamed.name = "  ";
    expect(safeErrorName(unnamed)).toBe("Error");
  });

  it("keeps the name short", () => {
    const error = new Error("boom");
    error.name = "X".repeat(200);
    expect(safeErrorName(error)).toHaveLength(60);
  });
});

describe("the test-only render crash hook", () => {
  it("takes its own parameter out and keeps the others", () => {
    expect(withoutRenderCrash("?__gumplyRenderCrash&keep=1")).toBe("?keep=1");
    expect(withoutRenderCrash("?__gumplyRenderCrash")).toBe("");
  });

  it("takes the page-id variant out too", () => {
    expect(withoutRenderCrash("?__gumplyRenderCrashAt=Notes%2FSketch")).toBe("");
    expect(withoutRenderCrash("?__gumplyRenderCrashAt=Notes&keep=1")).toBe("?keep=1");
  });

  it("does nothing without a parameter", () => {
    expect(withoutRenderCrash("")).toBeNull();
    expect(withoutRenderCrash("?keep=1")).toBeNull();
  });
});

/** #e6zd94ma: a crash marker decides whether Reload may retry the same page. */
describe("the recent-crash marker", () => {
  it("is recent within 30 s and forgotten after", () => {
    const storage = memory();
    rememberRenderCrash(storage, 1_000);
    expect(renderCrashIsRecent(storage, 1_000)).toBe(true);
    expect(renderCrashIsRecent(storage, 30_000)).toBe(true);
    expect(renderCrashIsRecent(storage, 31_001)).toBe(false);
  });

  it("is forgotten by Reload, and ignores junk", () => {
    const storage = memory();
    rememberRenderCrash(storage, 5_000);
    forgetRenderCrash(storage);
    expect(renderCrashIsRecent(storage, 5_000)).toBe(false);

    storage.setItem("gumply:root-error", "not a time");
    expect(renderCrashIsRecent(storage, 5_000)).toBe(false);
    storage.setItem("gumply:root-error", String(9_000));
    expect(renderCrashIsRecent(storage, 5_000)).toBe(false);
  });

  it("does nothing without storage", () => {
    expect(() => rememberRenderCrash(null)).not.toThrow();
    expect(renderCrashIsRecent(null)).toBe(false);
    expect(() => forgetRenderCrash(null)).not.toThrow();
  });
});
