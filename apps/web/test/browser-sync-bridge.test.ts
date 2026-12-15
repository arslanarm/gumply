import { afterEach, describe, expect, it, vi } from "vitest";
import { installBrowserSyncBridge } from "../src/lib/browser-sync-bridge.js";
import { syncCommand } from "../src/lib/sync-bridge.js";

describe("B10b browser sync bridge install", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("does not install without the Worker transport", () => {
    const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
    vi.stubGlobal("sessionStorage", storage);
    const window = { sessionStorage: storage } as Record<string, unknown>;
    vi.stubGlobal("window", window);
    installBrowserSyncBridge();
    expect(window.gumplySync).toBeUndefined();
  });

  it("syncCommand keeps the refused flag from the bridge response", async () => {
    const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
    vi.stubGlobal("sessionStorage", storage);
    const window = {
      sessionStorage: storage,
      gumplySync: { command: async () => ({ ok: false, error: "brand_new_refusal", refused: true }) },
    } as Record<string, unknown>;
    vi.stubGlobal("window", window);
    await expect(syncCommand("sync.live.open", { path: "A.md" })).rejects.toMatchObject({ code: "brand_new_refusal", refused: true });
  });
});
