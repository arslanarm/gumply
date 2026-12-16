import { describe, expect, it } from "vitest";
import { liveReopenNeedsReload, samePageBody } from "../src/lib/live-reopen-refresh.js";

describe("#89eck9ze live reopen refresh", () => {
  it("treats a different disk version as a change even when its clock stamp is earlier", () => {
    const loaded = "2026-12-15T22:00:00.000Z";
    const endCommitFromDeviceBehind = "2026-12-15T21:00:00.000Z";
    expect(liveReopenNeedsReload(loaded, endCommitFromDeviceBehind)).toBe(true);
  });

  it("does not reload for the version this page already has (including after our own flush)", () => {
    expect(liveReopenNeedsReload("v-1", "v-1")).toBe(false);
    expect(liveReopenNeedsReload("v-1", "v-2")).toBe(true);
  });
});

describe("#89eck9ze samePageBody", () => {
  it("treats a body changed after the room ended as different; line-ending/trailing-newline noise as same", () => {
    expect(samePageBody("First line.\n\nSecond line. fromA", "First line.\r\n\r\nSecond line. fromA\r\n")).toBe(true);
    expect(samePageBody("Second line. fromA A-after-end", "Second line. fromA")).toBe(false);
  });
});
