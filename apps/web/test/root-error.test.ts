import { describe, expect, it, vi } from "vitest";
import { clearLastPage } from "../src/lib/page-appearance.js";
import { flushAllSaves } from "../src/lib/pending-saves.js";
import { reloadAfterCrash, safeErrorName, withoutRenderCrash } from "../src/lib/root-error.js";
import { installUiStateMirror } from "../src/lib/ui-state.js";

class MemoryStorage {
  private data = new Map<string, string>();
  get length() {
    return this.data.size;
  }
  key(index: number) {
    return [...this.data.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.data.set(key, String(value));
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
  clear() {
    this.data.clear();
  }
}

/** A fresh class per test, so patching its prototype never leaks. */
function storage(entries: Record<string, string> = {}): Storage {
  const Fresh = class extends MemoryStorage {};
  const instance = new Fresh() as unknown as Storage;
  for (const [key, value] of Object.entries(entries)) instance.setItem(key, value);
  return instance;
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

/** #e6zd94ma: Reload must send the cleared last page before it reloads (the desktop mirror). */
describe("reloadAfterCrash", () => {
  it("clears the last page, asks for the landing page, flushes it, then reloads", async () => {
    const local = storage({ "gumply:last-page": JSON.stringify({ "/vaults/a": "Sketch" }) });
    const events: string[] = [];
    const puts: unknown[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        puts.push(JSON.parse(String(init.body)));
        events.push("flush");
      }
      return new Response("{}", { status: 200 });
    });
    // The desktop app mirrors gumply:* through this saver (#c7fzzxk8).
    installUiStateMirror(local, fetchImpl as unknown as typeof fetch);

    await reloadAfterCrash({
      clearLastPage: () => clearLastPage("/vaults/a", local),
      requestLandingPage: () => events.push("landing"),
      flush: () => flushAllSaves(2000),
      goHome: () => events.push("home"),
      reload: () => events.push("reload"),
    });

    expect(events).toEqual(["landing", "flush", "home", "reload"]);
    expect(puts).toEqual([{ set: {}, remove: ["gumply:last-page"] }]);
    expect(JSON.parse(local.getItem("gumply:last-page") ?? "{}")).toEqual({});
  });

  it("still reloads when the flush fails", async () => {
    const events: string[] = [];
    await reloadAfterCrash({
      clearLastPage: () => events.push("clear"),
      requestLandingPage: () => events.push("landing"),
      flush: () => Promise.reject(new Error("offline")),
      goHome: () => events.push("home"),
      reload: () => events.push("reload"),
    });
    expect(events).toEqual(["clear", "landing", "home", "reload"]);
  });
});
