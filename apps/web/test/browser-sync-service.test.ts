import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decryptCommit,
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
import type { RoundOutcome } from "@gumply/sync-engine/loop";
import type { Binding } from "@gumply/sync-engine/onboarding";
import { BrowserSyncService, type BrowserSyncConfig, type BrowserSyncDeps, type SyncAuth } from "../src/engine/sync/service.js";
import type { BrowserKeyMaterial } from "../src/lib/browser-keys.js";
import { withRefreshLock } from "../src/lib/refresh-lock.js";

const ACCOUNT = "account-1";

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
  return new BrowserSyncService(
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

  it("clears the open marker after one download and never downloads twice", async () => {
    const parts = await fixture();
    let downloads = 0;
    let binding: Binding | null = null;
    const config = { openVaultId: "A" };
    const sync = new BrowserSyncService(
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
    const roundStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const sync = service(parts, {
      currentBinding: async () => parts.binding,
      runRound: async () => {
        calls += 1;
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
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(2);
  });

  it("two tabs on one binding never run two rounds (cross-tab lock)", async () => {
    const parts = await fixture();
    const held = new Set<string>();
    vi.stubGlobal("navigator", {
      locks: {
        request: async (name: string, options: { ifAvailable?: boolean }, run: (lock: unknown) => Promise<unknown>) => {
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
    let calls = 0;
    let release: (() => void) | null = null;
    let started: (() => void) | null = null;
    const roundStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const make = (_label?: string) =>
      service(parts, {
        currentBinding: async () => parts.binding,
        runRound: async () => {
          calls += 1;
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
    // The busy tab retries shortly instead of waiting for the 30 s poll.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(calls).toBe(2);
    first.stop();
    second.stop();
    vi.unstubAllGlobals();
  });

  it("two tabs opening the same vault download and bind exactly once", async () => {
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
    const rounds = new Map<string, number>();
    let release: (() => void) | null = null;
    let started: (() => void) | null = null;
    const previewStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const make = (label: string) =>
      new BrowserSyncService(
        {
          store: {} as EngineVaultStore,
          post: () => undefined,
          auth: parts.auth,
          remote: parts.remote,
          currentBinding: async () => binding,
          runRound: async () => {
            rounds.set(label, (rounds.get(label) ?? 0) + 1);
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
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect((first as unknown as { binding: Binding | null }).binding?.vaultId).toBe("A");
    expect((second as unknown as { binding: Binding | null }).binding?.vaultId).toBe("A");
    expect(rounds.get("first")).toBeGreaterThan(0);
    expect(rounds.get("second")).toBeGreaterThan(0);
    first.stop();
    second.stop();
    vi.unstubAllGlobals();
  });


  it("a tab that loses the download lock retries and binds without a reload", async () => {
    const parts = await fixture();
    let binding: Binding | null = null;
    let downloads = 0;
    const sync = new BrowserSyncService(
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
        runRound: async () => ({ applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], seq: 0, uploaded: 0 }) as unknown as RoundOutcome,
      },
      { issuer: "https://auth.test", clientId: "c", apiUrl: "https://sync.test", openVaultId: "A" },
    );
    await sync.start();
    expect(downloads).toBe(1);
    expect((sync as unknown as { binding: Binding | null }).binding).toBeNull();
    binding = parts.binding;
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect((sync as unknown as { binding: Binding | null }).binding?.vaultId).toBe("A");
    expect((sync as unknown as { config: { openVaultId?: string } }).config.openVaultId).toBeUndefined();
    expect(downloads).toBe(1);
    sync.stop();
  });

  it("runs no 30 s round while the socket is connected", async () => {
    vi.useFakeTimers();
    const parts = await fixture();
    let rounds = 0;
    const trigger = { connected: true, start: () => undefined, stop: () => undefined };
    const sync = service(parts, {
      currentBinding: async () => parts.binding,
      trigger,
      runRound: async () => {
        rounds += 1;
        return { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], seq: 0, uploaded: 0 } as unknown as RoundOutcome;
      },
    });
    await sync.start();
    await vi.advanceTimersByTimeAsync(0);
    const afterStart = rounds;
    expect(afterStart).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rounds).toBe(afterStart);
    trigger.connected = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rounds).toBe(afterStart + 1);
    sync.stop();
    vi.useRealTimers();
  });

  it("ignores another vault's socket event", async () => {
    const parts = await fixture();
    let rounds = 0;
    const sync = service(parts, {
      currentBinding: async () => parts.binding,
      runRound: async () => {
        rounds += 1;
        return { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], seq: 0, uploaded: 0 } as unknown as RoundOutcome;
      },
    });
    (sync as unknown as { binding: Binding | null }).binding = parts.binding;
    (sync as unknown as { remote: Remote | null }).remote = parts.remote;
    (sync as unknown as { socketEvent: (event: unknown) => void }).socketEvent({ event: "vault.updated", vault: "other" });
    expect(rounds).toBe(0);
    (sync as unknown as { socketEvent: (event: unknown) => void }).socketEvent({ event: "vault.updated", vault: "A" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rounds).toBe(1);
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
    const held = new Set<string>();
    vi.stubGlobal("navigator", {
      locks: {
        request: async (name: string, optionsOrRun: unknown, maybeRun?: (lock: unknown) => Promise<unknown>) => {
          const run = (typeof optionsOrRun === "function" ? optionsOrRun : maybeRun) as (lock: unknown) => Promise<unknown>;
          if (held.has(name)) {
            // Serialize like the real lock (the second waits, then re-checks).
            while (held.has(name)) await new Promise((resolve) => setTimeout(resolve, 0));
          }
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
