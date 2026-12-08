import { afterEach, describe, expect, it } from "vitest";
import { moveWebPageMode, webPageMode } from "../src/lib/web-page.js";

const KEY = "gumply:web-page-mode:";

function fakeStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => void values.delete(key),
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

const globals = globalThis as unknown as { localStorage?: Storage; window?: EventTarget };

afterEach(() => {
  delete globals.localStorage;
  delete globals.window;
});

function install(): void {
  globals.localStorage = fakeStorage();
  globals.window = new EventTarget();
}

describe("moveWebPageMode (S1)", () => {
  it("carries the mode across a rename", () => {
    install();
    localStorage.setItem(KEY + "Old", "notes");
    moveWebPageMode("Old", "New");
    expect(webPageMode("New")).toBe("notes");
    expect(localStorage.getItem(KEY + "Old")).toBeNull();
  });

  it("carries it across a move", () => {
    install();
    localStorage.setItem(KEY + "Old/Folder/Page", "notes");
    moveWebPageMode("Old/Folder/Page", "New/Folder/Page");
    expect(webPageMode("New/Folder/Page")).toBe("notes");
  });

  it("keeps an untouched page at Website and does nothing for the same id", () => {
    install();
    moveWebPageMode("A", "B");
    expect(webPageMode("B")).toBe("website");
    localStorage.setItem(KEY + "C", "notes");
    moveWebPageMode("C", "C");
    expect(webPageMode("C")).toBe("notes");
  });
});
