import { describe, expect, it } from "vitest";
import { liveLagStats, type LiveClock } from "../../../../packages/sync-engine/src/live/live-lag";
import { errorName } from "../../../../packages/sync-engine/src/live/live-sessions";

/** A clock the test moves by hand. */
function fakeClock() {
  let time = 0;
  let timers: Array<{ at: number; run: () => void; handle: number }> = [];
  let next = 0;
  const clock: LiveClock = {
    now: () => time,
    setTimeout: (run, ms) => {
      next += 1;
      timers.push({ at: time + ms, run, handle: next });
      return next;
    },
    clearTimeout: (handle) => { timers = timers.filter((timer) => timer.handle !== handle); },
  };
  const advance = (ms: number) => {
    time += ms;
    for (const timer of timers.filter((t) => t.at <= time)) {
      timers = timers.filter((t) => t !== timer);
      timer.run();
    }
  };
  return { clock, advance, pending: () => timers.length };
}

describe("#ew4nn2je: live lag stats", () => {
  it("logs p50, max and count per window for each side, then nothing while quiet", () => {
    const logs: string[] = [];
    const { clock, advance, pending } = fakeClock();
    const stats = liveLagStats({ log: (code) => logs.push(code), clock, windowMs: 10_000 });
    for (const ms of [5, 1, 40, 3, 2.6]) stats.sent(ms);
    stats.received(7, 1_000);
    stats.received(1, 1_030);
    stats.received(900, 1_400);
    expect(logs).toEqual([]);
    advance(10_000);
    expect(logs).toEqual(["live_send_lag_ms:3:40:5", "live_recv_lag_ms:7:900:3:370"]);
    advance(60_000);
    expect(logs).toHaveLength(2);
    stats.sent(8);
    stats.received(4, 100_000);
    advance(10_000);
    // A new window starts from nothing: the earlier 370 ms gap isn't in it.
    expect(logs.slice(2)).toEqual(["live_send_lag_ms:8:8:1", "live_recv_lag_ms:4:4:1:0"]);
  });

  it("doesn't count a quiet spell as a gap, and stop() logs what is pending", () => {
    const logs: string[] = [];
    const { clock, advance, pending } = fakeClock();
    const stats = liveLagStats({ log: (code) => logs.push(code), clock, windowMs: 10_000 });
    stats.received(2, 0);
    stats.received(2, 50_000);
    stats.received(2, 50_020);
    stats.stop();
    expect(logs).toEqual(["live_recv_lag_ms:2:2:3:20"]);
    // Its timer is gone with it.
    expect(pending()).toBe(0);
    advance(20_000);
    expect(logs).toHaveLength(1);
  });
});

describe("#ew4nn2je: an error in a log code", () => {
  it("is its name only, and a name that isn't a plain word is just Error", () => {
    expect(errorName(Object.assign(new Error("no space in /home/someone/vault"), { name: "QuotaExceededError" }))).toBe("QuotaExceededError");
    expect(errorName(Object.assign(new Error("x"), { name: "/home/someone/vault" }))).toBe("Error");
    expect(errorName("a string thrown")).toBe("Error");
  });
});
