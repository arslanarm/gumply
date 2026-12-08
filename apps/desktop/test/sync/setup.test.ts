/**
 * C3: the first-device setup sequence against a real in-process sync API
 * (PGlite) and the OIDC issuer double, with the safeStorage envelope faked.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import {
  deriveRecoveryAesKey,
  fromBase64,
  recoveryWordsToEntropy,
  unwrapAccountPrivateKey,
  type AccountBinding,
} from "@gumply/sync-crypto";
import { createTokenVerifier } from "../../../sync-api/src/auth.js";
import { createCommitsRepository } from "../../../sync-api/src/commits.js";
import { createDevicesRepository } from "../../../sync-api/src/devices.js";
import { createKeysRepository } from "../../../sync-api/src/keys.js";
import { createLogger } from "../../../sync-api/src/logger.js";
import { migrate } from "../../../sync-api/src/migrate.js";
import { startSyncApi } from "../../../sync-api/src/start.js";
import { createVaultsRepository } from "../../../sync-api/src/vaults.js";
import { createBlobsRepository } from "../../../sync-api/src/vault-blobs.js";
import { createBlobStore } from "../../../sync-api/src/blob-config.js";
import { startTestIssuer } from "../../../sync-api/test/support/oidc-issuer.js";
import { asSqlDatabase } from "../../../sync-api/test/support/pglite.js";
import type { SafeStorageLike } from "../../src/sync-token-store.js";
import { SyncKeysStore } from "../../src/sync/keys-store.js";
import { SyncSetup, type SyncAuthLike } from "../../src/sync/setup.js";
import { SyncApiClient } from "../../src/sync/client.js";
import { createEngineHost } from "../../src/sync/engine-host.js";
import { loadBindings, saveBindings } from "../../src/sync/engine/onboarding.js";
import { turnedOffVault } from "../../src/sync/turned-off.js";
import { conflictCopyName } from "../../src/sync/engine/conflict-copy.js";
import { VaultStore } from "../../../server/src/vault-store.js";

const logger = createLogger({ level: "error", sink: () => undefined });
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
  const db = new PGlite();
  await migrate(db);
  const issuer = await startTestIssuer();
  const { rows: accounts } = await db.query<{ id: string }>(
    "insert into accounts (oidc_issuer, oidc_subject) values ($1, $2) returning id",
    [issuer.issuer, "account-ada"],
  );
  const accountId = accounts[0]!.id;
  const token = await issuer.issueIdToken("account-ada");
  const verify = createTokenVerifier({ issuer: issuer.issuer, audience: issuer.audience, jwksUri: issuer.jwksUri });
  const devices = createDevicesRepository({ db });
  const keys = createKeysRepository({ db });
  const vaults = createVaultsRepository(db);
  const commits = createCommitsRepository(asSqlDatabase(db));
  const blobs = createBlobsRepository({ db: asSqlDatabase(db), store: createBlobStore({ kind: "fs", dir: join(dir, "blobs") }) });
  const running = await startSyncApi({
    config: { env: "test", host: "127.0.0.1", port: 0, databaseUrl: null, logLevel: "error", oidc: null, blobs: { kind: "fs", dir: join(dir, "blobs") } },
    deps: {
      logger,
      auth: {
        logger,
        verify,
        resolveAccount: async () => ({ id: accountId }),
      },
      isAllowlisted: async () => true,
      devices,
      keys,
      vaults,
      commits,
      blobs,
    },
  });
  const baseUrl = `http://${running.host}:${running.port}`;
  const store = new SyncKeysStore(join(dir, "sync-keys.json"), fakeSafeStorage(), () => undefined, {
    allowPlainText: true,
    platform: "linux",
  });
  const auth: SyncAuthLike = {
    signIn: async () => ({ signedIn: true, accountId }),
    signOut: async () => undefined,
    status: async () => ({ signedIn: true, accountId }),
    getAccessToken: async () => token,
  };
  const setup = new SyncSetup({ auth, keys: store, deviceName: "Test laptop", baseUrl: () => baseUrl });
  return {
    dir,
    db,
    issuer,
    running,
    token,
    baseUrl,
    accountId,
    store,
    setup,
    async close() {
      await running.close();
      await issuer.close();
      await db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe("first-device setup", () => {
  it("keeps a vault key written between confirmRecovery's read and update", { timeout: 30_000 }, async () => {
    const h = await harness();
    try {
      let raced = false;
      const setup = new SyncSetup({
        auth: { signIn: async () => ({ signedIn: true, accountId: h.accountId }), signOut: async () => undefined, status: async () => ({ signedIn: true, accountId: h.accountId }), getAccessToken: async () => h.token },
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
      const firstNames = await readdir(vaultDir);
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

      const before = await h.db.query<{ count: number }>("select count(*)::int as count from vaults");
      await engine.turnOff(result.binding);
      await expect(engine.turnOnFolder(vaultDir)).rejects.toMatchObject({ code: "needs_linking" });
      const after = await h.db.query<{ count: number }>("select count(*)::int as count from vaults");
      expect(after.rows[0]!.count).toBe(before.rows[0]!.count);

      const relink = await engine.previewLinkFolder({ root: vaultDir, vaultId: result.binding.vaultId, bindingId: "b4" });
      await relink.execute();
      expect(await turnedOffVault(join(h.dir, "sync"), vaultDir)).toBeUndefined();
      await expect(engine.turnOnFolder(vaultDir)).rejects.not.toMatchObject({ code: "needs_linking" });

      const otherVault = join(h.dir, "other-vault");
      const other = await engine.turnOnFolder(otherVault);
      const grown = await h.db.query<{ count: number }>("select count(*)::int as count from vaults");
      expect(grown.rows[0]!.count).toBe(before.rows[0]!.count + 1);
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
      const vault = await h.db.query<{ id: string }>("insert into vaults default values returning id");
      const vaultId = vault.rows[0]!.id;
      await h.db.query("insert into vault_members (vault_id, account_id, role) values ($1, $2, 'owner')", [vaultId, h.accountId]);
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
      const device = await h.db.query<{ established_at: string | null }>(
        "select established_at from devices where account_id = $1",
        [h.accountId],
      );
      expect(device.rows).toHaveLength(1);
      expect(device.rows[0]!.established_at).not.toBeNull();
      const kinds = await h.db.query<{ kind: string }>(
        "select kind from account_keys where account_id = $1 order by kind",
        [h.accountId],
      );
      expect(kinds.rows.map((row) => row.kind)).toEqual(["account_public", "device"]);

      // A wrong confirmation is refused and stores nothing.
      await expect(h.setup.confirmRecovery(["wrong", "words"])).rejects.toMatchObject({ code: "recovery_mismatch" });
      const typed = indices.map((index) => result.recovery!.words[index - 1]!);
      await expect(h.setup.confirmRecovery(typed)).resolves.toMatchObject({ phase: "ready" });
      const afterConfirm = await h.db.query<{ kind: string }>(
        "select kind from account_keys where account_id = $1 order by kind",
        [h.accountId],
      );
      expect(afterConfirm.rows.map((row) => row.kind)).toEqual(["account_public", "device", "recovery"]);

      // The recovery wrapping unwraps to this device's account private key.
      const material = await h.store.load();
      expect(material).not.toBeNull();
      const account: AccountBinding = {
        accountId: h.accountId,
        accountPublicKey: fromBase64(material!.accountPublicKey!),
      };
      const recoveryBlob = await h.db.query<{ wrapped_key: Buffer }>(
        "select wrapped_key from account_keys where account_id = $1 and kind = 'recovery'",
        [h.accountId],
      );
      const entropy = await recoveryWordsToEntropy(result.recovery!.words);
      const aesKey = await deriveRecoveryAesKey(entropy, account);
      const recovered = await unwrapAccountPrivateKey(
        aesKey,
        new Uint8Array(recoveryBlob.rows[0]!.wrapped_key),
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
    };
    const setup = new SyncSetup({
      auth,
      keys: store as never,
      deviceName: "Test laptop",
      baseUrl: () => "http://127.0.0.1:1",
    });
    await expect(setup.state()).resolves.toMatchObject({ phase: "needs-setup" });
    expect(await setup.state()).not.toHaveProperty("accountId");
  });

  it("refuses first-device setup when the account key already exists on the server", { timeout: 30_000 }, async () => {
    const h = await harness();
    try {
      // Seed a server-side account public key, then start with an empty device store.
      const accountPublic = new Uint8Array(32).fill(9);
      const { rows: vaultRows } = await h.db.query<{ id: string }>("select id from accounts where id = $1", [h.accountId]);
      expect(vaultRows).toHaveLength(1);
      await h.db.query(
        "insert into account_keys (account_id, kind, public_key) values ($1, 'account_public', $2)",
        [h.accountId, Buffer.from(accountPublic)],
      );
      await expect(h.setup.setup()).rejects.toMatchObject({ code: "needs_recovery" });
    } finally {
      await h.close();
    }
  });
});
