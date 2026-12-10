import { describe, expect, it } from "vitest";
import { currentRailVault, settleOpening, type VaultRailEntry } from "../src/lib/vault-rail.js";

function entry(path: string, current: boolean): VaultRailEntry {
  return { path, name: path, current, status: "off" };
}

describe("vault rail (#5iyfksze, #u2cjtuku)", () => {
  it("reads the current vault from the rail list", () => {
    expect(currentRailVault([entry("/a", false), entry("/b", true)])).toBe("/b");
    expect(currentRailVault([entry("/a", false)])).toBeNull();
    expect(currentRailVault([])).toBeNull();
  });

  it("clears a generic Opening… once an update shows the same current vault", () => {
    // A menu switch answered "switching", then the user kept editing (no reload).
    expect(settleOpening("", "/a", [entry("/a", true), entry("/b", false)])).toBeNull();
  });

  it("keeps Opening… while the update shows another vault or a specific target", () => {
    // The switch is heading to /b: the window will reload, don't enable the rail yet.
    expect(settleOpening("", "/a", [entry("/a", false), entry("/b", true)])).toBe("");
    // No current vault in the update yet.
    expect(settleOpening("", null, [entry("/a", true)])).toBe("");
    // The rail's own click shows a named target until the page reloads.
    expect(settleOpening("/b", "/a", [entry("/a", true)])).toBe("/b");
  });
});
