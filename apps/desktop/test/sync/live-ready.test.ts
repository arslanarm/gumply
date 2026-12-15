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

  it("a new begin before an old finish resolves each waiter with its own setup", async () => {
    const gate = createLiveBridgeGate();
    const oldFinish = gate.begin();
    const oldWait = gate.wait();
    const newFinish = gate.begin();
    const newWait = gate.wait();
    const old = {} as never;
    const fresh = {} as never;
    oldFinish(old);
    await expect(oldWait).resolves.toBe(old);
    newFinish(fresh);
    await expect(newWait).resolves.toBe(fresh);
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
