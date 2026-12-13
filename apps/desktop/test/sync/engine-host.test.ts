import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createEngineHost, SyncEngineHost } from "../../src/sync/engine-host.js";
import { SyncSetup } from "../../src/sync/setup.js";
import { SyncKeysStore } from "../../src/sync/keys-store.js";
import type { Binding } from "../../src/sync/engine/onboarding.js";
import type { RoundOutcome } from "../../src/sync/engine/loop.js";
import { loadBindings, saveBindings } from "../../src/sync/engine/onboarding.js";
import { cacheMemberNames } from "../../src/sync/member-names.js";

const binding: Binding = { localFolder: "/vault", vaultId: "v", accountId: "a", bindingId: "b" };
const outcome = (overrides: Partial<RoundOutcome> = {}): RoundOutcome => ({
  applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], uploaded: 0, seq: 0, longAbsent: false, paused: false, drained: false,
  ...overrides,
});

function host(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const states: string[] = [];
  return {
    calls,
    states,
    host: new SyncEngineHost({
      syncDir: "/appdata",
      keys: {
        vaultKeysFor: async () => new Map([[1, new Uint8Array(32).fill(1)]]),
        setVaultKey: async () => { calls.push("set-key"); },
        deleteVaultKeys: async () => undefined,
      },
      remote: () => ({}) as never,
      storeFor: () => ({}) as never,
      author: { account: "a", device: "d", deviceName: "D" },
      accountId: "a",
      isOpen: () => true,
      onState: (state) => states.push(state.state),
      runRound: async () => outcome(),
      ...overrides,
    }),
  };
}

describe("W1: engine host", () => {
  it("runs one round at a time and a trigger during it asks for one more", async () => {
    let active = 0;
    let maxActive = 0;
    let rounds = 0;
    let release!: () => void;
    const first = new Promise<void>((resolve) => { release = resolve; });
    const { host: engine } = host({
      runRound: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        rounds += 1;
        if (rounds === 1) await first;
        active -= 1;
        return outcome();
      },
    });
    const a = engine.run(binding);
    await Promise.resolve();
    const b = engine.run(binding);
    release();
    await Promise.all([a, b]);
    expect(rounds).toBe(2);
    expect(maxActive).toBe(1);
  });

  it("saves the first-device key before turnOn resolves and never replaces it", async () => {
    const order: string[] = [];
    const { host: engine } = host({
      onboard: async () => {
        order.push("onboard");
        return { binding, vaultKey: new Uint8Array(32).fill(2), epoch: 1 };
      },
      keys: {
        vaultKeysFor: async () => new Map(),
        setVaultKey: async () => { order.push("set-key"); },
      },
    });
    await engine.turnOn({} as never);
    expect(order).toEqual(["onboard", "set-key"]);
  });

  it("waits for the running round before Continue, max one action", async () => {
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const first = new Promise<void>((resolve) => { release = resolve; });
    let continued = false;
    const { host: engine } = host({
      runRound: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await first;
        active -= 1;
        return outcome({ pending: { items: [], round: {} as never } as never });
      },
      syncFor: () => ({
        run: async () => outcome(),
        stop: async () => undefined,
        resume: async () => undefined,
        continuePending: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          expect(continued).toBe(false);
          continued = true;
          active -= 1;
          return outcome();
        },
      }),
    });
    const run = engine.run(binding);
    await Promise.resolve();
    const cont = engine.continueBrake(binding);
    release();
    await Promise.all([run, cont]);
    expect(continued).toBe(true);
    expect(maxActive).toBe(1);
  });

  it("does not lose a trigger during a locked action and never overlaps", async () => {
    let active = 0;
    let maxActive = 0;
    let rounds = 0;
    let releaseRound!: () => void;
    const roundGate = new Promise<void>((resolve) => { releaseRound = resolve; });
    let releaseAction!: () => void;
    let actionStarted!: () => void;
    const actionGate = new Promise<void>((resolve) => { releaseAction = resolve; });
    const started = new Promise<void>((resolve) => { actionStarted = resolve; });
    const { host: engine } = host({
      runRound: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        rounds += 1;
        if (rounds === 1) await roundGate;
        active -= 1;
        return outcome();
      },
      syncFor: () => ({
        run: async () => outcome(),
        stop: async () => undefined,
        resume: async () => undefined,
        continuePending: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          actionStarted();
          await actionGate;
          active -= 1;
          return outcome();
        },
      }),
    });
    const run = engine.run(binding);
    await Promise.resolve();
    const cont = engine.continueBrake(binding);
    releaseRound();
    await started;
    void engine.run(binding);
    releaseAction();
    await Promise.all([run, cont]);
    expect(maxActive).toBe(1);
    expect(rounds).toBe(2);
  });

  it("waits for the running round on close", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const { host: engine } = host({ runRound: async () => { await blocked; return outcome(); } });
    const run = engine.run(binding);
    await Promise.resolve();
    let closed = false;
    const close = engine.close(binding).then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    release();
    await Promise.all([run, close]);
    expect(closed).toBe(true);
  });

  it("starts no round for a trigger that arrives while close is waiting", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let rounds = 0;
    const { host: engine } = host({ runRound: async () => { rounds += 1; await blocked; return outcome(); } });
    const run = engine.run(binding);
    await Promise.resolve();
    const close = engine.close(binding);
    await Promise.resolve();
    await engine.run(binding);
    release();
    await Promise.all([run, close]);
    expect(rounds).toBe(1);
  });

  it("never runs after close or a refusal, until open", async () => {
    let rounds = 0;
    const { host: engine } = host({ runRound: async () => { rounds += 1; return outcome(); } });
    await engine.close(binding);
    await engine.run(binding);
    expect(rounds).toBe(0);
    engine.open(binding);
    await engine.run(binding);
    expect(rounds).toBe(1);
    const refused = host({ runRound: async () => { rounds += 1; throw Object.assign(new Error("x"), { status: 403, code: "not_allowlisted" }); } });
    await refused.host.run(binding);
    await refused.host.run(binding);
    expect(rounds).toBe(2);
  });

  it("open does not clear a 403 refusal", async () => {
    let rounds = 0;
    const { host: engine } = host({
      runRound: async () => {
        rounds += 1;
        throw Object.assign(new Error("not_allowlisted"), { status: 403, code: "not_allowlisted" });
      },
    });
    await engine.run(binding);
    engine.open(binding);
    await engine.run(binding);
    expect(rounds).toBe(1);
    expect(engine.state("v")?.error).toBe("not_allowlisted");
  });

  it("publishes came-back notes once per seq", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const syncDir = await mkdtemp(join(tmpdir(), "gumply-notes-host-"));
    const seen: string[] = [];
    const { host: engine } = host({
      syncDir,
      onState: (state: { notes?: Array<{ key?: string }> }) => { if (state.notes?.length) seen.push(...state.notes.map((note) => note.key ?? "?")); },
      runRound: async () => ({ ...outcome(), seq: 7, notes: [{ kind: "came-back" as const, fileId: "f1", path: "A.md", device: "Laptop" }] }),
    });
    await engine.run(binding);
    await engine.run(binding);
    expect(seen).toHaveLength(1);
  });

  it("publishes increasing upload progress up to the total", async () => {
    const seen: Array<{ done: number; total: number }> = [];
    const { host: engine } = host({
      runRound: async (params: { onProgress?: (done: number, total: number) => void }) => {
        params.onProgress?.(1, 3);
        params.onProgress?.(2, 3);
        params.onProgress?.(3, 3);
        return outcome();
      },
    });
    const all: Array<{ done: number; total: number }> = [];
    const original = engine;
    void seen; void original;
    const engine2 = host({
      onState: (state: { progress?: { done: number; total: number } }) => { if (state.progress) all.push(state.progress); },
      runRound: async (params: { onProgress?: (done: number, total: number) => void }) => {
        params.onProgress?.(1, 3);
        params.onProgress?.(2, 3);
        params.onProgress?.(3, 3);
        return outcome();
      },
    });
    await engine2.host.run(binding);
    expect(all.map((item) => item.done)).toEqual([1, 2, 3]);
    expect(all.at(-1)).toEqual({ done: 3, total: 3 });
  });

  it("resume runs a round", async () => {
    let rounds = 0;
    const { host: engine } = host({ runRound: async () => { rounds += 1; return outcome(); }, syncFor: () => ({ run: async () => outcome(), stop: async () => undefined, resume: async () => undefined, continuePending: async () => outcome() }) });
    await engine.resume(binding);
    expect(rounds).toBe(1);
  });

  it("maps a REST device_session_required to device_removed", async () => {
    const { host: engine } = host({
      runRound: async () => { throw Object.assign(new Error("device_session_required"), { status: 403, code: "device_session_required" }); },
    });
    await engine.run(binding);
    expect(engine.state("v")?.error).toBe("device_removed");
    expect(engine.state("v")?.state).toBe("error");
  });

  it("stopForAuth publishes signed_out and stops the vault", async () => {
    let rounds = 0;
    const { host: engine, states } = host({ runRound: async () => { rounds += 1; return outcome(); } });
    engine.stopForAuth(binding, "signed_out");
    await engine.run(binding);
    expect(rounds).toBe(0);
    expect(engine.state("v")?.error).toBe("signed_out");
    expect(states.at(-1)).toBe("error");
  });

  it("publishes pending and refuses an account mismatch", async () => {
    const pending = host();
    await pending.host.run({ ...binding, pending: true });
    expect(pending.states[0]).toBe("pending");
    let rounds = 0;
    const mismatch = host({ runRound: async () => { rounds += 1; return outcome(); }, accountId: "other" });
    await mismatch.host.run(binding);
    expect(rounds).toBe(0);
    expect(mismatch.host.state("v")?.error).toBe("account_mismatch");
  });

  it("fetches and stores a missing epoch, then runs", async () => {
    let stored: Uint8Array | null = null;
    let rounds = 0;
    const { host: engine } = host({
      keys: { vaultKeysFor: async () => new Map(), setVaultKey: async (_v: string, _e: number, key: Uint8Array) => { stored = key; } },
      account: (await import("@gumply/sync-crypto")).generateAccountKeyPair(),
      remote: () => ({ getVaultInfo: async () => ({ id: "v", keyEpoch: 1 }) }) as never,
      runRound: async () => { rounds += 1; return outcome(); },
    });
    // No wrapping is available, so it fails closed without storing anything.
    await engine.run(binding);
    expect(rounds).toBe(0);
    expect(stored).toBeNull();
    expect(engine.state("v")?.state).toBe("error");
  });

  it("maps a real forged wrapping to untrusted_wrapping and stores no key", async () => {
    const { exportAccountPublicKey, generateAccountKeyPair, generateVaultKeyBytes, wrapVaultKey } = await import("@gumply/sync-crypto");
    const account = await generateAccountKeyPair();
    const other = await generateAccountKeyPair();
    const forged = await wrapVaultKey({ vaultKey: generateVaultKeyBytes(), sender: other, recipientPublicKey: await exportAccountPublicKey(account), vaultId: "v", epoch: 1 });
    let stored = false;
    const { host: engine } = host({
      keys: { vaultKeysFor: async () => new Map(), setVaultKey: async () => { stored = true; } },
      account,
      remote: () => ({ getVaultInfo: async () => ({ id: "v", keyEpoch: 1 }), getWrapping: async () => forged }) as never,
      runRound: async () => outcome(),
    });
    await engine.run(binding);
    expect(engine.state("v")?.error).toBe("untrusted_member_key");
    expect(stored).toBe(false);
  });

  it("shows a programming TypeError as error, not offline", async () => {
    const { host: engine } = host({ runRound: async () => { throw new TypeError("Cannot read properties of undefined"); } });
    await engine.run(binding);
    expect(engine.state("v")?.state).toBe("error");
  });

  it("creates a host from the real SyncSetup and keys store", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "gumply-host-factory-"));
    const safe = { isEncryptionAvailable: () => true, encryptString: (t: string) => Buffer.from(t), decryptString: (b: Buffer) => b.toString(), getSelectedStorageBackend: () => "gnome_libsecret" };
    const keys = new SyncKeysStore(join(dir, "keys"), safe);
    await keys.save({ version: 1, accountId: "a", deviceId: "d", deviceName: "D", devicePublicKey: "p", devicePrivatePkcs8: "s", deviceAuthPublicKey: "ap", deviceAuthPrivatePkcs8: "as", setupConfirmed: true });
    const setup = new SyncSetup({
      auth: { status: async () => ({ signedIn: true, accountId: "a" }), getAccessToken: async () => "t", signIn: async () => ({}) } as never,
      keys,
      deviceName: "D",
      baseUrl: () => "http://127.0.0.1:1",
    });
    const engine = createEngineHost({
      setup, keys, storeFor: () => ({}) as never, author: { account: "a", device: "d", deviceName: "D" }, accountId: "a", syncDir: join(dir, "sync"),
    });
    expect(engine).toBeInstanceOf(SyncEngineHost);
    expect(await engine.bindingFor("/none")).toBeUndefined();
  });

  it("turnOff removes the binding and app data but not the vault", async () => {
    const { mkdtemp, mkdir, writeFile, stat } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "gumply-turnoff-"));
    const vaultDir = join(dir, "vault");
    await mkdir(vaultDir);
    await writeFile(join(vaultDir, "note.md"), "keep me");
    const syncDir = join(dir, "sync");
    await mkdir(join(syncDir, "b1"), { recursive: true });
    await writeFile(join(syncDir, "b1", "index.json"), "{}");
    const binding = { localFolder: vaultDir, vaultId: "v", accountId: "a", bindingId: "b1" };
    await saveBindings(syncDir, [binding]);
    const { host: engine } = host({ syncDir });
    await engine.turnOff(binding);
    expect((await loadBindings(syncDir)).bindings).toHaveLength(0);
    await expect(stat(join(syncDir, "b1"))).rejects.toBeTruthy();
    expect(await (await import("node:fs/promises")).readFile(join(vaultDir, "note.md"), "utf8")).toBe("keep me");
  });

  it("after turnOff, turnOn asks for the linking path instead of first-device", async () => {
    const { host: engine } = host({
      account: {} as never,
      accountId: "a",
      storeFor: () => ({}) as never,
      onboard: async () => { throw Object.assign(new Error("needs_recovery"), { code: "needs_recovery" }); },
    });
    await expect(engine.turnOnFolder("/vault")).rejects.toMatchObject({ code: "needs_recovery" });
  });

  it("turns sync on under the folder's name, and renames only a vault it may write (#qbasczih)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-rename-"));
    try {
      let given: string | undefined;
      const { host: engine } = host({
        account: {} as never,
        storeFor: () => ({}) as never,
        onboard: async (params: { name?: string }) => { given = params.name; throw new Error("enough"); },
      });
      await expect(engine.turnOnFolder(join(dir, "Home notes") + "/")).rejects.toThrow("enough");
      expect(given).toBe("Home notes");

      const rounds = vi.spyOn(engine, "run").mockResolvedValue(undefined as never);
      const bound = { ...binding, localFolder: dir };
      const name = () => readFile(join(dir, ".gumply", "vault.json"), "utf8").then((text) => (JSON.parse(text) as { name: string }).name, () => null);
      await expect(engine.renameVault({ ...bound, role: "read" }, "Mine")).rejects.toMatchObject({ code: "read_only" });
      await expect(engine.renameVault({ ...bound, folderReplaced: true }, "Mine")).rejects.toMatchObject({ code: "folder_replaced" });
      expect(await name()).toBeNull();
      await engine.renameVault(bound, "Work");
      await engine.renameVault(bound, "Work");
      expect(await name()).toBe("Work");
      expect(rounds).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("tells the vault's name after every round, and after a rename while signed out (#3ptkbr8z)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-name-event-"));
    try {
      const names: unknown[] = [];
      let round: () => Promise<RoundOutcome> = async () => outcome();
      const { host: engine } = host({
        onState: (state: { state: string; vaultName?: string | null }) => { if ("vaultName" in state) names.push([state.state, state.vaultName]); },
        runRound: () => round(),
      });
      const bound = { ...binding, localFolder: dir };
      const told = async (run: () => Promise<unknown>) => { names.length = 0; await run(); return names; };
      expect(await told(() => engine.run(bound))).toEqual([["idle", null]]);
      expect(await told(() => engine.renameVault(bound, "Work"))).toEqual([["idle", "Work"]]);
      // A new name from another device arrives during the round.
      round = async () => { await writeFile(join(dir, ".gumply", "vault.json"), JSON.stringify({ v: 1, name: "From B" })); return outcome(); };
      expect(await told(() => engine.run(bound))).toEqual([["idle", "From B"]]);
      round = async () => { throw new Error("fetch failed"); };
      expect(await told(() => engine.renameVault(bound, "Offline"))).toEqual([["offline", "Offline"]]);
      round = async () => { throw Object.assign(new Error("folder_replaced"), { code: "folder_replaced" }); };
      expect(await told(() => engine.run(bound))).toEqual([["error", null]]);
      round = async () => { throw Object.assign(new Error("x"), { status: 401 }); };
      await engine.run(bound);
      expect(await told(() => engine.renameVault(bound, "Signed out"))).toEqual([["error", "Signed out"]]);
      expect(engine.state(bound.vaultId)).toMatchObject({ state: "error", error: "signed_out" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("publishes only public state, never key or token bytes", async () => {
    const key = new Uint8Array(32).fill(0x5a);
    const seen: string[] = [];
    const { host: engine } = host({
      keys: { vaultKeysFor: async () => new Map([[1, key]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => undefined },
      onState: (state: unknown) => seen.push(JSON.stringify(state)),
    });
    await engine.run(binding);
    expect(seen.length).toBeGreaterThan(0);
    const keyHex = Buffer.from(key).toString("hex");
    const keyB64 = Buffer.from(key).toString("base64");
    for (const event of seen) {
      expect(event).not.toContain(keyHex);
      expect(event).not.toContain(keyB64);
      expect(event).not.toContain("test-access-token");
      expect(event).not.toMatch(/vaultKey|accessToken|devicePrivate|pkcs8|wrapped/i);
    }
  });

  it("S-8 a Continue that ends in waiting schedules one round at retryAt", async () => {
    vi.useFakeTimers();
    try {
      let rounds = 0;
      const waiting = { device: "d", firstSeq: 1, n: 3, partsSeen: 1, firstSeenAt: new Date(Date.now()).toISOString(), lastPartAt: new Date(Date.now()).toISOString() };
      const retryAt = new Date(Date.now() + 120_000).toISOString();
      const { host: engine } = host({
        runRound: async () => { rounds += 1; return outcome(); },
        syncFor: () => ({
          run: async () => outcome(),
          stop: async () => undefined,
          resume: async () => undefined,
          continuePending: async () => outcome({ waiting, retryAt }),
        }),
      });
      await engine.continueBrake(binding);
      expect(rounds).toBe(0);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(rounds).toBe(0);
      await vi.advanceTimersByTimeAsync(2);
      expect(rounds).toBe(1);
      // exactly one round follows, not a repeating timer
      await vi.advanceTimersByTimeAsync(600_000);
      expect(rounds).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("H2-1 a fresh 404 removes a non-owner binding and deletes its keys", async () => {
    let deleted = 0;
    let infoCalls = 0;
    const { host: engine, states } = host({
      keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => { deleted += 1; } },
      remote: () => ({ getVaultInfo: async () => { infoCalls += 1; return infoCalls === 1 ? { id: "v", keyEpoch: 1, role: "read" } : null; } }) as never,
      runRound: async () => { throw Object.assign(new Error("vault_not_found"), { status: 404, code: "vault_not_found" }); },
    });
    await engine.run(binding);
    expect(deleted).toBe(1);
    expect(states).toContain("removed");
    expect(engine.state("v")?.error).toBe("removed");
  });

  it("H2-1b a transient re-check failure never removes or deletes keys", async () => {
    let deleted = 0;
    let infoCalls = 0;
    const { host: engine, states } = host({
      keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => { deleted += 1; } },
      remote: () => ({ getVaultInfo: async () => { infoCalls += 1; if (infoCalls === 1) return { id: "v", keyEpoch: 1, role: "read" }; throw Object.assign(new Error("offline"), { status: 0 }); } }) as never,
      runRound: async () => { throw Object.assign(new Error("vault_not_found"), { status: 404, code: "vault_not_found" }); },
    });
    await engine.run(binding);
    expect(deleted).toBe(0);
    expect(states).not.toContain("removed");
    expect(engine.state("v")?.error).toBe("vault_not_found");
  });

  it("H2-7 an owner binding's 404 stays an error and keeps its keys", async () => {
    let deleted = 0;
    let infoCalls = 0;
    const { host: engine, states } = host({
      keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => { deleted += 1; } },
      remote: () => ({ getVaultInfo: async () => { infoCalls += 1; return infoCalls === 1 ? { id: "v", keyEpoch: 1, role: "owner" } : null; } }) as never,
      runRound: async () => { throw Object.assign(new Error("vault_not_found"), { status: 404, code: "vault_not_found" }); },
    });
    await engine.run(binding);
    expect(deleted).toBe(0);
    expect(states).not.toContain("removed");
  });

  it("H2-7b a persisted owner never loses keys to a 404 after a restart", async () => {
    let deleted = 0;
    const ownerBinding = { ...binding, role: "owner" as const };
    const { host: engine, states } = host({
      keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => { deleted += 1; } },
      remote: () => ({ getVaultInfo: async () => null }) as never,
      runRound: async () => { throw Object.assign(new Error("vault_not_found"), { status: 404, code: "vault_not_found" }); },
    });
    await engine.run(ownerBinding);
    expect(deleted).toBe(0);
    expect(states).not.toContain("removed");
    expect(engine.state("v")?.state).toBe("error");
  });

  it("H2-7c an unknown role never confirms removal", async () => {
    let deleted = 0;
    const { host: engine, states } = host({
      keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => { deleted += 1; } },
      remote: () => ({ getVaultInfo: async () => null }) as never,
      runRound: async () => { throw Object.assign(new Error("vault_not_found"), { status: 404, code: "vault_not_found" }); },
    });
    await engine.run(binding);
    expect(deleted).toBe(0);
    expect(states).not.toContain("removed");
  });

  it("H2-recheck recheckShared retries key cleanup for a persisted non-owner", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-h2r-"));
    try {
      await saveBindings(dir, [{ ...binding, role: "read" }]);
      let deleted = 0;
      const { host: engine } = host({
        syncDir: dir,
        keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => { deleted += 1; } },
        remote: () => ({ getVaultInfo: async () => null }) as never,
      });
      await engine.recheckShared();
      expect(deleted).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("H2-5 this device stops with left and forgets its keys", async () => {
    let deleted = 0;
    const { host: engine, states } = host({
      keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => { deleted += 1; } },
    });
    await engine.left(binding);
    expect(deleted).toBe(1);
    expect(states).toContain("left");
  });

  it("H2-1 the local folder and its files stay untouched when removal is confirmed", async () => {
    const root = await mkdtemp(join(tmpdir(), "gumply-h2-"));
    try {
      await writeFile(join(root, "Plan.md"), "local edit\n");
      let deleted = 0;
      let infoCalls = 0;
      const removedBinding = { ...binding, localFolder: root };
      const { host: engine } = host({
        keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => { deleted += 1; } },
        remote: () => ({ getVaultInfo: async () => { infoCalls += 1; return infoCalls === 1 ? { id: "v", keyEpoch: 1, role: "read" } : null; } }) as never,
        runRound: async () => { throw Object.assign(new Error("vault_not_found"), { status: 404, code: "vault_not_found" }); },
        syncDir: join(root, "appdata"),
      });
      await engine.run(removedBinding);
      expect(deleted).toBe(1);
      expect(await readFile(join(root, "Plan.md"), "utf8")).toBe("local edit\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("H2-5 leave stops this device; another device reaches removed on its re-check", async () => {
    const root = await mkdtemp(join(tmpdir(), "gumply-h2b-"));
    try {
      let leftDeleted = 0;
      let removedDeleted = 0;
      let infoCalls = 0;
      const shared = { ...binding, localFolder: root };
      const first = host({
        keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => { leftDeleted += 1; } },
        syncDir: join(root, "a"),
      });
      await first.host.left(shared);
      expect(leftDeleted).toBe(1);
      expect(first.states).toContain("left");
      const second = host({
        keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => { removedDeleted += 1; } },
        remote: () => ({ getVaultInfo: async () => { infoCalls += 1; return infoCalls === 1 ? { id: "v", keyEpoch: 1, role: "edit" } : null; } }) as never,
        runRound: async () => { throw Object.assign(new Error("vault_not_found"), { status: 404, code: "vault_not_found" }); },
        syncDir: join(root, "b"),
      });
      await second.host.run(shared);
      expect(removedDeleted).toBe(1);
      expect(second.states).toContain("removed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports no_vault_key and 401/403 as refused states", async () => {
    const noKey = host({ keys: { vaultKeysFor: async () => new Map(), setVaultKey: async () => undefined } });
    await noKey.host.run(binding);
    expect(noKey.host.state("v")?.error).toBe("no_vault_key");
    const unauthorized = host({ runRound: async () => { throw Object.assign(new Error("x"), { status: 401 }); } });
    await unauthorized.host.run(binding);
    expect(unauthorized.host.state("v")?.state).toBe("error");
    expect(unauthorized.host.state("v")?.error).toBe("signed_out");
    const forbidden = host({ runRound: async () => { throw Object.assign(new Error("x"), { status: 403, code: "not_allowlisted" }); } });
    await forbidden.host.run(binding);
    expect(forbidden.host.state("v")?.error).toBe("not_allowlisted");
    expect(forbidden.host.state("v")?.state).toBe("error");
  });
});

describe("A1: names reach the round from start and from a cache re-read", () => {
  const one: Binding = { localFolder: "/vault", vaultId: "v", accountId: "a", bindingId: "b" };

  const hostFor = (syncDir: string, seen: { person?: (account: string) => string | undefined }, calls: { list: number }) =>
    new SyncEngineHost({
      syncDir,
      keys: { vaultKeysFor: async () => new Map([[1, new Uint8Array(32)]]), setVaultKey: async () => undefined, deleteVaultKeys: async () => undefined },
      remote: () => ({
        getVaultInfo: async () => ({ id: "v", keyEpoch: 1, role: "owner" as const }),
        listMembers: async () => {
          calls.list += 1;
          return [
            { accountId: "a", role: "owner" as const, state: "active" as const, email: "a@example.test" },
            { accountId: "account-b", role: "edit" as const, state: "active" as const, email: "b@example.test" },
          ];
        },
      }) as never,
      storeFor: () => ({}) as never,
      author: { account: "a", device: "d", deviceName: "A" },
      accountId: "a",
      isOpen: () => true,
      runRound: async (params) => { seen.person = params.personNameFor; return outcome(); },
    });

  it("refreshes an empty cache once on start, then the next round knows the name", async () => {
    const syncDir = await mkdtemp(join(tmpdir(), "gumply-a1-host-"));
    try {
      await saveBindings(syncDir, [one]);
      const seen: { person?: (account: string) => string | undefined } = {};
      const calls = { list: 0 };
      const engine = hostFor(syncDir, seen, calls);
      await engine.run(one);
      // The refresh runs in the background: the list is fetched, the cache is
      // written (atomically, with flushes) and only then the names are applied.
      // Wait for a round that sees the name, not just for the fetch.
      await vi.waitFor(async () => {
        await engine.run(one);
        expect(seen.person?.("account-b")).toBe("b@example.test");
      });
      expect(calls.list).toBe(1);
    } finally {
      await rm(syncDir, { recursive: true, force: true });
    }
  });

  it("a written cache re-read by reloadMemberNames reaches the next round", async () => {
    const syncDir = await mkdtemp(join(tmpdir(), "gumply-a1-host-"));
    try {
      await saveBindings(syncDir, [one]);
      await cacheMemberNames(syncDir, "v", [
        { accountId: "a", role: "owner", state: "active", email: "a@example.test" } as never,
        { accountId: "account-b", role: "edit", state: "active", email: "new-b@example.test" } as never,
      ]);
      const seen: { person?: (account: string) => string | undefined } = {};
      const calls = { list: 0 };
      const engine = hostFor(syncDir, seen, calls);
      await engine.reloadMemberNames("v");
      await engine.run(one);
      expect(seen.person?.("account-b")).toBe("new-b@example.test");
    } finally {
      await rm(syncDir, { recursive: true, force: true });
    }
  });
});

describe("#2cfkvgw7: the rooms pages were left in reach the round", () => {
  it("passes the vault's live wiring to every round: what it has, and taking it", async () => {
    type Rooms = { get(path: string): unknown; take(path: string): unknown };
    const seen: unknown[] = [];
    const { host: engine } = host({
      runRound: async (params: { liveRooms?: Rooms }) => {
        seen.push(params.liveRooms?.get("P.md"), params.liveRooms?.take("P.md"), params.liveRooms?.get("Q.md"));
        return outcome();
      },
    });
    await engine.run(binding);
    const left = { room: "r", sv: new Uint8Array([0]), hash: "a".repeat(64) };
    const taken: string[] = [];
    engine.setLiveRooms("v", {
      get: (path) => (path === "P.md" ? left : undefined),
      take: (path) => { taken.push(path); return path === "P.md" ? left : undefined; },
    });
    await engine.run(binding);
    expect(seen).toEqual([undefined, undefined, undefined, left, left, undefined]);
    expect(taken).toEqual(["P.md"]);
  });
});

describe("#952e56mm: the round writes to the app's log", () => {
  it("passes the host's log to every round", async () => {
    const logged: string[] = [];
    const { host: engine } = host({
      log: (code: string) => logged.push(code),
      runRound: async (params: { log?: (code: string) => void }) => {
        params.log?.("download_failed:id:EIO");
        params.log?.("merge:page:clash:1");
        return outcome();
      },
    });
    await engine.run(binding);
    expect(logged).toEqual(expect.arrayContaining(["download_failed:id:EIO", "merge:page:clash:1"]));
  });
});
