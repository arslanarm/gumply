/**
 * The sync session on disk, encrypted by Electron `safeStorage` (OS keychain).
 * The file is a small JSON envelope around the encrypted bytes, written
 * atomically with mode 0600. No token or account text is written in clear.
 */

import { readFile, unlink } from "node:fs/promises";
import { atomicWrite } from "@gumply/sync-engine/fs-retry";
import type { StoredSession, TokenStore } from "./sync-auth.js";

/** The slice of Electron's `safeStorage` this store uses (injected for tests). */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(text: string): Buffer;
  decryptString(buffer: Buffer): string;
  /** Linux only: `basic_text` is a fixed key, i.e. effectively plain text. */
  getSelectedStorageBackend?(): string;
}

const ENVELOPE_VERSION = 1;

function isStoredSession(value: unknown): value is StoredSession {
  if (!value || typeof value !== "object") return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s.issuer === "string" &&
    typeof s.clientId === "string" &&
    typeof s.accountId === "string" &&
    typeof s.accessToken === "string" &&
    typeof s.expiresAt === "number" &&
    Number.isFinite(s.expiresAt) &&
    (s.refreshToken === undefined || typeof s.refreshToken === "string") &&
    (s.idToken === undefined || typeof s.idToken === "string")
  );
}

export class SafeStorageTokenStore implements TokenStore {
  constructor(
    private readonly filePath: string,
    private readonly safeStorage: SafeStorageLike,
    private readonly log: (code: string) => void = () => undefined,
    private readonly options: { allowPlainText?: boolean; platform?: NodeJS.Platform } = {},
  ) {}

  async load(): Promise<StoredSession | null> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      this.log("session_read_failed");
      return null;
    }
    try {
      const envelope = JSON.parse(raw) as { version?: unknown; data?: unknown };
      if (envelope.version !== ENVELOPE_VERSION || typeof envelope.data !== "string") {
        this.log("session_unreadable");
        return null;
      }
      const plaintext = this.safeStorage.decryptString(Buffer.from(envelope.data, "base64"));
      const session = JSON.parse(plaintext) as unknown;
      if (!isStoredSession(session)) {
        this.log("session_unreadable");
        return null;
      }
      return session;
    } catch {
      // A wrong OS keychain (a copied profile) or a damaged file: start clean.
      this.log("session_undecryptable");
      return null;
    }
  }

  async save(session: StoredSession): Promise<void> {
    const available = this.safeStorage.isEncryptionAvailable();
    const linux = (this.options.platform ?? process.platform) === "linux";
    const backend = linux ? (this.safeStorage.getSelectedStorageBackend?.() ?? "unknown") : "os";
    // L2: log which check failed, so a locked/absent wallet is distinguishable.
    const refuse = !available || (linux && !this.options.allowPlainText && (backend === "basic_text" || backend === "unknown"));
    if (refuse) {
      this.log(`storage_unavailable: isEncryptionAvailable=${available} backend=${backend}`);
      throw new Error(available ? "storage_unavailable: no OS keyring (safeStorage fell back to basic_text)" : "storage_unavailable: encryption is unavailable");
    }
    const plaintext = JSON.stringify(session);
    const data = this.safeStorage.encryptString(plaintext).toString("base64");
    await atomicWrite(this.filePath, JSON.stringify({ version: ENVELOPE_VERSION, data }));
  }

  async clear(): Promise<void> {
    try {
      await unlink(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
