/**
 * B8: this browser's sync key material.
 *
 * Device keys (X25519 wrapping, Ed25519 session signing) and the account
 * private key are non-extractable `CryptoKey`s stored in IndexedDB (structured
 * clone). Vault keys are non-extractable HKDF base keys. Nothing is written to
 * localStorage. "Shared computer" mode keeps the same material in memory only.
 */
import {
  generateNonextractableKeyPair,
  generateNonextractableSigningKeyPair,
  type KeyPairWithRawPublic,
} from "@gumply/sync-crypto";

export interface BrowserSessionToken {
  token: string;
  expiresAt: number;
}

export interface BrowserKeyMaterial {
  version: 1;
  accountId: string;
  deviceId: string;
  deviceName: string;
  /** Raw 32-byte account public key; the private half stays a CryptoKey. */
  accountPublicKey: Uint8Array;
  accountPrivateKey?: CryptoKey;
  devicePublicKey: Uint8Array;
  devicePrivateKey: CryptoKey;
  deviceAuthPublicKey: Uint8Array;
  deviceAuthPrivateKey: CryptoKey;
  /** Non-extractable HKDF base key for this device's wrapping. */
  deviceWrapSecretKey: CryptoKey;
  /**
   * Per-vault, per-epoch keys, imported as non-extractable HKDF base keys.
   * Keyed by vaultId first: epochs collide between vaults.
   */
  vaultKeys: Map<string, Map<number, CryptoKey>>;
  setupConfirmed: boolean;
  session?: BrowserSessionToken;
}

export interface BrowserKeyStore {
  readonly shared: boolean;
  load(): Promise<BrowserKeyMaterial | null>;
  save(material: BrowserKeyMaterial): Promise<void>;
  update(change: (latest: BrowserKeyMaterial) => BrowserKeyMaterial): Promise<BrowserKeyMaterial>;
  clear(): Promise<void>;
}

const DB_NAME = "gumply-keys";
const DB_VERSION = 1;
const STORE = "keys";
const RECORD = "material";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("keys_db_open_failed"));
  });
}

function runRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("keys_db_failed"));
  });
}

export function createIndexedDbKeyStore(): BrowserKeyStore {
  return {
    shared: false,
    async load() {
      const db = await openDb();
      try {
        const tx = db.transaction(STORE, "readonly");
        return ((await runRequest(tx.objectStore(STORE).get(RECORD))) as BrowserKeyMaterial | undefined) ?? null;
      } finally {
        db.close();
      }
    },
    async save(material) {
      const db = await openDb();
      try {
        const tx = db.transaction(STORE, "readwrite");
        await runRequest(tx.objectStore(STORE).put(material, RECORD));
      } finally {
        db.close();
      }
    },
    async update(change) {
      const latest = (await this.load()) ?? (() => {
        throw new Error("no key material");
      })();
      const next = change(latest);
      await this.save(next);
      return next;
    },
    async clear() {
      const db = await openDb();
      try {
        const tx = db.transaction(STORE, "readwrite");
        await runRequest(tx.objectStore(STORE).delete(RECORD));
      } finally {
        db.close();
      }
    },
  };
}

export function createMemoryKeyStore(): BrowserKeyStore {
  let value: BrowserKeyMaterial | null = null;
  return {
    shared: true,
    async load() {
      return value;
    },
    async save(material) {
      value = material;
    },
    async update(change) {
      if (!value) throw new Error("no key material");
      value = change(value);
      return value;
    },
    async clear() {
      value = null;
    },
  };
}

const DEVICE_WRAP_SALT = new TextEncoder().encode("gumply-sync/device-wrap/v1/salt");

/** New device-only material: keys are non-extractable from the moment they exist. */
export async function createDeviceMaterial(
  accountId: string,
  deviceName: string,
  deviceId: string,
): Promise<BrowserKeyMaterial> {
  const device: KeyPairWithRawPublic = await generateNonextractableKeyPair();
  const auth: KeyPairWithRawPublic = await generateNonextractableSigningKeyPair();
  const wrapSecret = crypto.getRandomValues(new Uint8Array(32));
  const deviceWrapSecretKey = await crypto.subtle.importKey("raw", wrapSecret, "HKDF", false, ["deriveKey"]);
  return {
    version: 1,
    accountId,
    deviceId,
    deviceName,
    accountPublicKey: new Uint8Array(),
    devicePublicKey: device.publicKey,
    devicePrivateKey: device.privateKey,
    deviceAuthPublicKey: auth.publicKey,
    deviceAuthPrivateKey: auth.privateKey,
    deviceWrapSecretKey,
    vaultKeys: new Map(),
    setupConfirmed: false,
  };
}

/** The AES-GCM key that wraps this device's copy of the account private key. */
/**
 * The epoch keys for one vault. Migrates the B8 epoch-only map: an epoch key
 * has no vault identity, so drop it and let the server wrapping be unwrapped
 * again (safe: the wrapping is the authoritative copy).
 */
export function vaultKeysFor(material: BrowserKeyMaterial, vaultId: string): Map<number, CryptoKey> {
  const raw = material.vaultKeys as unknown;
  if (raw instanceof Map && typeof raw.keys().next().value === "number") {
    material.vaultKeys = new Map();
  }
  let keys = material.vaultKeys.get(vaultId);
  if (!keys) {
    keys = new Map();
    material.vaultKeys.set(vaultId, keys);
  }
  return keys;
}

export async function deriveDeviceWrapKey(material: BrowserKeyMaterial): Promise<CryptoKey> {
  const info = new TextEncoder().encode(`gumply-sync/device-wrap/v1\n${material.accountId}\n${material.deviceId}`);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: DEVICE_WRAP_SALT, info },
    material.deviceWrapSecretKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}
