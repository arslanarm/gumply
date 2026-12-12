import { describe, expect, it } from "vitest";
import { createLiveFolderGuard } from "../../src/sync/live-folder-guard.js";

describe("a folder replaced while a live page is open (#a5zrq658)", () => {
  const guard = () => {
    let closed = 0;
    return { guard: createLiveFolderGuard(() => { closed += 1; }), closed: () => closed };
  };

  it("closes the live bridge on the round that finds it", () => {
    const g = guard();
    g.guard.opened("v1");
    g.guard.onState({ vaultId: "v1", error: "folder_replaced" });
    expect(g.closed()).toBe(1);
    // Once: each later round ends the same way, and the bridge is already gone.
    g.guard.onState({ vaultId: "v1", error: "folder_replaced" });
    expect(g.closed()).toBe(1);
  });

  it("leaves it open for other errors, other vaults, or when none is open", () => {
    const g = guard();
    g.guard.onState({ vaultId: "v1", error: "folder_replaced" });
    g.guard.opened("v1");
    g.guard.onState({ vaultId: "v1", error: "folder_missing" });
    g.guard.onState({ vaultId: "v1" });
    g.guard.onState({ vaultId: "v2", error: "folder_replaced" });
    expect(g.closed()).toBe(0);
    g.guard.closed();
    g.guard.onState({ vaultId: "v1", error: "folder_replaced" });
    expect(g.closed()).toBe(0);
  });
});
