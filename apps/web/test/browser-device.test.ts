import { describe, expect, it, vi } from "vitest";
import { resolveAuthConfig } from "../src/lib/auth-config.js";
import { createMemoryKeyStore, type BrowserKeyMaterial } from "../src/lib/browser-keys.js";
import { BrowserDevice, pickConfirmIndices } from "../src/lib/browser-device.js";
import type { BrowserAuth, BrowserSession } from "../src/lib/browser-auth.js";

const ACCOUNT = "account-1";
const NOW = 1_000_000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function material(overrides: Partial<BrowserKeyMaterial> = {}): Promise<BrowserKeyMaterial> {
  const auth = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const x = (await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  return {
    version: 1,
    accountId: ACCOUNT,
    deviceId: "device-1",
    deviceName: "Test",
    accountPublicKey: new Uint8Array(32),
    devicePublicKey: new Uint8Array(32),
    devicePrivateKey: x.privateKey,
    deviceAuthPublicKey: new Uint8Array(32),
    deviceAuthPrivateKey: auth.privateKey,
    deviceWrapSecretKey: (await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as unknown as CryptoKey,
    vaultKeys: new Map(),
    setupConfirmed: true,
    session: { token: "session-1", expiresAt: NOW + 3_600_000 },
    ...overrides,
  } as BrowserKeyMaterial;
}

const session: BrowserSession = {
  issuer: "https://auth.test",
  clientId: "c",
  accountId: "sub",
  accessToken: "access",
  expiresAt: NOW + 3_600_000,
  refreshToken: "refresh",
};

function device(options: { auth?: BrowserAuth | null; keys?: ReturnType<typeof createMemoryKeyStore>; fetch?: typeof fetch }) {
  const fakeAuth = { current: async () => (options.auth === null ? null : session) } as unknown as BrowserAuth;
  return new BrowserDevice({
    auth: options.auth === null ? fakeAuth : (options.auth ?? fakeAuth),
    keys: options.keys ?? createMemoryKeyStore(),
    deviceName: "Test",
    baseUrl: () => "https://sync.test",
    now: () => NOW,
    fetch: options.fetch,
  });
}

describe("B8 browser device", () => {
  it("asks for two different confirmation words, including with a stubbed RNG of 11", () => {
    expect(pickConfirmIndices(() => 11)).toEqual([12, 1]);
    for (let i = 0; i < 500; i += 1) {
      const [a, b] = pickConfirmIndices(() => Math.floor(Math.random() * 12));
      expect(a).toBeGreaterThanOrEqual(1);
      expect(a).toBeLessThanOrEqual(12);
      expect(b).toBeGreaterThanOrEqual(1);
      expect(b).toBeLessThanOrEqual(12);
      expect(a).not.toBe(b);
    }
  });

  it("maps status: signed out, 401, needs setup, needs recovery", async () => {
    expect((await device({ auth: null }).status()).state).toBe("signed_out");
    expect((await device({ fetch: (async () => json({ error: "unauthorized" }, 401)) as typeof fetch }).status()).state).toBe("signed_out");

    const noKeys = createMemoryKeyStore();
    const setups = device({ keys: noKeys, fetch: (async (input: RequestInfo | URL) => String(input).endsWith("/api/me") ? json({ accountId: ACCOUNT }) : json({ publicKey: null })) as typeof fetch });
    expect(await setups.status()).toMatchObject({ state: "needs_setup", accountId: ACCOUNT });

    const recover = device({ keys: createMemoryKeyStore(), fetch: (async (input: RequestInfo | URL) => String(input).endsWith("/api/me") ? json({ accountId: ACCOUNT }) : json({ publicKey: "abc" })) as typeof fetch });
    expect((await recover.status()).state).toBe("needs_recovery");
  });

  it("clears key material when the signed-in account changes", async () => {
    const keys = createMemoryKeyStore();
    await keys.save(await material({ accountId: "someone-else", accountPrivateKey: undefined, setupConfirmed: false }));
    const next = device({
      keys,
      fetch: (async (input: RequestInfo | URL) => String(input).endsWith("/api/me") ? json({ accountId: ACCOUNT }) : json({ publicKey: null })) as typeof fetch,
    });
    expect((await next.status()).state).toBe("needs_setup");
    expect(await keys.load()).toBeNull();
  });

  it("maps a revoked device to device_removed after the session retry", async () => {
    const keys = createMemoryKeyStore();
    await keys.save(await material());
    let listCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/devices") {
        listCalls += 1;
        return listCalls === 1 ? json({ error: "device_session_required" }, 403) : json({ error: "device_not_found" }, 404);
      }
      if (path.endsWith("/challenge")) return json({ challenge: "challenge", expiresAt: new Date(NOW + 60_000).toISOString() });
      if (path.endsWith("/session")) return json({ token: "session-2", expiresAt: new Date(NOW + 3_600_000).toISOString() });
      return json({}, 404);
    }) as typeof fetch;
    expect(await device({ keys, fetch: fetchImpl }).checkRemoved()).toBe(true);
    expect(listCalls).toBe(2);
  });

  it("the memory key store updates and clears", async () => {
    const keys = createMemoryKeyStore();
    const first = await material();
    await keys.save(first);
    const next = await keys.update((latest) => ({ ...latest, deviceName: "Renamed" }));
    expect(next.deviceName).toBe("Renamed");
    expect((await keys.load())?.deviceName).toBe("Renamed");
    await keys.clear();
    expect(await keys.load()).toBeNull();
  });
});

describe("B8 auth config", () => {
  it("ignores a planted localStorage override unless the dev/test flag allows it", () => {
    vi.stubGlobal("window", { location: { origin: "https://app.test" } });
    const planted = { issuer: "https://evil.test", clientId: "evil", apiUrl: "https://evil.test/api" };
    const production = resolveAuthConfig({}, planted, false);
    expect(production.issuer).toBe("https://auth.gumply.plony.kz");
    expect(production.clientId).toBe("");
    expect(production.syncBaseUrl).toBe("https://app.test");
    const test = resolveAuthConfig({}, planted, true);
    expect(test).toEqual({ issuer: "https://evil.test", clientId: "evil", syncBaseUrl: "https://evil.test/api" });
    // Build-time configuration always wins over a stored override.
    expect(resolveAuthConfig({ VITE_GUMPLY_ISSUER: "https://real.test" }, planted, true).issuer).toBe("https://real.test");
    vi.unstubAllGlobals();
  });
});
