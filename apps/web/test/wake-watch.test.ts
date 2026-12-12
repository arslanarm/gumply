import { describe, expect, it } from "vitest";
import { WakeWatch, type WakeReason } from "../src/engine/sync/wake-watch.js";

function watch() {
  let now = 1_000_000;
  let tick: (() => void) | null = null;
  const calls: Array<WakeReason | "offline"> = [];
  const wakeWatch = new WakeWatch({
    wake: (reason) => calls.push(reason),
    offline: () => calls.push("offline"),
    tickMs: 5_000,
    hiddenMs: 30_000,
    now: () => now,
    setInterval: (callback) => { tick = callback; return 1; },
    clearInterval: () => { tick = null; },
  });
  return {
    wakeWatch,
    calls,
    /** Time passes, with a tick at its end (as the interval fires). */
    pass(ms: number) {
      now += ms;
      tick?.();
    },
    later(ms: number) { now += ms; },
    get ticking() { return tick !== null; },
  };
}

describe("the Worker's wake watch (#acbkcdbh)", () => {
  it("a tick far later than its interval is a sleep; ticks on time are not", () => {
    const parts = watch();
    parts.wakeWatch.start();
    for (let beat = 0; beat < 20; beat += 1) parts.pass(5_000);
    // A late tick, but under twice the interval (a busy Worker): not a sleep.
    parts.pass(9_000);
    expect(parts.calls).toEqual([]);
    parts.pass(11_000);
    expect(parts.calls).toEqual(["slept"]);
    parts.pass(5_000);
    expect(parts.calls).toEqual(["slept"]);
  });

  it("a sleep seen while hidden (timers may be throttled) drops nothing until the tab is visible again", () => {
    const parts = watch();
    parts.wakeWatch.start();
    parts.wakeWatch.visibility(false);
    parts.pass(60_000);
    expect(parts.calls).toEqual([]);
    parts.later(1_000);
    parts.wakeWatch.visibility(true);
    expect(parts.calls).toEqual(["visible"]);
  });

  it("visible again after a while hidden replaces the socket; a short look away does not", () => {
    const parts = watch();
    parts.wakeWatch.start();
    parts.wakeWatch.visibility(false);
    parts.later(10_000);
    parts.wakeWatch.visibility(true);
    expect(parts.calls).toEqual([]);
    parts.wakeWatch.visibility(false);
    parts.later(30_000);
    parts.wakeWatch.visibility(true);
    expect(parts.calls).toEqual(["visible"]);
    // The same state twice is no change.
    parts.wakeWatch.visibility(true);
    expect(parts.calls).toEqual(["visible"]);
  });

  it("offline takes the socket down; online replaces it", () => {
    const parts = watch();
    parts.wakeWatch.network(false);
    parts.wakeWatch.network(true);
    expect(parts.calls).toEqual(["offline", "online"]);
  });

  it("stop ends the ticks", () => {
    const parts = watch();
    parts.wakeWatch.start();
    expect(parts.ticking).toBe(true);
    parts.wakeWatch.stop();
    expect(parts.ticking).toBe(false);
  });
});
