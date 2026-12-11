/**
 * C3: the first-device setup sequence against the open in-process sync test
 * server, with the safeStorage envelope faked.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  deriveRecoveryAesKey,
  fromBase64,
  recoveryWordsToEntropy,
  unwrapAccountPrivateKey,
  type AccountBinding,
} from "@gumply/sync-crypto";
import { startTestSyncServer, type TestSyncServer } from "../../../../packages/sync-test-server/src/index.js";
import { createJwtVerifier, startTestIssuer } from "../../e2e/support/oidc-issuer.js";
import type { SafeStorageLike } from "../../src/sync-token-store.js";
import { SyncKeysStore } from "../../src/sync/keys-store.js";
import { SyncSetup, type SyncAuthLike } from "../../src/sync/setup.js";
import { SyncAuth, type StoredSession, type TokenStore } from "../../src/sync-auth.js";
import { SyncApiClient, SyncApiError } from "../../src/sync/client.js";
import { SyncRequestError } from "../../src/sync/types.js";
import { createEngineHost } from "../../src/sync/engine-host.js";
import { loadBindings, saveBindings } from "../../src/sync/engine/onboarding.js";
import { turnedOffVault } from "../../src/sync/turned-off.js";
import { conflictCopyName } from "../../src/sync/engine/conflict-copy.js";
import { VaultStore } from "../../../server/src/vault-store.js";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

function fakeSafeStorage(): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(`sealed:${text}`, "utf8"),
    decryptString: (buffer) => {
      const text = buffer.toString("utf8");
      if (!text.startsWith("sealed:")) throw new Error("bad ciphertext");
      return text.slice("sealed:".length);
    },
    getSelectedStorageBackend: () => "gnome_libsecret",
  };
}

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), "gumply-sync-setup-"));
  // Real JWT verification against the issuer double's JWKS, as the server does.
  const issuer = await startTestIssuer();
  const accountId = randomUUID();
  const verify = createJwtVerifier({ issuer: issuer.issuer, audience: issuer.audience, jwksUri: issuer.jwksUri });
  const server = await startTestSyncServer({
    accountId,
    auth: {
      verify: (token) => verify(token),
      resolveAccount: async () => ({ id: accountId }),
      isAllowlisted: async () => true,
    },
  });
  const token = await issuer.issueIdToken("account-ada");
  const baseUrl = server.baseUrl;
  const store = new SyncKeysStore(join(dir, "sync-keys.json"), fakeSafeStorage(), () => undefined, {
    allowPlainText: true,
    platform: "linux",
  });
  const auth: SyncAuthLike = {
    signIn: async () => ({ signedIn: true, accountId }),
    signOut: async () => undefined,
    status: async () => ({ signedIn: true, accountId }),
    getAccessToken: async () => token,
    retry: () => undefined,
  };
  const setup = new SyncSetup({ auth, keys: store, deviceName: "Test laptop", baseUrl: () => baseUrl });
  const handle: {
    dir: string;
    server: TestSyncServer;
    token: string;
    baseUrl: string;
    accountId: string;
    store: SyncKeysStore;
    setup: SyncSetup;
    close(): Promise<void>;
  } = {
    dir,
    server,
    token,
    baseUrl,
    accountId,
    store,
    setup,
    async close() {
      await server.close();
      await issuer.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
  return handle;
}

describe("first-device setup", () => {
  it("keeps a vault key written between confirmRecovery's read and update", { timeout: 30_000 }, async () => {
    const h = await harness();
    try {
      let raced = false;
      const setup = new SyncSetup({
        auth: { signIn: async () => ({ signedIn: true, accountId: h.accountId }), signOut: async () => undefined, status: async () => ({ signedIn: true, accountId: h.accountId }), getAccessToken: async () => h.token, retry: () => undefined },
        keys: h.store,
        deviceName: "Test laptop",
        baseUrl: () => h.baseUrl,
        clientFactory: (deps) => {
          const real = new SyncApiClient(deps);
          return new Proxy(real, {
            get(target, prop, receiver) {
              if (prop === "putRecovery") {
                return async (wrapped: string) => {
                  await h.store.setVaultKey("vault-race", 1, new Uint8Array(32).fill(9));
                  raced = true;
                  return target.putRecovery(wrapped);
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      });
      const result = await setup.setup();
      const typed = result.recovery!.confirmIndices.map((index) => result.recovery!.words[index - 1]!);
      const confirmed = await setup.confirmRecovery(typed);
      expect(raced).toBe(true);
      expect(confirmed.phase).toBe("ready");
      const material = await h.store.load();
      expect(material?.setupConfirmed).toBe(true);
      expect(material!.vaultKeys!["vault-race"]).toBeDefined();
    } finally {
      await h.close();
    }
  });

  it("turnOn stores the vault key before it resolves", { timeout: 30_000 }, async () => {
    const h = await harness();
    const vaultDir = join(h.dir, "new-vault");
    let store!: VaultStore;
    const stores = new Map<string, VaultStore>();
    const storeFor = (root: string): VaultStore => {
      let found = stores.get(root);
      if (!found) {
        found = new VaultStore(root);
        stores.set(root, found);
      }
      return found;
    };
    try {
      await h.setup.setup();
      await mkdir(vaultDir, { recursive: true });
      await writeFile(join(vaultDir, "Same.md"), "server text");
      store = storeFor(vaultDir);
      const material = (await h.store.load())!;
      const account = await h.setup.accountKeyPair();
      const now = new Date("2026-12-08T10:00:00.000Z");
      const engine = createEngineHost({
        setup: h.setup,
        keys: h.store,
        storeFor,
        author: { account: material.accountId, device: material.deviceId, deviceName: material.deviceName },
        accountId: material.accountId,
        account,
        syncDir: join(h.dir, "sync"),
        now: () => now,
      });
      const result = await engine.turnOnFolder(vaultDir);
      const keys = await h.store.vaultKeysFor(result.binding.vaultId);
      expect(keys.get(result.epoch)).toEqual(result.vaultKey);
      expect((await h.store.load())?.vaultKeys![result.binding.vaultId]).toBeDefined();

      const secondDir = join(h.dir, "second-vault");
      await mkdir(secondDir, { recursive: true });
      await writeFile(join(secondDir, "Local.md"), "my local text");
      await writeFile(join(secondDir, "Same.md"), "local text");
      const preview = await engine.previewLinkFolder({ root: secondDir, vaultId: result.binding.vaultId, bindingId: "b2" });
      expect(preview.summary).toContain("Linking:");
      // Files go up, but to the person's own vault: nobody else sees them.
      expect(preview.files).toContain("Local.md");
      expect(preview).not.toHaveProperty("sharing");
      await preview.execute();
      expect((await loadBindings(join(h.dir, "sync"))).bindings.some((binding) => binding.bindingId === "b2")).toBe(true);
      expect((await h.store.vaultKeysFor(result.binding.vaultId)).has(1)).toBe(true);
      expect(await readFile(join(secondDir, "Local.md"), "utf8")).toBe("my local text");
      expect(await readFile(join(secondDir, "Same.md"), "utf8")).toBe("local text");
      expect(preview.summary).toContain("1 differ (kept as copies)");
      const copy = conflictCopyName("Same.md", material.deviceName, now, []);
      expect(await readFile(join(secondDir, copy), "utf8")).toBe("server text");
      expect(await readFile(join(secondDir, "Same.md"), "utf8")).toBe("local text");
      expect(await readFile(join(secondDir, "Local.md"), "utf8")).toBe("my local text");
      const firstNames = (await readdir(vaultDir)).filter((name) => name.endsWith(".md"));
      const firstTexts = await Promise.all(firstNames.map((name) => readFile(join(vaultDir, name), "utf8")));
      expect(firstTexts.filter((text) => text === "server text")).toHaveLength(1);

      const fresh = new SyncKeysStore(join(h.dir, "fresh-keys.json"), fakeSafeStorage(), () => undefined, { allowPlainText: true, platform: "linux" });
      await fresh.save({ ...material, vaultKeys: {} });
      const thirdDir = join(h.dir, "third-vault");
      const freshHost = createEngineHost({
        setup: h.setup,
        keys: fresh,
        storeFor: () => new VaultStore(thirdDir),
        author: { account: material.accountId, device: material.deviceId, deviceName: material.deviceName },
        accountId: material.accountId,
        account,
        syncDir: join(h.dir, "sync"),
      });
      const freshPreview = await freshHost.previewLinkFolder({ root: thirdDir, vaultId: result.binding.vaultId, bindingId: "b3" });
      await freshPreview.execute();
      const freshKey = (await fresh.vaultKeysFor(result.binding.vaultId)).get(result.epoch);
      expect(freshKey).toEqual(result.vaultKey);

      const before = h.server.vaultCount();
      await engine.turnOff(result.binding);
      await expect(engine.turnOnFolder(vaultDir)).rejects.toMatchObject({ code: "needs_linking" });
      const after = h.server.vaultCount();
      expect(after).toBe(before);

      const relink = await engine.previewLinkFolder({ root: vaultDir, vaultId: result.binding.vaultId, bindingId: "b4" });
      await relink.execute();
      expect(await turnedOffVault(join(h.dir, "sync"), vaultDir)).toBeUndefined();
      await expect(engine.turnOnFolder(vaultDir)).rejects.not.toMatchObject({ code: "needs_linking" });

      const otherVault = join(h.dir, "other-vault");
      const other = await engine.turnOnFolder(otherVault);
      expect(h.server.vaultCount()).toBe(before + 1);
      expect(other.binding.vaultId).not.toBe(result.binding.vaultId);
    } finally {
      await h.close();
    }
  });

  it("runs createEngineHost against a bound vault on the in-process server", { timeout: 30_000 }, async () => {
    const h = await harness();
    const vaultDir = join(h.dir, "vault");
    const store = new VaultStore(vaultDir);
    try {
      await h.setup.setup();
      const vaultId = h.server.createVault(h.accountId);
      await h.store.setVaultKey(vaultId, 1, new Uint8Array(32).fill(4));
      const binding = { localFolder: vaultDir, vaultId, accountId: h.accountId, bindingId: "b1" };
      await saveBindings(join(h.dir, "sync"), [binding]);
      const material = (await h.store.load())!;
      const engine = createEngineHost({
        setup: h.setup,
        keys: h.store,
        storeFor: () => store,
        author: { account: h.accountId, device: material.deviceId, deviceName: material.deviceName },
        accountId: h.accountId,
        syncDir: join(h.dir, "sync"),
      });
      await engine.run(binding);
      expect(engine.state(vaultId)?.state).toBe("idle");
      expect(engine.state(vaultId)?.lastSyncedAt).toBeTruthy();
      expect(engine.state(vaultId)?.error).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it("runs the exact order, confirms two words, and survives a restart", { timeout: 30_000 }, async () => {
    const h = await harness();
    try {
      const result = await h.setup.setup();
      expect(result.state.phase).toBe("awaiting-recovery-confirm");
      expect(result.recovery?.words).toHaveLength(12);
      const indices = result.recovery!.confirmIndices;
      expect(indices).toHaveLength(2);
      expect(indices[0]).not.toBe(indices[1]);
      for (const index of indices) expect(index).toBeGreaterThanOrEqual(1), expect(index).toBeLessThanOrEqual(12);

      // Server state: a device, established, and the three account key kinds.
      const serverDevices = h.server.devices(h.accountId);
      expect(serverDevices).toHaveLength(1);
      expect(serverDevices[0]!.establishedAt).not.toBeNull();
      expect(h.server.accountKeys(h.accountId).map((row) => row.kind).sort()).toEqual(["account_public", "device"]);

      // A wrong confirmation is refused and stores nothing.
      await expect(h.setup.confirmRecovery(["wrong", "words"])).rejects.toMatchObject({ code: "recovery_mismatch" });
      const typed = indices.map((index) => result.recovery!.words[index - 1]!);
      await expect(h.setup.confirmRecovery(typed)).resolves.toMatchObject({ phase: "ready" });
      expect(h.server.accountKeys(h.accountId).map((row) => row.kind).sort()).toEqual([
        "account_public",
        "device",
        "recovery",
      ]);

      // The recovery wrapping unwraps to this device's account private key.
      const material = await h.store.load();
      expect(material).not.toBeNull();
      const account: AccountBinding = {
        accountId: h.accountId,
        accountPublicKey: fromBase64(material!.accountPublicKey!),
      };
      const recoveryBlob = h.server.accountKeys(h.accountId).find((row) => row.kind === "recovery")!.wrappedKey!;
      const entropy = await recoveryWordsToEntropy(result.recovery!.words);
      const aesKey = await deriveRecoveryAesKey(entropy, account);
      const recovered = await unwrapAccountPrivateKey(
        aesKey,
        new Uint8Array(recoveryBlob),
        account,
      );
      expect(Buffer.from(recovered).toString("base64")).toBe(material!.accountPrivatePkcs8!);

      // Restart: keys load from the envelope and the device is still established.
      const restartedStore = new SyncKeysStore(
        join(h.dir, "sync-keys.json"),
        fakeSafeStorage(),
        () => undefined,
        { allowPlainText: true, platform: "linux" },
      );
      const restarted = new SyncSetup({
        auth: {
          signIn: async () => ({ signedIn: true, accountId: h.accountId }),
          signOut: async () => undefined,
          status: async () => ({ signedIn: true, accountId: h.accountId }),
          getAccessToken: async () => h.token,
          retry: () => undefined,
        },
        keys: restartedStore,
        deviceName: "Test laptop",
        baseUrl: () => h.baseUrl,
      });
      await expect(restarted.state()).resolves.toMatchObject({ phase: "ready", accountId: h.accountId, deviceId: material!.deviceId });
      const devices = await restarted.devices();
      expect(devices).toHaveLength(1);
      expect(devices[0]).toMatchObject({ id: material!.deviceId, current: true });
      const again = await restarted.setup();
      expect(again.state.phase).toBe("ready");
      expect(again.recovery).toBeUndefined();

      // Revoke another device; the established current device may do that.
      const other = await fetch(`${h.baseUrl}/api/devices`, {
        method: "POST",
        headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Other", publicKey: b64(new Uint8Array(32).fill(4)), authPublicKey: b64(new Uint8Array(32).fill(5)) }),
      });
      expect(other.status).toBe(201);
      const otherId = ((await other.json()) as { id: string }).id;
      await expect(restarted.revoke(material!.deviceId)).rejects.toMatchObject({ code: "cannot_revoke_self" });
      await restarted.revoke(otherId);
      await expect(restarted.devices()).resolves.toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it("never reports ready from stored material when the account id cannot be fetched", async () => {
    const store = {
      load: async () =>
        ({
          accountId: "server-account-a",
          deviceId: "device-a",
          deviceName: "Old laptop",
          setupConfirmed: true,
        }) as never,
      save: async () => undefined,
      clear: async () => undefined,
      get: async () => null,
    };
    const auth: SyncAuthLike = {
      signIn: async () => ({ signedIn: true, accountId: "subject-a" }),
      signOut: async () => undefined,
      status: async () => ({ signedIn: true, accountId: "subject-a" }),
      getAccessToken: async () => "token",
      retry: () => undefined,
    };
    const setup = new SyncSetup({
      auth,
      keys: store as never,
      deviceName: "Test laptop",
      baseUrl: () => "http://127.0.0.1:1",
    });
    await expect(setup.state()).resolves.toMatchObject({ phase: "unreachable", accountId: "server-account-a" });
    await expect(setup.state()).resolves.not.toMatchObject({ phase: "ready" });
  });

  it("refuses first-device setup when the account key already exists on the server", { timeout: 30_000 }, async () => {
    const h = await harness();
    try {
      // Seed a server-side account public key, then start with an empty device store.
      const accountPublic = new Uint8Array(32).fill(9);
      expect(h.server.accounts()).toContain(h.accountId);
      h.server.putAccountPublic(h.accountId, accountPublic);
      await expect(h.setup.setup()).rejects.toMatchObject({ code: "needs_recovery" });
    } finally {
      await h.close();
    }
  });
});

describe("unreachable is not 'not set up' (rc.4 report)", () => {
  const MATERIAL: import("../../src/sync/keys-store.js").SyncKeyMaterial = {
    version: 1 as const,
    setupConfirmed: true,
    accountId: "account-a",
    deviceId: "device-1",
    deviceName: "Plony PC",
    devicePublicKey: "x",
    devicePrivatePkcs8: "x",
    deviceAuthPublicKey: "x",
    deviceAuthPrivatePkcs8: "x",
  };

  async function setupWith(material: boolean, me: () => Promise<{ accountId: string }>) {
    const dir = await mkdtemp(join(tmpdir(), "gumply-sync-unreachable-"));
    const store = new SyncKeysStore(join(dir, "keys.json"), fakeSafeStorage(), () => undefined, { allowPlainText: true, platform: "linux" });
    if (material) await store.save(MATERIAL);
    const auth: SyncAuthLike = {
      signIn: async () => ({ signedIn: true, accountId: "account-a" }),
      signOut: async () => undefined,
      status: async () => ({ signedIn: true, accountId: "account-a" }),
      getAccessToken: async () => "token",
      retry: () => undefined,
    };
    const setup = new SyncSetup({
      auth,
      keys: store,
      deviceName: "Plony PC",
      baseUrl: () => "http://127.0.0.1:1",
      clientFactory: () => ({ me }) as never,
    });
    return { dir, setup };
  }

  it("a transient me() failure with material is unreachable, with the device kept", async () => {
    const { dir, setup } = await setupWith(true, async () => { throw new TypeError("fetch failed"); });
    try {
      expect(await setup.state()).toMatchObject({ phase: "unreachable", accountId: "account-a", deviceId: "device-1", deviceName: "Plony PC" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("retry bypasses the auth backoff through setup.retry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-sync-retry-"));
    const store = new SyncKeysStore(join(dir, "keys.json"), fakeSafeStorage(), () => undefined, { allowPlainText: true, platform: "linux" });
    try {
      await store.save(MATERIAL);
      let retried = 0;
      const auth: SyncAuthLike = {
        signIn: async () => ({ signedIn: true, accountId: "account-a" }),
        signOut: async () => undefined,
        status: async () => ({ signedIn: true, accountId: "account-a" }),
        getAccessToken: async () => "token",
        retry: () => { retried += 1; },
      };
      const setup = new SyncSetup({ auth, keys: store, deviceName: "Plony PC", baseUrl: () => "http://127.0.0.1:1", clientFactory: () => ({ me: async () => ({ accountId: "account-a" }) }) as never });
      await setup.retry();
      expect(retried).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a renewal-required status keeps the device and shows the renew phase", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-sync-renew-"));
    const store = new SyncKeysStore(join(dir, "keys.json"), fakeSafeStorage(), () => undefined, { allowPlainText: true, platform: "linux" });
    try {
      await store.save(MATERIAL);
      const auth: SyncAuthLike = {
        signIn: async () => ({ signedIn: true, accountId: "account-a" }),
        signOut: async () => undefined,
        status: async () => ({ signedIn: true, accountId: "account-a", needsRenewal: true }),
        getAccessToken: async () => "token",
        retry: () => undefined,
      };
      const setup = new SyncSetup({ auth, keys: store, deviceName: "Plony PC", baseUrl: () => "http://127.0.0.1:1", clientFactory: () => ({ me: async () => ({ accountId: "account-a" }) }) as never });
      await expect(setup.state()).resolves.toMatchObject({ phase: "renew", accountId: "account-a", deviceId: "device-1", deviceName: "Plony PC" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Sign in again from renew becomes ready and keeps the keys", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-sync-renew-in-"));
    const store = new SyncKeysStore(join(dir, "keys.json"), fakeSafeStorage(), () => undefined, { allowPlainText: true, platform: "linux" });
    try {
      await store.save(MATERIAL);
      let renew = true;
      const auth: SyncAuthLike = {
        signIn: async () => { renew = false; return { signedIn: true, accountId: "account-a" }; },
        signOut: async () => undefined,
        status: async () => ({ signedIn: true, accountId: "account-a", ...(renew ? { needsRenewal: true } : {}) }),
        getAccessToken: async () => "token",
        retry: () => undefined,
      };
      const setup = new SyncSetup({ auth, keys: store, deviceName: "Plony PC", baseUrl: () => "http://127.0.0.1:1", clientFactory: () => ({ me: async () => ({ accountId: "account-a" }) }) as never });
      expect((await setup.state()).phase).toBe("renew");
      expect((await setup.signIn()).phase).toBe("ready");
      expect((await store.load())?.deviceId).toBe("device-1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a real server refusal is not unreachable", async () => {
    const { dir, setup } = await setupWith(true, async () => { throw new SyncApiError(403, "not_allowlisted"); });
    try {
      expect((await setup.state()).phase).not.toBe("unreachable");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("missing material is still needs-setup", async () => {
    const { dir, setup } = await setupWith(false, async () => { throw new TypeError("fetch failed"); });
    try {
      expect((await setup.state()).phase).toBe("needs-setup");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("retry through a real SyncAuth (Must A)", () => {
  it("setup.retry recovers to ready without advancing the backoff clock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-sync-real-retry-"));
    const keys = new SyncKeysStore(join(dir, "keys.json"), fakeSafeStorage(), () => undefined, { allowPlainText: true, platform: "linux" });
    const NOW = 1_700_000_000_000;
    let current: StoredSession | null = {
      issuer: "https://auth.example",
      clientId: "gumply-desktop",
      accountId: "account-a",
      accessToken: "old",
      refreshToken: "refresh-1",
      expiresAt: NOW - 1000,
    };
    const store: TokenStore = {
      load: async () => current,
      save: async (next) => { current = next; },
      clear: async () => { current = null; },
    };
    let online = false;
    const doFetch = (async (input: unknown) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as { url: string }).url;
      if (url.endsWith("/.well-known/openid-configuration")) {
        return new Response(JSON.stringify({ issuer: "https://auth.example", authorization_endpoint: "https://auth.example/authorize", token_endpoint: "https://auth.example/token", jwks_uri: "https://auth.example/jwks" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (!online) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ access_token: "fresh", token_type: "Bearer", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    try {
      await keys.save({ ...({
        version: 1 as const,
        setupConfirmed: true,
        accountId: "account-a",
        deviceId: "device-1",
        deviceName: "Plony PC",
        devicePublicKey: "x",
        devicePrivatePkcs8: "x",
        deviceAuthPublicKey: "x",
        deviceAuthPrivatePkcs8: "x",
      }) });
      const auth = new SyncAuth({ issuer: "https://auth.example", clientId: "gumply-desktop", openExternal: () => undefined, store, fetch: doFetch, now: () => NOW, log: () => undefined });
      const setup = new SyncSetup({
        auth,
        keys,
        deviceName: "Plony PC",
        baseUrl: () => "https://sync.test",
        clientFactory: (deps) => ({
          me: async () => {
            const token = await deps.getAccessToken();
            if (!token) throw new SyncApiError(401, "not_signed_in");
            return { accountId: "account-a" };
          },
        }) as never,
      });
      expect((await setup.state()).phase).toBe("unreachable");
      online = true;
      expect((await setup.retry()).phase).toBe("ready");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("setup logging and device-only material (Kaktuzz rc.4)", () => {
  it("logs the failing setup step and its code", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-sync-step-log-"));
    const store = new SyncKeysStore(join(dir, "keys.json"), fakeSafeStorage(), () => undefined, { allowPlainText: true, platform: "linux" });
    const logs: string[] = [];
    try {
      const auth: SyncAuthLike = {
        signIn: async () => ({ signedIn: true, accountId: "account-a" }),
        signOut: async () => undefined,
        status: async () => ({ signedIn: true, accountId: "account-a" }),
        getAccessToken: async () => "token",
        retry: () => undefined,
      };
      const setup = new SyncSetup({
        auth,
        keys: store,
        deviceName: "Plony PC",
        baseUrl: () => "http://127.0.0.1:1",
        log: (code) => logs.push(code),
        clientFactory: () => ({ me: async () => { throw new SyncRequestError(409, "needs_setup"); } }) as never,
      });
      await expect(setup.setup()).rejects.toMatchObject({ code: "needs_setup" });
      await expect.poll(() => logs).toContain("setup_failed:me:needs_setup");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("device-only material plus an empty server completes setup and keeps the device id", { timeout: 30_000 }, async () => {
    const h = await harness();
    try {
      await h.setup.ensureDeviceForAccount();
      const deviceId = (await h.store.load())?.deviceId;
      expect(deviceId).toBeTruthy();
      const result = await h.setup.setup();
      expect(result.recovery?.words).toHaveLength(12);
      const material = await h.store.load();
      expect(material?.deviceId).toBe(deviceId);
      expect(material?.accountPublicKey).toBeTruthy();
      expect(material?.accountPrivatePkcs8).toBeTruthy();
    } finally {
      await h.close();
    }
  });

  it("device-only material with a server account key is the recovery flow", { timeout: 30_000 }, async () => {
    const h = await harness();
    try {
      await h.setup.ensureDeviceForAccount();
      h.server.putAccountPublic(h.accountId, new Uint8Array(32).fill(7));
      await expect(h.setup.setup()).rejects.toMatchObject({ code: "needs_recovery" });
    } finally {
      await h.close();
    }
  });
});
