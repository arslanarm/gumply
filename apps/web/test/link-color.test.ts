import { describe, expect, it } from "vitest";
import { applyLinkColor, loadLinkColor, saveLinkColor } from "../src/lib/link-color.js";
import type { ThemeStorage } from "../src/lib/theme.js";

function memoryStorage(initial: Record<string, string> = {}): ThemeStorage & { values: Record<string, string> } {
  const values = { ...initial };
  return {
    values,
    getItem: (key) => values[key] ?? null,
    setItem: (key, value) => {
      values[key] = value;
    },
    removeItem: (key) => {
      delete values[key];
    },
  };
}

describe("the Link colour setting (#dssv5666)", () => {
  it("defaults to the accent (no key) and rejects unknown values", () => {
    expect(loadLinkColor(memoryStorage())).toBeNull();
    expect(loadLinkColor(memoryStorage({ "gumply:link-color": "chartreuse" }))).toBeNull();
    expect(loadLinkColor(null)).toBeNull();
  });

  it("reads a palette colour back", () => {
    expect(loadLinkColor(memoryStorage({ "gumply:link-color": "purple" }))).toBe("purple");
  });

  it("saves a colour and clears it for the default", () => {
    const storage = memoryStorage();
    saveLinkColor("blue", storage);
    expect(storage.values["gumply:link-color"]).toBe("blue");
    saveLinkColor(null, storage);
    expect(storage.values["gumply:link-color"]).toBeUndefined();
  });

  it("writes the choice onto the root as data-link-color, and removes it for the default", () => {
    const root = { dataset: {} as DOMStringMap };
    applyLinkColor("green", root);
    expect(root.dataset.linkColor).toBe("green");
    applyLinkColor(null, root);
    expect(root.dataset.linkColor).toBeUndefined();
  });

});
