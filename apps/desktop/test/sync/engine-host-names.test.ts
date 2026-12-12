import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoundOutcome } from "../../src/sync/engine/loop.js";
import type { Binding } from "../../src/sync/engine/onboarding.js";
import { saveBindings } from "../../src/sync/engine/onboarding.js";
import { SyncEngineHost } from "../../src/sync/engine-host.js";
import { loadMemberNames } from "../../src/sync/member-names.js";

/**
 * #49pimjz8: the member-names cache write is held or failed here, while every
 * other atomic write (bindings, ...) goes through as usual.
 */
const gate = vi.hoisted(() => ({
  hold: null as Promise<void> | null,
  fail: false,
}));

vi.mock("@gumply/sync-engine/fs-retry", async (importOriginal) => {
  const real = await importOriginal<typeof import("@gumply/sync-engine/fs-retry")>();
  return {
    ...real,
    atomicWrite: async (...args: Parameters<typeof real.atomicWrite>) => {
      if (String(args[0]).includes("member-names")) {
        if (gate.hold) await gate.hold;
        if (gate.fail) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }
      return real.atomicWrite(...args);
    },
  };
});

const one: Binding = { localFolder: "/vault", vaultId: "v", accountId: "a", bindingId: "b" };
const outcome = (): RoundOutcome => ({
  applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], uploaded: 0, seq: 0, longAbsent: false, paused: false, drained: false,
});

function hostFor(syncDir: string) {
  const seen: { person?: (account: string) => string | undefined } = {};
  const logs: string[] = [];
  const host = new SyncEngineHost({
    syncDir,
    keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => undefined },
    remote: () => ({
      getVaultInfo: async () => ({ id: "v", keyEpoch: 1, role: "owner" as const }),
      listMembers: async () => [
        { accountId: "a", role: "owner" as const, state: "active" as const, email: "a@example.test" },
        { accountId: "account-b", role: "edit" as const, state: "active" as const, email: "b@example.test" },
      ],
    }) as never,
    storeFor: () => ({}) as never,
    author: { account: "a", device: "d", deviceName: "A" },
    accountId: "a",
    isOpen: () => true,
    log: (code) => logs.push(code),
    runRound: async (params) => { seen.person = params.personNameFor; return outcome(); },
  });
  return { host, seen, logs };
}

let syncDir = "";
afterEach(async () => {
  gate.hold = null;
  gate.fail = false;
  if (syncDir) await rm(syncDir, { recursive: true, force: true });
  syncDir = "";
});

describe("A1: member names are used before their cache is written", () => {
  it("a round knows the name while the cache write is still held", async () => {
    syncDir = await mkdtemp(join(tmpdir(), "gumply-a1-names-"));
    await saveBindings(syncDir, [one]);
    let release!: () => void;
    gate.hold = new Promise((resolve) => { release = resolve; });
    const { host, seen } = hostFor(syncDir);

    const refreshing = host.refreshMemberNames("v");
    await vi.waitFor(async () => {
      await host.run(one);
      expect(seen.person?.("account-b")).toBe("b@example.test");
    });
    expect((await loadMemberNames(syncDir, "v")).size).toBe(0);

    release();
    await refreshing;
    expect((await loadMemberNames(syncDir, "v")).get("account-b")).toBe("b@example.test");
  });

  it("a failed cache write keeps the names in memory and logs a code", async () => {
    syncDir = await mkdtemp(join(tmpdir(), "gumply-a1-names-"));
    await saveBindings(syncDir, [one]);
    gate.fail = true;
    const { host, seen, logs } = hostFor(syncDir);

    await host.refreshMemberNames("v");
    await host.run(one);
    expect(seen.person?.("account-b")).toBe("b@example.test");
    expect(logs).toContain("member_names_cache_failed");
    expect((await loadMemberNames(syncDir, "v")).size).toBe(0);
  });
});
