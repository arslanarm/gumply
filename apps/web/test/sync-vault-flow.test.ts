import { linkSummaryText } from "@gumply/sync-engine/link-plan";
import { describe, expect, it } from "vitest";
import { canChoose, createVaultFlow, linkSummary, syncErrorKey, vaultRow, waitForVault } from "../src/lib/sync-vault-flow.js";

describe("U-1: detection gates turning on", () => {
  it("block has no way forward, warn needs the not-synced tick", () => {
    expect(canChoose({ tool: "Syncthing", level: "block" }, true)).toBe(false);
    expect(canChoose({ tool: "Dropbox", level: "warn" }, false)).toBe(false);
    expect(canChoose({ tool: "Dropbox", level: "warn" }, true)).toBe(true);
    expect(canChoose("none", false)).toBe(true);
  });

  it("shows an unreadable vault as such and omits a missing count", () => {
    const t = (key: string, args?: Record<string, string | number>) => key === "settings.sync.vault.unreadable" ? "unreadable" : `${args?.device}, ${args?.date}${args?.files === undefined ? "" : ` · ${args.files} files`}`;
    expect(vaultRow({ vaultId: "a", readable: false }, t)).toBe("unreadable");
    expect(vaultRow({ vaultId: "b", readable: true, deviceName: "Laptop", createdAt: "2026-12-03T10:00:00Z" }, t)).not.toContain("files");
  });
});

describe("the name of a vault in the list (#qbasczih)", () => {
  const t = (key: string, args?: Record<string, string | number>) => `${key.split(".").pop()} ${JSON.stringify(args ?? {})}`;
  it("shows the name, or the device and date without one", () => {
    const vault = { vaultId: "a", readable: true, deviceName: "Laptop", createdAt: "2026-12-03T10:00:00Z", fileCount: 3 };
    expect(vaultRow({ ...vault, name: "Home notes" }, t)).toBe('rowNamed {"name":"Home notes","files":3}');
    expect(vaultRow({ ...vault, name: "Home notes", fileCount: undefined }, t)).toBe("Home notes");
    expect(vaultRow(vault, t, "en")).toMatch(/^row \{"device":"Laptop"/);
  });
});

describe("U-2: link preview and confirm", () => {
  it("continue confirms once, cancel leaves no binding", async () => {
    const calls: string[] = [];
    const flow = createVaultFlow(async (command, args) => {
      calls.push(command);
      if (command === "sync.vault.previewLink") return { previewId: "p1", summary: "1,204 the same, 12 will download" };
      return undefined;
    }, "/vault");
    const preview = await flow.preview("v", false);
    expect(preview.summary).toContain("the same");
    expect(await flow.confirm()).toBe(true);
    expect(await flow.confirm()).toBe(false);
    expect(calls.filter((call) => call === "sync.vault.confirmLink")).toHaveLength(1);

    const cancelCalls: string[] = [];
    const cancelFlow = createVaultFlow(async (command) => { cancelCalls.push(command); return { previewId: "p2", summary: "x" }; }, "/vault");
    await cancelFlow.preview("v", false);
    cancelFlow.cancel();
    expect(await cancelFlow.confirm()).toBe(false);
    expect(cancelCalls).not.toContain("sync.vault.confirmLink");
  });
});

describe("L2: a missing keychain has its own message", () => {
  it("storage_unavailable is not the generic error", () => {
    expect(syncErrorKey("storage_unavailable")).toBe("settings.sync.storageUnavailable");
    expect(syncErrorKey("storage_unavailable", { linux: true })).toBe("settings.sync.storageUnavailableLinux");
    expect(syncErrorKey("recovery_mismatch")).toBe("settings.sync.recovery.mismatch");
    expect(syncErrorKey("needs_recovery")).toBe("settings.sync.needsRecovery");
    expect(syncErrorKey("needs_setup")).toBe("settings.sync.needsSetup");
    expect(syncErrorKey("something_else")).toBe("settings.sync.error");
    expect(syncErrorKey(undefined)).toBe("settings.sync.error");
  });
});

describe("U8 nit b: wait for the accepted vault", () => {
  it("polls until the vault appears, then stops", async () => {
    let calls = 0;
    const vault = await waitForVault(async () => {
      calls += 1;
      return calls >= 3 ? [{ vaultId: "v", readable: true }] : [];
    }, "v", { intervalMs: 1, sleep: async () => undefined });
    expect(vault?.vaultId).toBe("v");
    expect(calls).toBe(3);
  });

  it("stops when the dialog closes", async () => {
    let calls = 0;
    const vault = await waitForVault(async () => { calls += 1; return []; }, "v", { sleep: async () => undefined, shouldStop: () => calls >= 2 });
    expect(vault).toBeNull();
    expect(calls).toBe(2);
  });

  it("gives up at the deadline", async () => {
    let calls = 0;
    const vault = await waitForVault(async () => { calls += 1; return []; }, "v", { timeoutMs: 0, sleep: async () => undefined });
    expect(vault).toBeNull();
    expect(calls).toBe(1);
  });
});

describe("the link preview's counts", () => {
  it("are said in the app's language, whatever the engine writes", () => {
    const t = (key: string, args?: Record<string, string | number>) => `${key} ${JSON.stringify(args)}`;
    expect(linkSummary(linkSummaryText({ same: 12, download: 3, upload: 2, differ: 1 }), t))
      .toBe('settings.sync.vault.linkSummary {"same":"12","download":"3","upload":"2","differ":"1"}');
    expect(linkSummary("something else", t)).toBe("something else");
  });
});
