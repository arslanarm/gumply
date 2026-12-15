import { describe, expect, it, vi } from "vitest";
import { createLiveBridgeGate } from "../../src/sync/live-ready.js";
import { createC3Handlers, LIVE_BRIDGE_WAIT_MS } from "../../src/sync/bridge-handlers.js";

describe("#itkqkghg: the live bridge setup gate", () => {
  it("is pending from begin until finish, then holds the bridge, and clear resolves pending as null", async () => {
    const gate = createLiveBridgeGate();
    await expect(gate.wait()).resolves.toBeNull();
    const finish = gate.begin();
    let settled = false;
    const waiting = gate.wait().then((live) => { settled = true; return live; });
    await Promise.resolve();
    expect(settled).toBe(false);
    const bridge = { open: async () => ({ sessionId: "s", role: "seed" as const }) } as never;
    finish(bridge);
    await expect(waiting).resolves.toBe(bridge);
    await expect(gate.wait()).resolves.toBe(bridge);
    const next = gate.begin();
    const second = gate.wait();
    gate.clear();
    await expect(second).resolves.toBeNull();
    next(null);
  });

  it("a second begin takes over the pending promise: an already-waiting open gets the new bridge, not null", async () => {
    const gate = createLiveBridgeGate();
    const oldFinish = gate.begin();
    const oldWait = gate.wait();
    let settled = false;
    void oldWait.then(() => { settled = true; });
    const newFinish = gate.begin();
    const newWait = gate.wait();
    oldFinish(null);
    await Promise.resolve();
    expect(settled).toBe(false);
    const fresh = {} as never;
    newFinish(fresh);
    await expect(oldWait).resolves.toBe(fresh);
    await expect(newWait).resolves.toBe(fresh);
  });

  it("sync.live.open refuses a bridge from another vault after the wait", async () => {
    let opened = false;
    const bridge = {
      vaultId: "vault-a",
      open: async () => {
        opened = true;
        return { sessionId: "s", role: "seed" as const };
      },
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      outsideWrite: async () => undefined,
      end: async () => undefined,
      closeAll: async () => undefined,
      moved: () => [],
    };
    const handlers = createC3Handlers({
      setup: { state: async () => ({}) } as never,
      publish: () => undefined,
      live: () => null,
      liveReady: async () => bridge,
      host: () => ({ bindingFor: async () => ({ vaultId: "vault-b" }) }) as never,
      currentRoot: () => "/vault-b",
      liveFileId: async () => "f",
      liveReadOnly: () => false,
      liveEnabled: () => true,
    });
    await expect(handlers["sync.live.open"]!({ path: "N.md" })).rejects.toMatchObject({ code: "not_ready" });
    expect(opened).toBe(false);
  });

  it("sync.live.open stops waiting for a setup that never settles and reports not_ready", async () => {
    vi.useFakeTimers();
    try {
      const handlers = createC3Handlers({
        setup: { state: async () => ({}) } as never,
        publish: () => undefined,
        live: () => null,
        liveReady: () => new Promise(() => undefined),
        liveFileId: async () => "f",
        liveReadOnly: () => false,
        liveEnabled: () => true,
      });
      const opening = handlers["sync.live.open"]!({ path: "N.md" });
      const expectation = expect(opening).rejects.toMatchObject({ code: "not_ready" });
      await vi.advanceTimersByTimeAsync(LIVE_BRIDGE_WAIT_MS);
      await expectation;
    } finally {
      vi.useRealTimers();
    }
  });
});
