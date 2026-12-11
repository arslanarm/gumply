import { describe, expect, it } from "vitest";
import { reorderRecentVaults, vaultRailInitial, vaultRailName, vaultRailStatus } from "../src/vault-rail";

describe("vault rail (#5iyfksze)", () => {
  it("shows the folder name and its first character", () => {
    expect(vaultRailName("/home/me/Gumply Notes")).toBe("Gumply Notes");
    expect(vaultRailName("/home/me/Заметки/")).toBe("Заметки");
    expect(vaultRailInitial("заметки")).toBe("З");
    expect(vaultRailInitial("  notes")).toBe("N");
    expect(vaultRailInitial("")).toBe("•");
  });

  it("accepts only a full permutation when reordering", () => {
    const recents = ["/a", "/b", "/c"];
    expect(reorderRecentVaults(recents, ["/c", "/a", "/b"])).toEqual(["/c", "/a", "/b"]);
    // Trailing slashes and `..` spell the same folder.
    expect(reorderRecentVaults(recents, ["/c/", "/a", "/b"])).toEqual(["/c/", "/a", "/b"]);
    // A stale or foreign order leaves the list alone.
    expect(reorderRecentVaults(recents, ["/c", "/a"])).toEqual(recents);
    expect(reorderRecentVaults(recents, ["/c", "/a", "/b", "/d"])).toEqual(recents);
    expect(reorderRecentVaults(recents, ["/c", "/a", "/a"])).toEqual(recents);
    expect(reorderRecentVaults(recents, ["/c", "/a", "/d"])).toEqual(recents);
  });

  it("maps a binding's last state to the rail dot", () => {
    expect(vaultRailStatus(undefined, false)).toBe("off");
    expect(vaultRailStatus("idle", true)).toBe("synced");
    expect(vaultRailStatus("syncing", true)).toBe("syncing");
    expect(vaultRailStatus("pending", true)).toBe("syncing");
    expect(vaultRailStatus("brake", true)).toBe("attention");
    expect(vaultRailStatus("error", true)).toBe("attention");
    expect(vaultRailStatus("offline", true)).toBe("attention");
    expect(vaultRailStatus("paused", true)).toBe("attention");
    expect(vaultRailStatus("removed", true)).toBe("attention");
    expect(vaultRailStatus("left", true)).toBe("attention");
  });
});
