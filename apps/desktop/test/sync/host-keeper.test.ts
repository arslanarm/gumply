import { describe, expect, it } from "vitest";
import { createHostKeeper } from "../../src/sync/host-keeper.js";

interface FakeHost { id: number }

describe("W3c host keeper", () => {
  it("concurrent ready calls create one host", async () => {
    let current: { host: FakeHost; accountId: string; hasAccount: boolean } | null = null;
    let created = 0;
    const keeper = createHostKeeper<FakeHost>({
      current: () => current,
      create: async (accountId) => {
        await Promise.resolve();
        current = { host: { id: ++created }, accountId, hasAccount: true };
        return current.host;
      },
      close: async () => undefined,
      clear: () => { current = null; },
    });
    await Promise.all([keeper.ensure("a", true), keeper.ensure("a", true)]);
    expect(created).toBe(1);
  });

  it("ensure while the launch create is pending gives one host", async () => {
    let current: { host: FakeHost; accountId: string; hasAccount: boolean } | null = null;
    let created = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const keeper = createHostKeeper<FakeHost>({
      current: () => current,
      create: async (accountId) => {
        await gate;
        current = { host: { id: ++created }, accountId, hasAccount: true };
        return current.host;
      },
      close: async () => undefined,
      clear: () => { current = null; },
    });
    const launch = keeper.ensure("a", true);
    const ready = keeper.ensure("a", true);
    release();
    await Promise.all([launch, ready]);
    expect(created).toBe(1);
  });

  it("replaces a host without the account pair and closes the old one", async () => {
    const closed: number[] = [];
    let current: { host: FakeHost; accountId: string; hasAccount: boolean } | null = { host: { id: 1 }, accountId: "a", hasAccount: false };
    let created = 0;
    const keeper = createHostKeeper<FakeHost>({
      current: () => current,
      create: async (accountId) => {
        current = { host: { id: ++created + 1 }, accountId, hasAccount: true };
        return current.host;
      },
      close: async (host) => { closed.push(host.id); },
      clear: () => { current = null; },
    });
    await keeper.ensure("a", true);
    expect(closed).toEqual([1]);
    expect(current!.hasAccount).toBe(true);
  });

  it("sign-out closes and clears", async () => {
    const closed: number[] = [];
    let current: { host: FakeHost; accountId: string; hasAccount: boolean } | null = { host: { id: 7 }, accountId: "a", hasAccount: true };
    const keeper = createHostKeeper<FakeHost>({
      current: () => current,
      create: async () => null,
      close: async (host) => { closed.push(host.id); },
      clear: () => { current = null; },
    });
    await keeper.signOut();
    expect(closed).toEqual([7]);
    expect(current).toBeNull();
  });
});
