import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveLagStats } from "../../../../packages/sync-engine/src/live/live-lag";
import { errorName } from "../../../../packages/sync-engine/src/live/live-sessions";

describe("#ew4nn2je: live lag stats", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("logs p50, max and count per window for each side, then nothing while quiet", () => {
    const logs: string[] = [];
    const stats = liveLagStats({ log: (code) => logs.push(code), windowMs: 10_000 });
    for (const ms of [5, 1, 40, 3, 2.6]) stats.sent(ms);
    stats.received(7, 1_000);
    stats.received(1, 1_030);
    stats.received(900, 1_400);
    expect(logs).toEqual([]);
    vi.advanceTimersByTime(10_000);
    expect(logs).toEqual(["live_send_lag_ms:3:40:5", "live_recv_lag_ms:7:900:3:370"]);
    vi.advanceTimersByTime(60_000);
    expect(logs).toHaveLength(2);
    stats.sent(8);
    stats.received(4, 100_000);
    vi.advanceTimersByTime(10_000);
    // A new window starts from nothing: the earlier 370 ms gap isn't in it.
    expect(logs.slice(2)).toEqual(["live_send_lag_ms:8:8:1", "live_recv_lag_ms:4:4:1:0"]);
  });

  it("doesn't count a quiet spell as a gap, and stop() logs what is pending", () => {
    const logs: string[] = [];
    const stats = liveLagStats({ log: (code) => logs.push(code), windowMs: 10_000 });
    stats.received(2, 0);
    stats.received(2, 50_000);
    stats.received(2, 50_020);
    stats.stop();
    expect(logs).toEqual(["live_recv_lag_ms:2:2:3:20"]);
    vi.advanceTimersByTime(20_000);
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
