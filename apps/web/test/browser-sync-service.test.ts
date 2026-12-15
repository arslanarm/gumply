import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@gumply/sync-engine/node-platform";
import { platform } from "@gumply/sync-engine/platform";
import {
  computeBlobId,
  decryptCommit,
  encryptBlob,
  encryptCommit,
  exportAccountPrivateKey,
  exportAccountPublicKey,
  generateAccountKeyPair,
  generateVaultKeyBytes,
  wrapVaultKey,
  type VaultKey,
} from "@gumply/sync-crypto";
import type { EngineVaultStore } from "@gumply/sync-engine/vault-port";
import type { Remote } from "@gumply/sync-engine/remote";
import { loadState, saveState, type LoopParams, type RoundOutcome } from "@gumply/sync-engine/loop";
import { loadBindings, saveBindings, type Binding } from "@gumply/sync-engine/onboarding";
import { BrowserSyncService, SYNC_DIR, type BrowserSyncConfig, type BrowserSyncDeps, type SyncAuth } from "../src/engine/sync/service.js";
import type { BrowserKeyMaterial } from "../src/lib/browser-keys.js";
import { withRefreshLock } from "../src/lib/refresh-lock.js";
import { createBrowserEngineFs } from "../src/engine/sync-fs.js";
import { resetMemory } from "../src/engine/storage/memfs.js";

const ACCOUNT = "account-1";

/*
 * #8td66vfk: every test gets its own Web Locks and leaves nothing behind.
 *
 * The service takes a cross-tab lock (`navigator.locks`, `ifAvailable`) around each round and
 * skips the round when it's held. Node 24 has a real, process-wide `navigator.locks` (Node 22
 * has none), and every test here uses the binding id `binding-1`: a round still running from an
 * earlier test held `gumply:sync:binding-1`, so under CI load a later test's round was silently
 * skipped. A failed test also left fake timers and stubbed globals on, which hung the rest. So:
 * a fresh in-memory lock manager per test, services stopped and timers/globals restored after
 * each, fake timers instead of real sleeps, and waits on the service's own round calls instead
 * of polling.
 */
function fakeLocks() {
  const held = new Map<string, Promise<void>>();
  const manager = {
    async request(name: string, optionsOrRun: unknown, maybeRun?: (lock: unknown) => Promise<unknown>): Promise<unknown> {
      const options = (typeof optionsOrRun === "function" ? {} : (optionsOrRun ?? {})) as { ifAvailable?: boolean };
      const run = (typeof optionsOrRun === "function" ? optionsOrRun : maybeRun) as (lock: unknown) => Promise<unknown>;
      if (options.ifAvailable && held.has(name)) return run(null);
      while (held.has(name)) await held.get(name);
      let release!: () => void;
      held.set(name, new Promise<void>((resolve) => (release = resolve)));
      try {
        return await run({ name });
      } finally {
        held.delete(name);
        release();
      }
    },
  };
  return { manager, held };
}

const OUTCOME = { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], seq: 0, uploaded: 0 } as unknown as RoundOutcome;

/** A `runRound` dep that counts calls and lets a test await the n-th one. */
function rounds() {
  let count = 0;
  const waiters: Array<{ n: number; resolve: () => void }> = [];
  return {
    get count() {
      return count;
    },
    runRound: async () => {
      count += 1;
      for (const waiter of waiters.splice(0)) {
        if (count >= waiter.n) waiter.resolve();
        else waiters.push(waiter);
      }
      return OUTCOME;
    },
    /** Resolves once `runRound` has been called `n` times. */
    reached(n: number): Promise<void> {
      return count >= n ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ n, resolve }));
    },
  };
}

/** No real WebSocket in unit tests: a socket trigger that is down unless a test says otherwise. */
const idleTrigger = () => ({ connected: false, start: () => undefined, stop: () => undefined });

let locks: ReturnType<typeof fakeLocks>;
const created: BrowserSyncService[] = [];

/** Build a service that is stopped after the test, with no real socket. */
function build(deps: BrowserSyncDeps, config: BrowserSyncConfig): BrowserSyncService {
  const sync = new BrowserSyncService({ trigger: idleTrigger(), ...deps }, config);
  created.push(sync);
  return sync;
}

beforeEach(() => {
  locks = fakeLocks();
  vi.stubGlobal("navigator", { locks: locks.manager });
});

afterEach(() => {
  for (const sync of created.splice(0)) sync.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Fake timers for setTimeout/setInterval only: crypto and promises keep running for real. */
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });

async function fixture() {
  const account = await generateAccountKeyPair();
  const accountPublicKey = await exportAccountPublicKey(account);
  const raws: Record<string, Uint8Array> = {
    A: generateVaultKeyBytes(),
    B: generateVaultKeyBytes(),
  };
  const wrappings: Record<string, Uint8Array> = {};
  for (const vaultId of ["A", "B"]) {
    wrappings[vaultId] = await wrapVaultKey({
      vaultKey: raws[vaultId]!,
      sender: account,
      recipientPublicKey: accountPublicKey,
      vaultId,
      epoch: 1,
    });
  }
  let material: BrowserKeyMaterial = {
    version: 1,
    accountId: ACCOUNT,
    deviceId: "device-1",
    deviceName: "Browser",
    accountPublicKey,
    accountPrivateKey: account.privateKey,
    devicePublicKey: new Uint8Array(32),
    devicePrivateKey: account.privateKey,
    deviceAuthPublicKey: new Uint8Array(32),
    deviceAuthPrivateKey: account.privateKey,
    deviceWrapSecretKey: account.privateKey,
    vaultKeys: new Map(),
    setupConfirmed: true,
  };
  const auth: SyncAuth = {
    material: async () => material,
    updateMaterial: async (change) => {
      material = change(material);
      return material;
    },
    getAccessToken: async () => "token",
    deviceSession: async () => "session",
  };
  const remote = {
    listVaults: async () => ["A", "B"],
    getVaultInfo: async (vaultId: string) => ({ id: vaultId, keyEpoch: 1 }),
    getWrapping: async (vaultId: string) => wrappings[vaultId] ?? null,
    listCommits: async () => ({ commits: [], head: 0 }),
    latestSnapshot: async () => null,
  } as unknown as Remote;
  const binding: Binding = { localFolder: "/vault", vaultId: "A", accountId: ACCOUNT, bindingId: "binding-1" };
  return { raws, material: () => material, auth, remote, binding, accountPublicKey, account };
}

function service(parts: Awaited<ReturnType<typeof fixture>>, extra: Partial<BrowserSyncDeps> = {}) {
  const config: BrowserSyncConfig = { issuer: "https://auth.test", clientId: "c", apiUrl: "https://sync.test" };
  return build(
    {
      store: {} as EngineVaultStore,
      post: () => undefined,
      auth: parts.auth,
      remote: parts.remote,
      currentBinding: async () => null,
      ...extra,
    },
    config,
  );
}

describe("B10 browser sync service", () => {
  it("keeps each vault's epoch keys separate and never reuses another vault's key", async () => {
    const parts = await fixture();
    const sync = service(parts);
    (sync as unknown as { remote: Remote | null }).remote = parts.remote;
    const facts = await sync.listVaults();
    expect(facts.map((fact) => fact.readable)).toEqual([true, true]);
    const map = parts.material().vaultKeys;
    expect(map.size).toBe(2);
    const keyA = map.get("A")!.get(1)!;
    const keyB = map.get("B")!.get(1)!;
    expect(keyA).not.toBe(keyB);
    await expect(crypto.subtle.exportKey("raw", keyA)).rejects.toThrow();

    const commit = await encryptCommit({ vaultKey: parts.raws.A!, epoch: 1, vaultId: "A", seq: 1, plaintext: new Uint8Array([1]) });
    expect(await decryptCommit({ vaultKey: keyA, epoch: 1, vaultId: "A", seq: 1, frame: commit, plaintext: new Uint8Array() })).toEqual(new Uint8Array([1]));
    await expect(
      decryptCommit({ vaultKey: keyB, epoch: 1, vaultId: "A", seq: 1, frame: commit, plaintext: new Uint8Array() }),
    ).rejects.toThrow();
  });

  it("lists a vault by its name, and gives its own name when turned on (#qbasczih)", async () => {
    const parts = await fixture();
    const plaintext = new TextEncoder().encode(JSON.stringify({ v: 1, name: "Home notes" }));
    const blobId = await computeBlobId(parts.raws.A!, "A", plaintext);
    const blob = await encryptBlob({ vaultKey: parts.raws.A!, epoch: 1, vaultId: "A", blobId, plaintext });
    const commit = { v: 1, prev: null, author: { account: ACCOUNT, device: "d", deviceName: "Laptop" }, at: "2026-12-03T10:00:00.000Z", intent: { kind: "initial" }, changes: [{ op: "put", fileId: "n", path: ".gumply/vault.json", kind: "settings", hash: "h", size: 1, blobId, epoch: 1, base: null }] };
    const frame = await encryptCommit({ vaultKey: parts.raws.A!, epoch: 1, vaultId: "A", seq: 1, plaintext: new TextEncoder().encode(JSON.stringify(commit)) });
    const remote = {
      ...parts.remote,
      createVault: async () => "A",
      listCommits: async (vaultId: string, after: number) => ({ commits: vaultId === "A" && after === 0 ? [{ seq: 1, frame: Buffer.from(frame).toString("base64") }] : [], head: vaultId === "A" ? 1 : 0 }),
      getBlob: async () => ({ container: blob, epoch: 1 }),
    } as unknown as Remote;
    let given: unknown;
    const sync = service(parts, { remote, firstDevice: (async (params: { name?: string }) => { given = params.name; throw new Error("enough"); }) as never });
    (sync as unknown as { remote: Remote | null }).remote = remote;
    expect((await sync.listVaults()).map((vault) => vault.name)).toEqual(["Home notes", undefined]);
    await expect(sync.command("sync.vault.turnOn", { name: "Travel" })).rejects.toThrow("enough");
    expect(given).toBe("Travel");
  });

  it("renames only a synced vault it may write (#qbasczih)", async () => {
    const parts = await fixture();
    expect(await service(parts).command("sync.vault.rename", { name: "Work" })).toEqual({ synced: false });
    const readOnly = service(parts, { currentBinding: async () => ({ ...parts.binding, role: "read" }) });
    await expect(readOnly.command("sync.vault.rename", { name: "Work" })).rejects.toMatchObject({ code: "read_only" });
  });

  it("a synced vault's rename is written and starts a round (#qbasczih)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-browser-name-"));
    // The Worker's vault is always /vault: keep it inside the test's folder.
    const fs = platform().fs as unknown as Record<string, (...args: unknown[]) => unknown>;
    const inDir = (arg: unknown) => (typeof arg === "string" && arg.startsWith("/vault") ? join(dir, arg) : arg);
    for (const name of ["readFile", "mkdir", "open", "rename"]) {
      const real = fs[name]!.bind(fs);
      vi.spyOn(fs, name).mockImplementation((...args: unknown[]) => real(...args.map(inDir)));
    }
    try {
      const parts = await fixture();
      let started = 0;
      let round!: () => void;
      const ran = new Promise<void>((resolve) => (round = resolve));
      const posted: unknown[] = [];
      let offline = false;
      const sync = service(parts, { post: (message) => posted.push(message), currentBinding: async () => parts.binding, runRound: async () => { started += 1; round(); if (offline) throw new Error("offline"); return OUTCOME; } });
      (sync as unknown as { remote: Remote | null }).remote = parts.remote;
      (sync as unknown as { binding: Binding | null }).binding = parts.binding;
      expect(await sync.command("sync.vault.rename", { name: "Work" })).toEqual({ synced: true });
      expect(JSON.parse(await readFile(join(dir, "vault", ".gumply", "vault.json"), "utf8"))).toMatchObject({ name: "Work" });
      await ran;
      expect(started).toBe(1);
      // #3ptkbr8z: the round tells the name, and `sync.state` has it, also signed out.
      await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ state: expect.objectContaining({ state: "idle", vaultName: "Work" }) })));
      expect(await sync.command("sync.state", {})).toMatchObject({ vaultName: "Work" });
      offline = true;
      await sync.command("sync.vault.rename", { name: "Offline" });
      await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ state: expect.objectContaining({ state: "error", vaultName: "Offline" }) })));
      const signedOut = service(parts, { auth: { ...parts.auth, material: async () => null }, currentBinding: async () => parts.binding });
      expect(await signedOut.command("sync.state", {})).toEqual({ phase: "needs-setup", vaultName: "Offline" });
      expect(await service(parts).command("sync.state", {})).not.toHaveProperty("vaultName");
    } finally {
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the round writes its codes to the console (#952e56mm)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-browser-log-"));
    const fs = platform().fs as unknown as Record<string, (...args: unknown[]) => unknown>;
    const inDir = (arg: unknown) => (typeof arg === "string" && arg.startsWith("/vault") ? join(dir, arg) : arg);
    for (const name of ["readFile", "mkdir", "open", "rename"]) {
      const real = fs[name]!.bind(fs);
      vi.spyOn(fs, name).mockImplementation((...args: unknown[]) => real(...args.map(inDir)));
    }
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const parts = await fixture();
      const sync = service(parts, {
        currentBinding: async () => parts.binding,
        runRound: async (params) => {
          params.log?.("merge:page:clash:1");
          return OUTCOME;
        },
      });
      Object.assign(sync as unknown as object, { remote: parts.remote, binding: parts.binding });
      await sync.command("sync.retry", {});
      await vi.waitFor(() => expect(info).toHaveBeenCalledWith("[gumply sync] merge:page:clash:1"));
    } finally {
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a reader who becomes an editor is asked, and the answer is written before the next round (#v6nns3e8)", async () => {
    // In-memory EngineFs: this test does several atomic writes (fsyncs), which can stall for
    // seconds on a busy disk and hit the default timeout. The service's own files and state are
    // still real JSON written through the same atomicWrite path, just not to a slow platter.
    resetMemory();
    const memfs = createBrowserEngineFs();
    const fs = platform().fs as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of ["readFile", "mkdir", "open", "rename", "writeFile", "unlink", "rm", "stat", "lstat", "readdir"] as const) {
      const memory = memfs[name] as unknown as (...args: unknown[]) => unknown;
      vi.spyOn(fs, name).mockImplementation((...args: unknown[]) => memory(...args));
    }
    try {
      const parts = await fixture();
      const bindingDir = `${SYNC_DIR}/binding-1`;
      await saveBindings(SYNC_DIR, [parts.binding]);
      let role: "read" | "edit" = "read";
      const remote = { ...parts.remote, getVaultInfo: async (id: string) => ({ id, keyEpoch: 1, role }), listMembers: async () => [{ role: "owner", email: "ada@example.test" }] } as unknown as Remote;
      const file = { path: "Diary.md", hash: "h", action: "upload" as const, ask: true };
      const seen: Array<{ role: unknown; state: unknown }> = [];
      const sync = service(parts, {
        currentBinding: async () => (await loadBindings(SYNC_DIR)).bindings[0] ?? null,
        runRound: async (params) => {
          const state = await loadState(bindingDir);
          seen.push({ role: params.role, state });
          if (params.role === "edit" && state.reader) await saveState(bindingDir, { ...state, reader: undefined, heldBack: [file] });
          return (await loadState(bindingDir)).heldBack ? { ...OUTCOME, heldBack: [{ path: file.path, action: file.action, ask: true }] } : OUTCOME;
        },
      });
      Object.assign(sync as unknown as object, { remote, binding: parts.binding });
      await sync.command("sync.retry", {});
      role = "edit";
      await sync.command("sync.retry", {});
      expect(seen).toMatchObject([{ role: "read" }, { role: "edit", state: { reader: true } }]);
      expect(await sync.command("sync.state", {})).toMatchObject({ heldBack: { owner: "ada@example.test", files: [{ path: "Diary.md", ask: true }] } });
      await sync.command("sync.heldBack.answer", { upload: true, files: ["Diary.md"] });
      expect((seen[2]!.state as { heldBack?: unknown }).heldBack).toBeUndefined();
      expect(await sync.command("sync.state", {})).not.toHaveProperty("heldBack");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("clears the open marker after one download and never downloads twice", async () => {
    const parts = await fixture();
    let downloads = 0;
    let binding: Binding | null = null;
    const config = { openVaultId: "A" };
    const sync = build(
      {
        store: {} as EngineVaultStore,
        post: () => undefined,
        auth: parts.auth,
        remote: parts.remote,
        currentBinding: async () => binding,
        download: async () => {
          downloads += 1;
          binding = parts.binding;
          return true;
        },
      },
      { issuer: "https://auth.test", clientId: "c", apiUrl: "https://sync.test", ...config },
    );
    await sync.start();
    expect(downloads).toBe(1);
    expect((sync as unknown as { config: { openVaultId?: string } }).config.openVaultId).toBeUndefined();
    await sync.start();
    expect(downloads).toBe(1);
  });

  it("runs exactly one extra round for a trigger made during a round", async () => {
    const parts = await fixture();
    let calls = 0;
    let release: (() => void) | null = null;
    let started: (() => void) | null = null;
    let secondCall: (() => void) | null = null;
    const roundStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const secondStarted = new Promise<void>((resolve) => {
      secondCall = resolve;
    });
    const sync = service(parts, {
      currentBinding: async () => parts.binding,
      runRound: async () => {
        calls += 1;
        if (calls === 2) secondCall!();
        started!();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], seq: 0, uploaded: 0 } as unknown as RoundOutcome;
      },
    });
    (sync as unknown as { binding: Binding | null }).binding = parts.binding;
    (sync as unknown as { remote: Remote | null }).remote = parts.remote;
    const first = (sync as unknown as { runRound: () => Promise<void> }).runRound();
    await roundStarted;
    const second = (sync as unknown as { runRound: () => Promise<void> }).runRound();
    release!();
    await Promise.all([first, second]);
    // The rerun starts after the first round's finally: wait for that call, not a poll.
    await secondStarted;
    expect(calls).toBe(2);
  });

  it("two tabs on one binding never run two rounds (cross-tab lock)", async () => {
    fakeTimers();
    const parts = await fixture();
    // The per-test lock manager (beforeEach) is the shared cross-tab lock here.
    let calls = 0;
    let release: (() => void) | null = null;
    let started: (() => void) | null = null;
    let retried: (() => void) | null = null;
    const roundStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const retryStarted = new Promise<void>((resolve) => {
      retried = resolve;
    });
    const make = (_label?: string) =>
      service(parts, {
        currentBinding: async () => parts.binding,
        runRound: async () => {
          calls += 1;
          if (calls === 2) retried!();
          started!();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], seq: 0, uploaded: 0 } as unknown as RoundOutcome;
        },
      });
    const first = make("first");
    const second = make("second");
    for (const sync of [first, second]) {
      (sync as unknown as { binding: Binding | null }).binding = parts.binding;
      (sync as unknown as { remote: Remote | null }).remote = parts.remote;
    }
    const one = (first as unknown as { runRound: () => Promise<void> }).runRound();
    await roundStarted;
    await (second as unknown as { runRound: () => Promise<void> }).runRound();
    release!();
    await one;
    expect(calls).toBe(1);
    // The busy tab retries shortly (1 s) instead of waiting for the 30 s poll.
    await vi.advanceTimersByTimeAsync(1_000);
    await retryStarted;
    expect(calls).toBe(2);
    first.stop();
    second.stop();
    vi.unstubAllGlobals();
  });

  it("two tabs opening the same vault download and bind exactly once", async () => {
    fakeTimers();
    const parts = await fixture();
    const held = new Set<string>();
    let contend: (() => void) | null = null;
    const contended = new Promise<void>((resolve) => {
      contend = resolve;
    });
    vi.stubGlobal("navigator", {
      locks: {
        request: async (name: string, options: { ifAvailable?: boolean }, run: (lock: unknown) => Promise<unknown>) => {
          if (held.size > 0) contend!();
          if (options?.ifAvailable && held.has(name)) return run(null);
          held.add(name);
          try {
            return await run({ name });
          } finally {
            held.delete(name);
          }
        },
      },
    });
    let binding: Binding | null = null;
    let previews = 0;
    const roundCounts = new Map<string, number>();
    const firstRounds: Record<string, () => void> = {};
    const roundsSeen = {
      first: new Promise<void>((resolve) => (firstRounds.first = resolve)),
      second: new Promise<void>((resolve) => (firstRounds.second = resolve)),
    };
    let release: (() => void) | null = null;
    let started: (() => void) | null = null;
    const previewStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const make = (label: string) =>
      build(
        {
          store: {} as EngineVaultStore,
          post: () => undefined,
          auth: parts.auth,
          remote: parts.remote,
          currentBinding: async () => binding,
          runRound: async () => {
            roundCounts.set(label, (roundCounts.get(label) ?? 0) + 1);
            firstRounds[label]?.();
            return { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], seq: 0, uploaded: 0 } as unknown as RoundOutcome;
          },
          previewLink: (async () => {
            previews += 1;
            started!();
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return {
              preview: {},
              summary: "",
              binding: parts.binding,
              manifest: { files: [] },
              head: null,
              execute: async () => {
                binding = parts.binding;
              },
            };
          }) as never,
        },
        { issuer: "https://auth.test", clientId: "c", apiUrl: "https://sync.test", openVaultId: "A" },
      );
    const first = make("first");
    const second = make("second");
    const one = first.start();
    await previewStarted;
    const two = second.start();
    await contended;
    release!();
    await Promise.all([one, two]);
    expect(previews).toBe(1);
    expect(binding).not.toBeNull();
    // The tab that lost the download lock re-checks after 1 s and binds to the result.
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([roundsSeen.first, roundsSeen.second]);
    expect((first as unknown as { binding: Binding | null }).binding?.vaultId).toBe("A");
    expect((second as unknown as { binding: Binding | null }).binding?.vaultId).toBe("A");
    expect(roundCounts.get("first")).toBeGreaterThan(0);
    expect(roundCounts.get("second")).toBeGreaterThan(0);
    first.stop();
    second.stop();
    vi.unstubAllGlobals();
  });


  it("a tab that loses the download lock retries and binds without a reload", async () => {
    fakeTimers();
    const parts = await fixture();
    let binding: Binding | null = null;
    let downloads = 0;
    const counted = rounds();
    const sync = build(
      {
        store: {} as EngineVaultStore,
        post: () => undefined,
        auth: parts.auth,
        remote: parts.remote,
        currentBinding: async () => binding,
        download: async () => {
          downloads += 1;
          return false;
        },
        runRound: counted.runRound,
      },
      { issuer: "https://auth.test", clientId: "c", apiUrl: "https://sync.test", openVaultId: "A" },
    );
    await sync.start();
    expect(downloads).toBe(1);
    expect((sync as unknown as { binding: Binding | null }).binding).toBeNull();
    binding = parts.binding;
    // The 1 s re-check finds the other tab's binding and starts syncing it.
    await vi.advanceTimersByTimeAsync(1_000);
    await counted.reached(1);
    expect((sync as unknown as { binding: Binding | null }).binding?.vaultId).toBe("A");
    expect((sync as unknown as { config: { openVaultId?: string } }).config.openVaultId).toBeUndefined();
    expect(downloads).toBe(1);
    sync.stop();
  });

  it("runs no 30 s round while the socket is connected", async () => {
    fakeTimers();
    const parts = await fixture();
    const counted = rounds();
    const trigger = { connected: true, start: () => undefined, stop: () => undefined };
    const sync = service(parts, {
      currentBinding: async () => parts.binding,
      trigger,
      runRound: counted.runRound,
    });
    // start() awaits the first round.
    await sync.start();
    expect(counted.count).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(counted.count).toBe(1);
    trigger.connected = false;
    await vi.advanceTimersByTimeAsync(30_000);
    await counted.reached(2);
    expect(counted.count).toBe(2);
  });

  it("replaces the socket on a sleep, the network's return and a long hidden time; takes it down offline (#acbkcdbh)", async () => {
    // The wall clock too: the watch tells a sleep and a hidden time by it.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const parts = await fixture();
    const calls: string[] = [];
    const trigger = {
      connected: true,
      start: () => undefined,
      stop: () => undefined,
      wake: () => calls.push("wake"),
      offline: () => calls.push("offline"),
    };
    const sync = service(parts, { currentBinding: async () => parts.binding, trigger, runRound: rounds().runRound });
    await sync.start();
    // Awake and nothing happens: ticks keep coming, nothing is replaced.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual([]);
    // The machine slept: the clock jumped between two ticks.
    vi.setSystemTime(Date.now() + 120_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toEqual(["wake"]);
    await sync.command("sync.network", { online: false });
    await sync.command("sync.network", { online: true });
    expect(calls).toEqual(["wake", "offline", "wake"]);
    // A short look at another tab: kept. Away a while: replaced.
    await sync.command("sync.visibility", { visible: false });
    await vi.advanceTimersByTimeAsync(5_000);
    await sync.command("sync.visibility", { visible: true });
    expect(calls).toHaveLength(3);
    await sync.command("sync.visibility", { visible: false });
    await vi.advanceTimersByTimeAsync(40_000);
    await sync.command("sync.visibility", { visible: true });
    expect(calls).toEqual(["wake", "offline", "wake", "wake"]);
    sync.stop();
    // Stopped: no more ticks.
    vi.setSystemTime(Date.now() + 120_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(4);
  });

  it("ignores another vault's socket event", async () => {
    const parts = await fixture();
    const counted = rounds();
    const sync = service(parts, {
      currentBinding: async () => parts.binding,
      runRound: counted.runRound,
    });
    (sync as unknown as { binding: Binding | null }).binding = parts.binding;
    (sync as unknown as { remote: Remote | null }).remote = parts.remote;
    const running = () => (sync as unknown as { running: boolean }).running;
    // runRound marks itself running synchronously, before its first await: so whether an event
    // started a round is known at once, with no waiting or polling.
    (sync as unknown as { socketEvent: (event: unknown) => void }).socketEvent({ event: "vault.updated", vault: "other" });
    expect(running()).toBe(false);
    expect(counted.count).toBe(0);
    (sync as unknown as { socketEvent: (event: unknown) => void }).socketEvent({ event: "vault.updated", vault: "A" });
    expect(running()).toBe(true);
    await counted.reached(1);
    expect(counted.count).toBe(1);
  });


  it("stops an in-memory binding when another tab turned it off", async () => {
    const parts = await fixture();
    let binding: Binding | null = parts.binding;
    let rounds = 0;
    const sync = service(parts, {
      currentBinding: async () => binding,
      runRound: async () => {
        rounds += 1;
        return { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], seq: 0, uploaded: 0 } as unknown as RoundOutcome;
      },
    });
    (sync as unknown as { binding: Binding | null }).binding = parts.binding;
    (sync as unknown as { remote: Remote | null }).remote = parts.remote;
    // The other tab wrote vaults.json without this binding.
    binding = null;
    await (sync as unknown as { runRound: () => Promise<void> }).runRound();
    expect(rounds).toBe(0);
    expect((sync as unknown as { binding: Binding | null }).binding).toBeNull();
  });


  it("stops when turn-off is followed by a turn-on with a new binding", async () => {
    const parts = await fixture();
    const oldBinding = { ...parts.binding, bindingId: "old-binding" };
    const newBinding = { ...parts.binding, bindingId: "new-binding" };
    let rounds = 0;
    const sync = service(parts, {
      currentBinding: async () => newBinding,
      runRound: async () => {
        rounds += 1;
        return { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], seq: 0, uploaded: 0 } as unknown as RoundOutcome;
      },
    });
    (sync as unknown as { binding: Binding | null }).binding = oldBinding;
    (sync as unknown as { remote: Remote | null }).remote = parts.remote;
    await (sync as unknown as { runRound: () => Promise<void> }).runRound();
    expect(rounds).toBe(0);
    expect((sync as unknown as { binding: Binding | null }).binding).toBeNull();
  });

  it("two concurrent turn-on calls create one server vault", async () => {
    const parts = await fixture();
    // The per-test lock manager serialises the two turn-ons like the real lock (the second
    // waits, then re-checks), without polling on a timer.
    let binding: Binding | null = null;
    let creates = 0;
    const make = () =>
      service(parts, {
        currentBinding: async () => binding,
        firstDevice: (async () => {
          creates += 1;
          binding = parts.binding;
          return { binding: parts.binding, vaultKey: parts.raws.A!, epoch: 1 };
        }) as never,
        runRound: async () => ({ applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], seq: 0, uploaded: 0 }) as unknown as RoundOutcome,
        remote: { ...parts.remote, createVault: async () => "A" } as Remote,
      });
    const first = make();
    const second = make();
    (first as unknown as { remote: Remote | null }).remote = { ...parts.remote, createVault: async () => "A" } as Remote;
    (second as unknown as { remote: Remote | null }).remote = { ...parts.remote, createVault: async () => "A" } as Remote;
    const results = await Promise.all([first.turnOn(), second.turnOn()]);
    expect(creates).toBe(1);
    expect(results.map((result) => result.vaultId)).toEqual(["A", "A"]);
    first.stop();
    second.stop();
    vi.unstubAllGlobals();
  });

  it("serializes refresh across page and Worker contexts", async () => {
    let tail: Promise<unknown> = Promise.resolve();
    vi.stubGlobal("navigator", {
      locks: {
        request: (_name: string, run: () => Promise<unknown>) => {
          const next = tail.then(run, run);
          tail = next.catch(() => undefined);
          return next;
        },
      },
    });
    const order: string[] = [];
    const task = (name: string) => withRefreshLock(async () => {
      order.push(`${name}:start`);
      await Promise.resolve();
      order.push(`${name}:end`);
    });
    await Promise.all([task("page"), task("worker")]);
    expect(order).toEqual(["page:start", "page:end", "worker:start", "worker:end"]);
  });
});

describe("live editing in the browser sync service (#rhvuk939)", () => {
  const liveStore = {
    readWithOwnHash: async () => null,
    versionOfBytes: async () => null,
    contentHash: () => "h",
    saveLiveVersion: async () => false,
    syncWrite: async () => undefined,
    syncWriteConflictCopy: async () => undefined,
  };
  type Internals = { binding: Binding | null; remote: Remote | null; runRound: () => Promise<void>; roundNow: () => Promise<void>; activateBinding: () => Promise<void> };

  it("#rwxt36fx: sync.state reports a stored binding's vault id before this.binding is loaded", async () => {
    const parts = await fixture();
    const sync = service(parts, { trigger: undefined, currentBinding: async () => parts.binding, runRound: rounds().runRound });
    expect((sync as unknown as { binding: Binding | null }).binding).toBeNull();
    await expect(sync.command("sync.state", {})).resolves.toMatchObject({ vaultId: parts.binding.vaultId });
  });

  it("#sy2rben6: sync.state reports the stored binding's role for a shared vault member", async () => {
    const parts = await fixture();
    const read = service(parts, { trigger: undefined, currentBinding: async () => ({ ...parts.binding, role: "read" }), runRound: rounds().runRound });
    await expect(read.command("sync.state", {})).resolves.toMatchObject({ vaultId: parts.binding.vaultId, role: "read" });
    const edit = service(parts, { trigger: undefined, currentBinding: async () => ({ ...parts.binding, role: "edit" }), runRound: rounds().runRound });
    await expect(edit.command("sync.state", {})).resolves.toMatchObject({ vaultId: parts.binding.vaultId, role: "edit" });
  });

  it("#rwxt36fx: sync.live.open during startup waits for it (bounded) instead of failing at not_live", async () => {
    const parts = await fixture();
    let finishBinding!: (binding: Binding | null) => void;
    const binding = new Promise<Binding | null>((resolve) => { finishBinding = resolve; });
    const sync = service(parts, { currentBinding: () => binding, runRound: rounds().runRound });
    const starting = sync.start();
    let settled = "pending";
    let failure: unknown = null;
    const opening = sync.command("sync.live.open", { path: "Page.md" }).catch((error: unknown) => {
      failure = error;
      settled = "rejected";
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe("pending");
    finishBinding(parts.binding);
    await starting;
    await opening;
    expect(settled).toBe("rejected");
    expect(failure).toMatchObject({ code: "not_live" });
  });

  it("#dvshm8de: a live open before start does not start sync", async () => {
    const parts = await fixture();
    const currentBinding = vi.fn(async () => parts.binding);
    const sync = service(parts, { currentBinding, runRound: rounds().runRound });
    await expect(sync.command("sync.live.open", { path: "Page.md" })).rejects.toMatchObject({ code: "not_live" });
    expect(currentBinding).not.toHaveBeenCalled();
  });

  it("#dvshm8de: a live bridge wait timeout is logged in the service and bounded at 30 s", async () => {
    const parts = await fixture();
    fakeTimers();
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    let finishBinding!: (binding: Binding | null) => void;
    const binding = new Promise<Binding | null>((resolve) => { finishBinding = resolve; });
    const sync = service(parts, { currentBinding: () => binding, runRound: rounds().runRound });
    const starting = sync.start();
    let failure: unknown = null;
    const opening = sync.command("sync.live.open", { path: "Page.md" }).catch((error: unknown) => {
      failure = error;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(failure).toBeNull();
    expect(info).not.toHaveBeenCalledWith("[gumply live] live_bridge_wait_timeout");
    await vi.advanceTimersByTimeAsync(1);
    await opening;
    expect(failure).toMatchObject({ code: "live_bridge_wait_timeout" });
    expect(info).toHaveBeenCalledWith("[gumply live] live_bridge_wait_timeout");
    finishBinding(null);
    await starting;
    info.mockRestore();
  });

  it("#rwxt36fx: a new start hands an open waiting on the previous start over to the new one", async () => {
    const parts = await fixture();
    let finishFirst!: (binding: Binding | null) => void;
    let finishSecond!: (binding: Binding | null) => void;
    const first = new Promise<Binding | null>((resolve) => { finishFirst = resolve; });
    const second = new Promise<Binding | null>((resolve) => { finishSecond = resolve; });
    let calls = 0;
    const sync = service(parts, {
      currentBinding: () => (++calls === 1 ? first : second),
      runRound: rounds().runRound,
    });
    const firstStart = sync.start();
    let settled = "pending";
    let failure: unknown = null;
    const opening = sync.command("sync.live.open", { path: "Page.md" }).catch((error: unknown) => {
      failure = error;
      settled = "rejected";
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe("pending");
    const secondStart = sync.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The old setup finishes with null; the open must still follow the new start, not fail now.
    finishFirst(null);
    await firstStart;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe("pending");
    finishSecond(parts.binding);
    await secondStart;
    await opening;
    expect(settled).toBe("rejected");
    expect(failure).toMatchObject({ code: "not_live" });
  });

  it("has no live editing with the kill switch off: the page stays a normal page", async () => {
    const parts = await fixture();
    const on = service(parts, { trigger: undefined, liveStore, liveEnabled: () => true, currentBinding: async () => parts.binding, runRound: rounds().runRound });
    const off = service(parts, { trigger: undefined, liveStore, liveEnabled: () => false, currentBinding: async () => parts.binding, runRound: rounds().runRound });
    for (const sync of [on, off]) {
      (sync as unknown as Internals).binding = parts.binding;
      (sync as unknown as Internals).remote = parts.remote;
      await (sync as unknown as Internals).activateBinding();
    }
    await expect(on.command("sync.live.close", { path: "Page.md" })).resolves.toEqual({ ok: true });
    await expect(off.command("sync.live.close", { path: "Page.md" })).rejects.toMatchObject({ code: "not_live" });
    await expect(off.command("sync.live.open", { path: "Page.md" })).rejects.toMatchObject({ code: "not_live" });
  });

  /** A service with live editing on, bound to `binding`, and its live part's dependencies. */
  async function liveService(parts: Awaited<ReturnType<typeof fixture>>, binding: Binding) {
    const sync = service(parts, { trigger: undefined, liveStore, liveEnabled: () => true, currentBinding: async () => binding, runRound: rounds().runRound });
    (sync as unknown as Internals).binding = binding;
    (sync as unknown as Internals).remote = parts.remote;
    await (sync as unknown as Internals).activateBinding();
    const live = (sync as unknown as { live: { deps: { readOnly: () => boolean }; close: () => Promise<void> } | null }).live;
    if (!live) throw new Error("no live part");
    return { sync, live };
  }

  it("lets only an owner or an editor seed: a reader or an unknown role joins read-only", async () => {
    const parts = await fixture();
    const readOnly = async (role: Binding["role"] | undefined) => {
      const binding = { ...parts.binding, ...(role ? { role } : {}) } as Binding;
      if (!role) delete (binding as { role?: unknown }).role;
      return (await liveService(parts, binding)).live.deps.readOnly();
    };
    expect(await readOnly("owner")).toBe(false);
    expect(await readOnly("edit")).toBe(false);
    expect(await readOnly("read")).toBe(true);
    expect(await readOnly(undefined)).toBe(true);
    expect(await readOnly("view" as Binding["role"])).toBe(true);
  });

  it("closes live editing when sync stops: no session or page lock is left behind", async () => {
    const parts = await fixture();
    // Turning sync off and switching vaults both stop the service.
    const { sync, live } = await liveService(parts, parts.binding);
    const close = vi.spyOn(live, "close");
    sync.stop();
    expect(close).toHaveBeenCalled();
    await expect(sync.command("sync.live.close", { path: "Page.md" })).rejects.toMatchObject({ code: "not_live" });
  });

  it("keeps live sessions when the account dialog says auth changed but nothing did", async () => {
    const parts = await fixture();
    let binding: Binding = parts.binding;
    const sync = service(parts, { trigger: undefined, liveStore, liveEnabled: () => true, currentBinding: async () => binding, runRound: rounds().runRound });
    created.push(sync);
    await sync.start();
    const liveOf = () => (sync as unknown as { live: { close: () => Promise<void> } | null }).live;
    const first = liveOf();
    if (!first) throw new Error("no live part");
    const close = vi.spyOn(first, "close");
    // The dialog sends it each time it opens while the account is ready.
    await sync.command("sync.authChanged", null);
    expect(close).not.toHaveBeenCalled();
    expect(liveOf()).toBe(first);

    // Another vault bound: a real change restarts, live included.
    binding = { ...parts.binding, bindingId: "binding-2" };
    await sync.command("sync.authChanged", null);
    expect(close).toHaveBeenCalled();
    const second = liveOf();
    expect(second).not.toBe(first);

    // Another device of the account (signed in again): restarts too.
    const closeSecond = vi.spyOn(second!, "close");
    await parts.auth.updateMaterial((latest) => ({ ...latest, deviceId: "device-2" }));
    await sync.command("sync.authChanged", null);
    expect(closeSecond).toHaveBeenCalled();
  });

  it("has no live editing without the Worker's store", async () => {
    const parts = await fixture();
    const sync = service(parts, { trigger: undefined, liveEnabled: () => true, currentBinding: async () => parts.binding, runRound: rounds().runRound });
    (sync as unknown as Internals).binding = parts.binding;
    (sync as unknown as Internals).remote = parts.remote;
    await (sync as unknown as Internals).activateBinding();
    await expect(sync.command("sync.live.close", { path: "Page.md" })).rejects.toMatchObject({ code: "not_live" });
  });

  it("has a round leave alone a page live in another tab", async () => {
    const parts = await fixture();
    let excluded: string[] = [];
    let liveRooms: LoopParams["liveRooms"];
    const sync = service(parts, {
      trigger: undefined,
      liveStore,
      liveEnabled: () => true,
      currentBinding: async () => parts.binding,
      locks: {
        request: (name, options, run) => locks.manager.request(name, options, run),
        query: async () => ({ held: [{ name: "gumply:live:A:Notes/Plan.md" }, { name: "gumply:live:B:Other.md" }, { name: "gumply:sync:binding-1" }] }),
      },
      runRound: async (params) => {
        excluded = [...(params.excludePaths?.() ?? [])];
        liveRooms = params.liveRooms;
        return OUTCOME;
      },
    });
    (sync as unknown as Internals).binding = parts.binding;
    (sync as unknown as Internals).remote = parts.remote;
    await (sync as unknown as Internals).activateBinding();
    await (sync as unknown as Internals).runRound();
    expect(excluded).toEqual(["Notes/Plan.md"]);
    // #2cfkvgw7: the round asks this tab's live wiring for the rooms pages were left in here.
    expect(liveRooms!.get("Page.md")).toBeUndefined();
    const left = { room: "r", sv: new Uint8Array([0]), hash: "a".repeat(64) };
    const asked: string[] = [];
    (sync as unknown as { live: { liveRooms: unknown } }).live.liveRooms = {
      get: (path: string) => { asked.push(`get:${path}`); return left; },
      take: (path: string) => { asked.push(`take:${path}`); return left; },
    };
    expect(liveRooms!.get("Page.md")).toBe(left);
    expect(liveRooms!.take("Page.md")).toBe(left);
    expect(asked).toEqual(["get:Page.md", "take:Page.md"]);
  });

  it("waits for another tab's round before the round a join needs, instead of skipping it", async () => {
    const parts = await fixture();
    const counter = rounds();
    const sync = service(parts, { currentBinding: async () => parts.binding, runRound: counter.runRound });
    (sync as unknown as Internals).binding = parts.binding;
    (sync as unknown as Internals).remote = parts.remote;
    let release!: () => void;
    let holding!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const other = locks.manager.request("gumply:sync:binding-1", {}, () => {
      holding();
      return new Promise<void>((resolve) => (release = resolve));
    });
    await held;
    let done = false;
    const join = (sync as unknown as Internals).roundNow().then(() => { done = true; });
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    expect(done).toBe(false);
    expect(counter.count).toBe(0);
    release();
    await other;
    await join;
    expect(counter.count).toBe(1);
  });
});

