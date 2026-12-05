import { describe, expect, it } from "vitest";
import { safeErrorName, withoutRenderCrash } from "../src/lib/root-error.js";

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

  it("does nothing without the parameter", () => {
    expect(withoutRenderCrash("")).toBeNull();
    expect(withoutRenderCrash("?keep=1")).toBeNull();
  });
});
