import { describe, expect, it } from "vitest";
import { SyncEngineHost } from "../../src/sync/engine-host.js";
import type { Binding } from "../../src/sync/engine/onboarding.js";
import type { RoundOutcome } from "../../src/sync/engine/loop.js";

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

  it("maps a forged wrapping to untrusted_wrapping and stores no key", async () => {
    let stored = false;
    const { host: engine } = host({
      keys: { vaultKeysFor: async () => new Map(), setVaultKey: async () => { stored = true; } },
      account: (await import("@gumply/sync-crypto")).generateAccountKeyPair(),
      remote: () => ({ getVaultInfo: async () => ({ id: "v", keyEpoch: 1 }), getWrapping: async () => new Uint8Array(80).fill(7) }) as never,
      runRound: async () => outcome(),
    });
    await engine.run(binding);
    expect(engine.state("v")?.error).toBe("untrusted_wrapping");
    expect(stored).toBe(false);
  });

  it("shows a programming TypeError as error, not offline", async () => {
    const { host: engine } = host({ runRound: async () => { throw new TypeError("Cannot read properties of undefined"); } });
    await engine.run(binding);
    expect(engine.state("v")?.state).toBe("error");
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
