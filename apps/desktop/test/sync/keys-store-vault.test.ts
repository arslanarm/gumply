import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SyncKeysStore, type SyncKeyMaterial } from "../../src/sync/keys-store.js";
import type { SafeStorageLike } from "../../src/sync-token-store.js";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

const safe: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(text, "utf8"),
  decryptString: (buffer) => buffer.toString("utf8"),
  getSelectedStorageBackend: () => "gnome_libsecret",
};

const material = (): SyncKeyMaterial => ({
  version: 1,
  accountId: "a",
  deviceId: "d",
  deviceName: "D",
  devicePublicKey: "p",
  devicePrivatePkcs8: "s",
  deviceAuthPublicKey: "ap",
  deviceAuthPrivatePkcs8: "as",
  setupConfirmed: true,
});

async function store(): Promise<SyncKeysStore> {
  const dir = await mkdtemp(join(tmpdir(), "gumply-keys-"));
  dirs.push(dir);
  const keys = new SyncKeysStore(join(dir, "keys"), safe);
  await keys.save(material());
  return keys;
}

describe("vault keys are written under one lock", () => {
  it("two concurrent different keys: one wins, one conflict, one stored", async () => {
    const keys = await store();
    const results = await Promise.allSettled([
      keys.setVaultKey("v", 1, new Uint8Array(32).fill(1)),
      keys.setVaultKey("v", 1, new Uint8Array(32).fill(2)),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((await keys.vaultKeysFor("v")).size).toBe(1);
  });

  it("a vault-key write and a session save both survive", async () => {
    const keys = await store();
    await Promise.all([
      keys.setVaultKey("v", 1, new Uint8Array(32).fill(3)),
      keys.update((current) => ({ ...current, session: { token: "t", expiresAt: 1 } })),
    ]);
    expect((await keys.vaultKeysFor("v")).size).toBe(1);
    expect((await keys.load())?.session?.token).toBe("t");
  });

  it("the same key twice is a no-op; a short key is refused", async () => {
    const keys = await store();
    await keys.setVaultKey("v", 1, new Uint8Array(32).fill(4));
    await keys.setVaultKey("v", 1, new Uint8Array(32).fill(4));
    expect((await keys.vaultKeysFor("v")).size).toBe(1);
    await expect(keys.setVaultKey("v", 2, new Uint8Array(5))).rejects.toThrow("bad_vault_key");
  });
});
