/**
 * The two main-process interfaces the link handlers use. C3 implements them in
 * the real app (`keys-store.ts`, the sync server client); tests use in-memory fakes.
 * Nothing here crosses the bridge: only the public state does.
 */
import type { LinkView } from "./device-link.js";

export interface SyncKeys {
  accountId: string | null;
  deviceId: string | null;
  /** Raw 32-byte X25519 account public key, once known. */
  accountPublicKey: Uint8Array | null;
  /** PKCS#8 account private key; only E needs it to seal the payload. */
  accountPrivateKeyPkcs8: Uint8Array | null;
  established: boolean;
}

export interface SyncKeyStore {
  get(): Promise<SyncKeys>;
  /** Wrap and upload the newly received account key for this device (after proving). */
  storeLinkedKeys(accountPrivateKeyPkcs8: Uint8Array): Promise<void>;
  /** Register this device (X25519 + Ed25519 keys) when it has none yet. */
  ensureDevice?(): Promise<void>;
}

export interface LinkIncoming {
  rid: string;
  deviceName: string;
  requestedAt: string;
}

export interface SyncApi {
  /** Account public key from S6 (set once, public). */
  getAccountPublicKey(): Promise<Uint8Array | null>;
  /** Display name of a device of this account, for the approval prompt. */
  deviceName?(deviceId: string): Promise<string | null>;
  startLink(pkN: Uint8Array): Promise<{ rid: string }>;
  getLink(rid: string): Promise<LinkView>;
  commitLink(rid: string, pkE: Uint8Array, commitment: Uint8Array): Promise<void>;
  nonceLink(rid: string, nN: Uint8Array): Promise<void>;
  revealLink(rid: string, nE: Uint8Array): Promise<void>;
  payloadLink(rid: string, ct: Uint8Array): Promise<void>;
  doneLink(rid: string): Promise<void>;
  cancelLink(rid: string, reason: "mismatch" | "cancelled"): Promise<void>;
  establishChallenge(deviceId: string): Promise<{ challengeId: string; serverEphemeralPub: string; nonce: string }>;
  establishProof(deviceId: string, challengeId: string, response: Uint8Array): Promise<void>;
}

export interface SyncLinkPorts {
  keys: SyncKeyStore;
  api: SyncApi;
}
