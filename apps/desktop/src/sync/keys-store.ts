/**
 * This device's sync key material, encrypted by Electron `safeStorage`
 * (OS keychain). Nothing here is ever written in clear; the account private
 * key and both device private keys live only inside the sealed envelope.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SafeStorageLike } from "../sync-token-store.js";

export interface DeviceSession {
  token: string;
  /** Unix ms. */
  expiresAt: number;
}

export interface SyncKeyMaterial {
  version: 1;
  accountId: string;
  deviceId: string;
  deviceName: string;
  /** Base64 raw 32-byte X25519 public key (also the trusted sender for unwraps); absent before linking. */
  accountPublicKey?: string;
  /** Base64 PKCS#8; sensitive; absent before linking. */
  accountPrivatePkcs8?: string;
  /** Base64 raw 32-byte X25519 device public key. */
  devicePublicKey: string;
  /** Base64 PKCS#8; sensitive. */
  devicePrivatePkcs8: string;
  /** Base64 32 random bytes used only for this device's local wrapping key derivation. */
  deviceWrapSecret?: string;
  /** Base64 raw 32-byte Ed25519 device auth public key. */
  deviceAuthPublicKey: string;
  /** Base64 PKCS#8; sensitive. */
  deviceAuthPrivatePkcs8: string;
  /** Per vault, per epoch: base64 raw 32-byte vault keys. Sealed like the rest. */
  vaultKeys?: Record<string, Record<string, string>>;
  setupConfirmed: boolean;
  session?: DeviceSession;
}

const ENVELOPE_VERSION = 1;

function isMaterial(value: unknown): value is SyncKeyMaterial {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  const strings = [
    "accountId",
    "deviceId",
    "deviceName",
    "devicePublicKey",
    "devicePrivatePkcs8",
    "deviceAuthPublicKey",
    "deviceAuthPrivatePkcs8",
  ];
  if (m.version !== 1 || typeof m.setupConfirmed !== "boolean") return false;
  if (!strings.every((key) => typeof m[key] === "string" && (m[key] as string).length > 0)) return false;
  for (const key of ["accountPublicKey", "accountPrivatePkcs8", "deviceWrapSecret"] as const) {
    if (m[key] !== undefined && (typeof m[key] !== "string" || (m[key] as string).length === 0)) return false;
  }
  if (m.vaultKeys !== undefined) {
    if (!m.vaultKeys || typeof m.vaultKeys !== "object" || Array.isArray(m.vaultKeys)) return false;
    for (const epochs of Object.values(m.vaultKeys as Record<string, unknown>)) {
      if (!epochs || typeof epochs !== "object" || Array.isArray(epochs)) return false;
      for (const value of Object.values(epochs as Record<string, unknown>)) {
        if (typeof value !== "string" || value.length === 0) return false;
      }
    }
  }
  const session = m.session;
  if (session !== undefined) {
    if (!session || typeof session !== "object") return false;
    const s = session as Record<string, unknown>;
    if (typeof s.token !== "string" || typeof s.expiresAt !== "number" || !Number.isFinite(s.expiresAt)) return false;
  }
  return true;
}

export class SyncKeysStore {
  constructor(
    private readonly filePath: string,
    private readonly safeStorage: SafeStorageLike,
    private readonly log: (code: string) => void = () => undefined,
    private readonly options: { allowPlainText?: boolean; platform?: NodeJS.Platform } = {},
  ) {}

  async load(): Promise<SyncKeyMaterial | null> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      this.log("keys_read_failed");
      return null;
    }
    try {
      const envelope = JSON.parse(raw) as { version?: unknown; data?: unknown };
      if (envelope.version !== ENVELOPE_VERSION || typeof envelope.data !== "string") return null;
      const plaintext = this.safeStorage.decryptString(Buffer.from(envelope.data, "base64"));
      const material = JSON.parse(plaintext) as unknown;
      if (!isMaterial(material)) {
        this.log("keys_unreadable");
        return null;
      }
      return material;
    } catch {
      this.log("keys_undecryptable");
      return null;
    }
  }

  private chain: Promise<unknown> = Promise.resolve();

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.chain.then(run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** One writer at a time: load, change, save. All writes must use this. */
  async update(change: (material: SyncKeyMaterial) => SyncKeyMaterial | null | Promise<SyncKeyMaterial | null>): Promise<SyncKeyMaterial> {
    return this.exclusive(async () => {
      const material = await this.load();
      if (!material) throw new Error("keys_missing");
      const next = await change(material);
      if (next) await this.saveNow(next);
      return next ?? material;
    });
  }

  async save(material: SyncKeyMaterial): Promise<void> {
    await this.exclusive(() => this.saveNow(material));
  }

  private async saveNow(material: SyncKeyMaterial): Promise<void> {
    const available = this.safeStorage.isEncryptionAvailable();
    const linux = (this.options.platform ?? process.platform) === "linux";
    const backend = linux ? (this.safeStorage.getSelectedStorageBackend?.() ?? "unknown") : "os";
    // L2: log which check failed, so a locked/absent wallet is distinguishable.
    const refuse = !available || (linux && !this.options.allowPlainText && (backend === "basic_text" || backend === "unknown"));
    if (refuse) {
      this.log(`storage_unavailable: isEncryptionAvailable=${available} backend=${backend}`);
      throw new Error(available ? "storage_unavailable: no OS keyring (safeStorage fell back to basic_text)" : "storage_unavailable: encryption is unavailable");
    }
    const data = this.safeStorage.encryptString(JSON.stringify(material)).toString("base64");
    await mkdir(dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ version: ENVELOPE_VERSION, data }), { mode: 0o600 });
      await rename(temp, this.filePath);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  /** The stored vault key for one epoch, or null. */
  async getVaultKey(vaultId: string, epoch: number): Promise<Uint8Array | null> {
    const material = await this.load();
    const encoded = material?.vaultKeys?.[vaultId]?.[String(epoch)];
    return encoded ? new Uint8Array(Buffer.from(encoded, "base64")) : null;
  }

  /** Every stored epoch key for a vault. */
  async vaultKeysFor(vaultId: string): Promise<Map<number, Uint8Array>> {
    const material = await this.load();
    const out = new Map<number, Uint8Array>();
    for (const [epoch, encoded] of Object.entries(material?.vaultKeys?.[vaultId] ?? {})) {
      const value = Number(epoch);
      if (Number.isSafeInteger(value) && value >= 1) out.set(value, new Uint8Array(Buffer.from(encoded, "base64")));
    }
    return out;
  }

  /** Save a key; an existing different key for the same vault/epoch is refused. */
  async setVaultKey(vaultId: string, epoch: number, key: Uint8Array): Promise<void> {
    if (key.length !== 32) throw new Error("bad_vault_key");
    await this.update((material) => {
      const existing = material.vaultKeys?.[vaultId]?.[String(epoch)];
      if (existing !== undefined) {
        if (existing !== Buffer.from(key).toString("base64")) throw new Error("vault_key_conflict");
        return null;
      }
      const vaultKeys = { ...(material.vaultKeys ?? {}) };
      const epochs = { ...(vaultKeys[vaultId] ?? {}) };
      epochs[String(epoch)] = Buffer.from(key).toString("base64");
      vaultKeys[vaultId] = epochs;
      return { ...material, vaultKeys };
    });
  }

  /** H2: remove every epoch key for a vault (after a confirmed removal/leave). */
  async deleteVaultKeys(vaultId: string): Promise<void> {
    try {
      await this.update((material) => {
        if (!material.vaultKeys?.[vaultId]) return null;
        const vaultKeys = { ...material.vaultKeys };
        delete vaultKeys[vaultId];
        return { ...material, vaultKeys };
      });
    } catch (error) {
      if ((error as Error).message === "keys_missing") return;
      throw error;
    }
  }

  async clear(): Promise<void> {
    try {
      await unlink(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
