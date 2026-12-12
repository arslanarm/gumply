/** #rhvuk939: this browser's switch for live editing, checked before anything reaches the Worker. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent: string[] = [];
vi.mock("../src/api/worker-transport.js", () => ({
  workerTransportEnabled: () => true,
  onWorkerSyncState: () => () => undefined,
  workerCommand: async (name: string) => {
    sent.push(name);
    return { sessionId: "s1", role: "seed" };
  },
}));
vi.mock("../src/lib/browser-auth-session.js", () => ({ isSharedComputer: () => false }));

const { installBrowserSyncBridge } = await import("../src/lib/browser-sync-bridge.js");
const { liveEditingOn, setLiveEditingOn } = await import("../src/lib/live-editing-setting.js");

type Bridge = { command(name: string, args?: unknown): Promise<{ ok?: boolean; error?: string }> };

describe("live editing switch in this browser (#rhvuk939)", () => {
  let window: { gumplySync?: Bridge };
  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    window = {};
    vi.stubGlobal("window", window);
    sent.length = 0;
    installBrowserSyncBridge();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is on unless turned off here", () => {
    expect(liveEditingOn()).toBe(true);
    setLiveEditingOn(false);
    expect(liveEditingOn()).toBe(false);
    setLiveEditingOn(true);
    expect(liveEditingOn()).toBe(true);
  });

  it("opens live pages while on", async () => {
    await expect(window.gumplySync!.command("sync.live.open", { path: "A.md" })).resolves.toMatchObject({ ok: true });
    expect(sent).toEqual(["sync.live.open"]);
  });

  it("turned off, a page stays a normal page and the Worker isn't asked", async () => {
    setLiveEditingOn(false);
    await expect(window.gumplySync!.command("sync.live.open", { path: "A.md" })).resolves.toEqual({ ok: false, error: "not_live" });
    expect(sent).toEqual([]);
    // A page that is live already can still finish its session.
    await expect(window.gumplySync!.command("sync.live.close", { path: "A.md" })).resolves.toMatchObject({ ok: true });
    expect(sent).toEqual(["sync.live.close"]);
  });
});
