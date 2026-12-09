import { describe, expect, it } from "vitest";
import { mergeNotes, statusLabel, tooLargeLine } from "../src/lib/sync-status-flow.js";

const t = (key: string, args?: Record<string, string | number>) => `${key}${args ? JSON.stringify(args) : ""}`;

describe("U-7 status label", () => {
  it("maps every vault state", () => {
    expect(statusLabel({ state: "syncing" }, t)).toBe("settings.sync.status.syncing");
    expect(statusLabel({ state: "offline" }, t)).toBe("settings.sync.status.offline");
    expect(statusLabel({ state: "paused" }, t)).toBe("settings.sync.status.paused");
    expect(statusLabel({ state: "brake" }, t)).toBe("settings.sync.status.attention");
    expect(statusLabel({ state: "error", error: "device_removed" }, t)).toBe("settings.sync.status.deviceRemoved");
    expect(statusLabel({ state: "idle", lastSyncedAt: "2026-12-08T10:00:00Z" }, t)).toContain("settings.sync.status.syncedAt");
  });
});

describe("U-5 too-large line", () => {
  it("counts the last round and disappears when empty", () => {
    expect(tooLargeLine({ tooLarge: ["a", "b", "c"] }, t)).toContain("3");
    expect(tooLargeLine({ tooLarge: [] }, t)).toBeNull();
  });
});

describe("U-4 came-back notes", () => {
  it("adds each note once and keeps at most 50", () => {
    const note = { fileId: "f1", path: "A.md", device: "Laptop" };
    const first = mergeNotes([], [note]);
    expect(first.fresh).toHaveLength(1);
    const second = mergeNotes(first.all, [note]);
    expect(second.fresh).toHaveLength(0);
    expect(second.all).toHaveLength(1);
    const many = Array.from({ length: 60 }, (_, index) => ({ fileId: `f${index}`, path: `${index}.md`, device: "L" }));
    expect(mergeNotes([], many).all).toHaveLength(50);
  });
});
