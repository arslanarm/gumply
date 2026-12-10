import { describe, expect, it } from "vitest";
import { closeOpenBinding, closeOldVault, runOpenVaultRound } from "../../src/sync/host-start.js";
import { SyncEngineHost } from "../../src/sync/engine-host.js";
import { saveBindings } from "../../src/sync/engine/onboarding.js";

describe("W3 vault-open trigger", () => {
  it("runs once for the bound open vault, after the host is ready", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const binding = { localFolder: "/vault", vaultId: "v", accountId: "a", bindingId: "b" };
    const host = {
      bindingFor: async (root: string) => (root === "/vault" ? binding : undefined),
      open: () => undefined,
      run: async (b: typeof binding) => { calls.push(b.bindingId); },
    } as never;
    const done = runOpenVaultRound({ ready, host: () => host, openPath: () => "/vault", log: () => undefined });
    expect(calls).toEqual([]);
    release();
    await done;
    expect(calls).toEqual(["b"]);
  });

  it("a switch closes A's binding and runs B on the same host", async () => {
    const closed: string[] = [];
    const runs: string[] = [];
    const bindingA = { localFolder: "/a", vaultId: "a", accountId: "a", bindingId: "ba" };
    const bindingB = { localFolder: "/b", vaultId: "b", accountId: "a", bindingId: "bb" };
    const host = {
      bindingFor: async (root: string) => (root === "/a" ? bindingA : root === "/b" ? bindingB : undefined),
      close: async (b: typeof bindingA) => { closed.push(b.bindingId); },
      open: () => undefined,
      run: async (b: typeof bindingA) => { runs.push(b.bindingId); },
    } as never;
    await closeOldVault(host, "/a");
    await runOpenVaultRound({ ready: Promise.resolve(), host: () => host, openPath: () => "/b", log: () => undefined });
    expect(closed).toEqual(["ba"]);
    expect(runs).toEqual(["bb"]);
  });

  it("A → B → A gives A a round again on the same host", async () => {
    const runs: string[] = [];
    const closed = new Set<string>();
    const bindings: Record<string, { localFolder: string; vaultId: string; accountId: string; bindingId: string }> = {
      "/a": { localFolder: "/a", vaultId: "a", accountId: "a", bindingId: "ba" },
      "/b": { localFolder: "/b", vaultId: "b", accountId: "a", bindingId: "bb" },
    };
    const host = {
      bindingFor: async (root: string) => bindings[root],
      close: async (b: { vaultId: string }) => { closed.add(b.vaultId); },
      open: (b: { vaultId: string }) => { closed.delete(b.vaultId); },
      run: async (b: { vaultId: string; bindingId: string }) => {
        if (closed.has(b.vaultId)) throw new Error("closed");
        runs.push(b.bindingId);
      },
    } as never;
    const round = (path: string) => runOpenVaultRound({ ready: Promise.resolve(), host: () => host, openPath: () => path, log: () => undefined });
    await round("/a");
    await closeOldVault(host, "/a");
    await round("/b");
    await closeOldVault(host, "/b");
    await round("/a");
    expect(runs).toEqual(["ba", "bb", "ba"]);
  });

  it("A → B → A gives A a round again with the real SyncEngineHost", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const syncDir = await mkdtemp(join(tmpdir(), "gumply-aba-"));
    const bindingA = { localFolder: "/a", vaultId: "va", accountId: "a", bindingId: "ba" };
    const bindingB = { localFolder: "/b", vaultId: "vb", accountId: "a", bindingId: "bb" };
    await saveBindings(syncDir, [bindingA, bindingB]);
    const rounds: string[] = [];
    const engine = new SyncEngineHost({
      syncDir,
      keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32).fill(1)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => undefined },
      remote: () => ({}) as never,
      storeFor: () => ({}) as never,
      author: { account: "a", device: "d", deviceName: "D" },
      accountId: "a",
      runRound: async (params) => {
        rounds.push(params.vaultId);
        return { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], uploaded: 0, seq: 0, longAbsent: false, paused: false, drained: false };
      },
    });
    const round = (path: string) => runOpenVaultRound({ ready: Promise.resolve(), host: () => engine, openPath: () => path, log: () => undefined });
    await round("/a");
    await closeOldVault(engine, "/a");
    await round("/b");
    await closeOldVault(engine, "/b");
    await round("/a");
    expect(rounds).toEqual(["va", "vb", "va"]);
  });

  it("a hung close on A still opens B within the bound", async () => {
    const runs: string[] = [];
    const bindingB = { localFolder: "/b", vaultId: "b", accountId: "a", bindingId: "bb" };
    const host = {
      bindingFor: async (root: string) => (root === "/b" ? bindingB : { localFolder: "/a", vaultId: "a", accountId: "a", bindingId: "ba" }),
      close: () => new Promise<void>(() => undefined),
      open: () => undefined,
      run: async (b: typeof bindingB) => { runs.push(b.bindingId); },
    } as never;
    const started = Date.now();
    await closeOpenBinding(host, "/a", () => undefined, 20);
    await runOpenVaultRound({ ready: Promise.resolve(), host: () => host, openPath: () => "/b", log: () => undefined });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(runs).toEqual(["bb"]);
  });

  it("runs no round for an unbound or closed vault", async () => {
    let runs = 0;
    const host = { bindingFor: async () => undefined, run: async () => { runs += 1; } } as never;
    await runOpenVaultRound({ ready: Promise.resolve(), host: () => host, openPath: () => "/vault", log: () => undefined });
    await runOpenVaultRound({ ready: Promise.resolve(), host: () => host, openPath: () => null, log: () => undefined });
    expect(runs).toBe(0);
  });
});
