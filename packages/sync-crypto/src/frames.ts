/**
 * Encrypted sync frames (`plan/sync` §4).
 *
 * A frame is what the relay stores and forwards; it never holds a key. Layout:
 *
 *   [magic:u8 = 1][key epoch:u32 big-endian][nonce:12][AES-256-GCM ciphertext+tag:16]
 *
 * AES-256-GCM encrypts the opaque payload. The AAD binds the key epoch, the
 * vault id, the object id and the object version, so the server cannot move a
 * frame between files, vaults, versions or key epochs. A fresh random 12-byte
 * nonce is used per frame (AES-GCM needs uniqueness, not secrecy, of the nonce).
 *
 * With random 96-bit nonces, NIST SP 800-38D caps one AES key at 2^32 frames.
 * That is far beyond two accounts, but phase 2 must count frames per key
 * server-side, alert at 2^31 and rotate the vault key epoch before the cap.
 */

import {
  assertBytes,
  bs,
  concatBytes,
  lengthPrefixed,
  readU32be,
  textEncoder,
  u32be,
} from "./bytes.js";
import { randomBytes, subtle } from "./env.js";

/**
 * A vault key as raw bytes or as a non-extractable HKDF base `CryptoKey`
 * (browser devices). Both derive the same frame and blob-id keys.
 */
export type VaultKey = Uint8Array | CryptoKey;

export function isCryptoKey(value: VaultKey): value is CryptoKey {
  return typeof CryptoKey !== "undefined" && value instanceof CryptoKey;
}

/** Frame key from either representation of the vault key. */
export async function frameKeyFor(vaultKey: VaultKey, vaultId: string): Promise<CryptoKey> {
  return isCryptoKey(vaultKey) ? deriveFrameKeyFromBase(vaultKey, vaultId) : deriveFrameKey(vaultKey, vaultId);
}

/** Frame magic; a format change bumps this so old frames are refused loudly. */
export const FRAME_MAGIC = 1;
export const KEY_EPOCH_BYTES = 4;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;
export const FRAME_HEADER_BYTES = 1 + KEY_EPOCH_BYTES + NONCE_BYTES;
export const MAX_KEY_EPOCH = 0xffffffff;

const AAD_PREFIX = "gumply-sync/frame-aad/v1";

/** What a frame belongs to. All three are bound into the AAD. */
export interface FrameContext {
  /** The vault the object lives in. */
  vaultId: string;
  /** The object (file id, manifest id, session id, …). */
  objectId: string;
  /** The object version this ciphertext is for (manifest version, content hash, …). */
  version: string;
}

function assertEpoch(epoch: number): void {
  if (!Number.isInteger(epoch) || epoch < 1 || epoch > MAX_KEY_EPOCH) {
    throw new Error(`invalid key epoch: ${String(epoch)}`);
  }
}

function assertContext(context: FrameContext): void {
  for (const key of ["vaultId", "objectId", "version"] as const) {
    const value = context[key];
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`frame context ${key} must be a non-empty string`);
    }
  }
}

/** Canonical, unambiguous AAD for one frame. Length prefixes stop field splicing. */
export function frameAad(epoch: number, context: FrameContext): Uint8Array {
  assertEpoch(epoch);
  assertContext(context);
  return concatBytes([
    textEncoder.encode(`${AAD_PREFIX}\n`),
    lengthPrefixed(context.vaultId),
    lengthPrefixed(context.objectId),
    lengthPrefixed(context.version),
    u32be(epoch),
  ]);
}

function assertFrameShape(frame: Uint8Array): void {
  if (!(frame instanceof Uint8Array)) throw new Error("frame must be a Uint8Array");
  if (frame.length < FRAME_HEADER_BYTES + TAG_BYTES) throw new Error("frame is too short");
  if (frame[0] !== FRAME_MAGIC) throw new Error("bad frame magic");
}

/** Read the key epoch without a key. The relay may route on it; it may not change it. */
export function frameEpoch(frame: Uint8Array): number {
  assertFrameShape(frame);
  return readU32be(frame, 1);
}

/**
 * Encrypt one opaque payload into a frame. `epoch` is the vault-key epoch that
 * `key` belongs to; it is repeated in the AAD so a relay cannot relabel it.
 */
export async function encryptFrame(
  key: CryptoKey,
  epoch: number,
  context: FrameContext,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  return encryptFrameWithNonceForTest(key, epoch, context, plaintext, randomBytes(NONCE_BYTES));
}

/**
 * Fixed-nonce hook for the test vector only. Deliberately not exported from
 * `index.ts`: a production caller that reuses a GCM nonce breaks the key.
 */
export async function encryptFrameWithNonceForTest(
  key: CryptoKey,
  epoch: number,
  context: FrameContext,
  plaintext: Uint8Array,
  nonce: Uint8Array,
): Promise<Uint8Array> {
  assertEpoch(epoch);
  assertContext(context);
  if (!(plaintext instanceof Uint8Array)) throw new Error("plaintext must be a Uint8Array");
  assertBytes(nonce, NONCE_BYTES, "nonce");

  const cipher = new Uint8Array(
    await subtle().encrypt(
      { name: "AES-GCM", iv: bs(nonce), additionalData: bs(frameAad(epoch, context)), tagLength: 128 },
      key,
      bs(plaintext),
    ),
  );

  const frame = new Uint8Array(FRAME_HEADER_BYTES + cipher.length);
  frame[0] = FRAME_MAGIC;
  frame.set(u32be(epoch), 1);
  frame.set(nonce, 1 + KEY_EPOCH_BYTES);
  frame.set(cipher, FRAME_HEADER_BYTES);
  return frame;
}

/**
 * Decrypt one frame. Refuses a frame whose magic or header epoch differs from
 * the caller's expectation, and any tampering with the header, nonce,
 * ciphertext or AAD (the GCM tag check).
 */
export async function decryptFrame(
  key: CryptoKey,
  epoch: number,
  context: FrameContext,
  frame: Uint8Array,
): Promise<Uint8Array> {
  assertEpoch(epoch);
  assertContext(context);
  assertFrameShape(frame);

  const headerEpoch = readU32be(frame, 1);
  if (headerEpoch !== epoch) {
    throw new Error(`key epoch mismatch: frame ${headerEpoch}, expected ${epoch}`);
  }

  const nonce = frame.slice(1 + KEY_EPOCH_BYTES, FRAME_HEADER_BYTES);
  const cipher = frame.slice(FRAME_HEADER_BYTES);
  return new Uint8Array(
    await subtle().decrypt(
      { name: "AES-GCM", iv: bs(nonce), additionalData: bs(frameAad(epoch, context)), tagLength: 128 },
      key,
      bs(cipher),
    ),
  );
}

/** Frame-key derivation (`spec/sync-manifest` §2, B): HKDF(vault key, salt = vault id, info v1). */
export const FRAME_KEY_CONTEXT = "gumply-sync/frame-key/v1";

/** Derive the AES-GCM frame key from a raw vault key; never use the vault key raw. */
export async function deriveFrameKey(vaultKey: Uint8Array, vaultId: string): Promise<CryptoKey> {
  assertBytes(vaultKey, 32, "vault key");
  if (typeof vaultId !== "string" || vaultId.length === 0) throw new Error("vaultId must be a non-empty string");
  const ikm = await subtle().importKey("raw", bs(vaultKey), "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: bs(textEncoder.encode(vaultId)),
      info: bs(textEncoder.encode(FRAME_KEY_CONTEXT)),
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Import a raw 32-byte vault key as a non-extractable HKDF base key. */
export async function importVaultKeyBase(raw: Uint8Array, extractable = false): Promise<CryptoKey> {
  assertBytes(raw, 32, "vault key");
  return subtle().importKey("raw", bs(raw), "HKDF", extractable, ["deriveKey", "deriveBits"]);
}

/** Derive the frame key from a vault key held as a `CryptoKey` (no raw bytes needed). */
export async function deriveFrameKeyFromBase(vaultKey: CryptoKey, vaultId: string): Promise<CryptoKey> {
  if (typeof vaultId !== "string" || vaultId.length === 0) throw new Error("vaultId must be a non-empty string");
  return subtle().deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: bs(textEncoder.encode(vaultId)),
      info: bs(textEncoder.encode(FRAME_KEY_CONTEXT)),
    },
    vaultKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Import a raw 32-byte AES-256-GCM key. Non-extractable unless the caller needs the bytes back. */
export async function importVaultKey(raw: Uint8Array, extractable = false): Promise<CryptoKey> {
  assertBytes(raw, 32, "vault key");
  return subtle().importKey("raw", bs(raw), { name: "AES-GCM", length: 256 }, extractable, ["encrypt", "decrypt"]);
}

/** Generate a fresh random 256-bit vault key as raw bytes. */
export function generateVaultKeyBytes(): Uint8Array {
  return randomBytes(32);
}

/** Export a vault key back to raw bytes (needed to wrap it to a member). */
export async function exportVaultKey(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await subtle().exportKey("raw", key));
}
