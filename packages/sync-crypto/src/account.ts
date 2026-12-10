/**
 * Account keys and vault-key wrapping (`plan/sync` §4).
 *
 * Each account has an X25519 key pair. A vault key (32 random bytes) is wrapped
 * to a member by:
 *
 *   1. X25519 ECDH between the wrapper's private key and the member's public key;
 *   2. HKDF-SHA-256 over the shared secret, with the vault id, key epoch and
 *      both public keys as `info`;
 *   3. AES-256-GCM over the raw vault key.
 *
 * The wrapped blob carries the wrapper's public key so the member can repeat
 * the ECDH. It is bound to the vault, epoch and both parties, so a relay cannot
 * re-target it to another vault, epoch or member.
 */

import { assertBytes, bs, concatBytes, constantTimeEqual, fromBase64Url, lengthPrefixed, textEncoder, u32be } from "./bytes.js";
import { randomBytes, subtle } from "./env.js";

const WRAP_VERSION = 1;
const WRAP_SALT = textEncoder.encode("gumply-sync/vault-key-wrap/v1/salt");
const WRAP_LABEL = textEncoder.encode("gumply-sync/vault-key-wrap/v1/info");
const PUBLIC_KEY_BYTES = 32;
const VAULT_KEY_BYTES = 32;

export interface AccountKeyPair {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}

/** A member's public key, either raw 32 bytes or an imported `CryptoKey`. */
export type AccountPublicKey = Uint8Array | CryptoKey;

/** The account a wrapped private key belongs to, bound into its AAD and HKDF. */
export interface AccountBinding {
  /** The identity server's stable account id (`sub`). */
  accountId: string;
  /** The account's X25519 public key, raw 32 bytes. */
  accountPublicKey: Uint8Array;
}

export function assertAccountBinding(account: AccountBinding): void {
  if (typeof account.accountId !== "string" || account.accountId.length === 0) {
    throw new Error("accountId must be a non-empty string");
  }
  assertBytes(account.accountPublicKey, PUBLIC_KEY_BYTES, "account public key");
}

/**
 * Generate an X25519 key pair. `extractable` defaults to true because first
 * setup and linking must export the private bytes once; a long-lived browser
 * device imports the received key non-extractable and never exports it.
 */
export async function generateAccountKeyPair(extractable = true): Promise<AccountKeyPair> {
  const pair = (await subtle().generateKey({ name: "X25519" }, extractable, ["deriveBits"])) as CryptoKeyPair;
  return { publicKey: pair.publicKey, privateKey: pair.privateKey };
}

export async function exportAccountPublicKey(pair: AccountKeyPair): Promise<Uint8Array> {
  const raw = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
  assertBytes(raw, PUBLIC_KEY_BYTES, "account public key");
  return raw;
}

export async function importAccountPublicKey(raw: Uint8Array): Promise<CryptoKey> {
  assertBytes(raw, PUBLIC_KEY_BYTES, "account public key");
  return subtle().importKey("raw", bs(raw), { name: "X25519" }, true, []);
}

/** PKCS#8 bytes of the account private key, for the device and recovery wrappings. */
export async function exportAccountPrivateKey(pair: AccountKeyPair): Promise<Uint8Array> {
  return new Uint8Array(await subtle().exportKey("pkcs8", pair.privateKey));
}

/** Import PKCS#8 bytes. Non-extractable unless the caller needs the bytes back (setup, linking). */
/** The account public key (raw 32 B) derived from PKCS#8 private bytes. */
export async function accountPublicKeyFromPrivateKey(pkcs8: Uint8Array): Promise<Uint8Array> {
  const key = await subtle().importKey("pkcs8", bs(pkcs8), { name: "X25519" }, true, ["deriveBits"]);
  const jwk = await subtle().exportKey("jwk", key);
  if (typeof jwk.x !== "string") throw new Error("private key has no public component");
  const raw = fromBase64Url(jwk.x);
  assertBytes(raw, 32, "account public key");
  return raw;
}

export async function importAccountPrivateKey(pkcs8: Uint8Array, extractable = false): Promise<CryptoKey> {
  if (!(pkcs8 instanceof Uint8Array) || pkcs8.length === 0) {
    throw new Error("account private key must be non-empty PKCS#8 bytes");
  }
  return subtle().importKey("pkcs8", bs(pkcs8), { name: "X25519" }, extractable, ["deriveBits"]);
}

async function publicKeyBytes(value: AccountPublicKey): Promise<Uint8Array> {
  if (value instanceof Uint8Array) {
    assertBytes(value, PUBLIC_KEY_BYTES, "account public key");
    return value;
  }
  const raw = new Uint8Array(await subtle().exportKey("raw", value));
  assertBytes(raw, PUBLIC_KEY_BYTES, "account public key");
  return raw;
}

async function asPublicKey(value: AccountPublicKey): Promise<{ key: CryptoKey; raw: Uint8Array }> {
  const raw = await publicKeyBytes(value);
  if (value instanceof Uint8Array) return { key: await importAccountPublicKey(raw), raw };
  return { key: value, raw };
}

function assertVaultContext(vaultId: string, epoch: number): void {
  if (typeof vaultId !== "string" || vaultId.length === 0) throw new Error("vaultId must be a non-empty string");
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) {
    throw new Error(`invalid key epoch: ${String(epoch)}`);
  }
}

/** Context that binds a wrapped key to the vault, epoch and both parties. */
function wrapInfo(vaultId: string, epoch: number, senderPublicKey: Uint8Array, recipientPublicKey: Uint8Array): Uint8Array {
  return concatBytes([
    WRAP_LABEL,
    lengthPrefixed(vaultId),
    u32be(epoch),
    lengthPrefixed(senderPublicKey),
    lengthPrefixed(recipientPublicKey),
  ]);
}

async function deriveWrapKey(
  privateKey: CryptoKey,
  recipientPublicKey: CryptoKey,
  info: Uint8Array,
): Promise<CryptoKey> {
  const shared = await subtle().deriveBits(
    { name: "X25519", public: recipientPublicKey },
    privateKey,
    256,
  );
  const hkdfKey = await subtle().importKey("raw", bs(shared), "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: bs(WRAP_SALT), info: bs(info) },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export interface WrapVaultKeyParams {
  /** The 32-byte vault key to wrap. */
  vaultKey: Uint8Array;
  /** The wrapping member's account key pair. */
  sender: AccountKeyPair;
  /** The member the vault key is wrapped to. */
  recipientPublicKey: AccountPublicKey;
  vaultId: string;
  /** The vault-key epoch this wrapping belongs to. */
  epoch: number;
}

/**
 * Wrap a vault key to a member. Output:
 *   [version:u8][sender public key:32][nonce:12][AES-256-GCM(vault key)+tag:16]
 */
export async function wrapVaultKey(params: WrapVaultKeyParams): Promise<Uint8Array> {
  const { vaultKey, sender, vaultId, epoch } = params;
  assertVaultContext(vaultId, epoch);
  assertBytes(vaultKey, VAULT_KEY_BYTES, "vault key");

  const senderPublicKey = await exportAccountPublicKey(sender);
  const recipient = await asPublicKey(params.recipientPublicKey);
  const info = wrapInfo(vaultId, epoch, senderPublicKey, recipient.raw);
  const wrappingKey = await deriveWrapKey(sender.privateKey, recipient.key, info);

  const nonce = randomBytes(12);
  const cipher = new Uint8Array(
    await subtle().encrypt({ name: "AES-GCM", iv: bs(nonce), additionalData: bs(info), tagLength: 128 }, wrappingKey, bs(vaultKey)),
  );

  const out = new Uint8Array(1 + PUBLIC_KEY_BYTES + 12 + cipher.length);
  out[0] = WRAP_VERSION;
  out.set(senderPublicKey, 1);
  out.set(nonce, 1 + PUBLIC_KEY_BYTES);
  out.set(cipher, 1 + PUBLIC_KEY_BYTES + 12);
  return out;
}

export interface UnwrapVaultKeyParams {
  /** The wrapped blob from `wrapVaultKey`. */
  wrapped: Uint8Array;
  /** The recipient's account key pair (the member the key was wrapped to). */
  recipient: AccountKeyPair;
  /**
   * The sender we trust for this vault: in phases 0–4 the account's own public
   * key, held locally since setup (never one downloaded on first use).
   *
   * TODO(sharing §9): phase 5 must take this from a verified member set
   * (device approval or a signed fingerprint), never a bare directory lookup.
   * Do not weaken this by passing the key found inside `wrapped`.
   */
  trustedSenderPublicKey: AccountPublicKey;
  vaultId: string;
  epoch: number;
}

/** Unwrap a vault key addressed to `recipient`, returning the raw 32-byte key. */
export async function unwrapVaultKey(params: UnwrapVaultKeyParams): Promise<Uint8Array> {
  const { wrapped, recipient, trustedSenderPublicKey, vaultId, epoch } = params;
  assertVaultContext(vaultId, epoch);
  if (!(wrapped instanceof Uint8Array) || wrapped.length !== 1 + PUBLIC_KEY_BYTES + 12 + VAULT_KEY_BYTES + 16) {
    throw new Error("invalid wrapped vault key length");
  }
  if (wrapped[0] !== WRAP_VERSION) throw new Error(`unsupported wrapping version: ${String(wrapped[0])}`);

  const senderPublicKey = wrapped.slice(1, 1 + PUBLIC_KEY_BYTES);
  const trustedSender = await publicKeyBytes(trustedSenderPublicKey);
  if (!constantTimeEqual(senderPublicKey, trustedSender)) {
    throw new Error("wrapped vault key came from an untrusted sender");
  }
  const nonce = wrapped.slice(1 + PUBLIC_KEY_BYTES, 1 + PUBLIC_KEY_BYTES + 12);
  const cipher = wrapped.slice(1 + PUBLIC_KEY_BYTES + 12);

  const recipientPublicKey = await exportAccountPublicKey(recipient);
  const senderKey = await importAccountPublicKey(senderPublicKey);
  const info = wrapInfo(vaultId, epoch, senderPublicKey, recipientPublicKey);
  const wrappingKey = await deriveWrapKey(recipient.privateKey, senderKey, info);

  const vaultKey = new Uint8Array(
    await subtle().decrypt({ name: "AES-GCM", iv: bs(nonce), additionalData: bs(info), tagLength: 128 }, wrappingKey, bs(cipher)),
  );
  assertBytes(vaultKey, VAULT_KEY_BYTES, "vault key");
  return vaultKey;
}

export const WRAPPED_VAULT_KEY_BYTES = 1 + PUBLIC_KEY_BYTES + 12 + VAULT_KEY_BYTES + 16;

/** A non-extractable device/account private key plus its raw public key. */
export interface KeyPairWithRawPublic {
  publicKey: Uint8Array;
  privateKey: CryptoKey;
}

/** Generate a non-extractable X25519 key pair; the private bytes can never be read back. */
export async function generateNonextractableKeyPair(): Promise<KeyPairWithRawPublic> {
  const pair = (await subtle().generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  return {
    publicKey: new Uint8Array(await subtle().exportKey("raw", pair.publicKey)),
    privateKey: pair.privateKey,
  };
}

/** Generate a non-extractable Ed25519 signing key pair (device sessions). */
export async function generateNonextractableSigningKeyPair(): Promise<KeyPairWithRawPublic> {
  const pair = (await subtle().generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  return {
    publicKey: new Uint8Array(await subtle().exportKey("raw", pair.publicKey)),
    privateKey: pair.privateKey,
  };
}

export interface UnwrapVaultKeyWithKeyParams {
  wrapped: Uint8Array;
  /** The recipient's non-extractable X25519 private key. */
  recipientPrivateKey: CryptoKey;
  /** The recipient's raw public key. */
  recipientPublicKey: Uint8Array;
  trustedSenderPublicKey: AccountPublicKey;
  vaultId: string;
  epoch: number;
}

/**
 * Same as `unwrapVaultKey`, but takes the recipient as a `CryptoKey` so a
 * non-extractable browser key can unwrap without ever exporting its bytes.
 */
export async function unwrapVaultKeyWithKey(params: UnwrapVaultKeyWithKeyParams): Promise<Uint8Array> {
  const { wrapped, recipientPrivateKey, recipientPublicKey, trustedSenderPublicKey, vaultId, epoch } = params;
  assertVaultContext(vaultId, epoch);
  assertBytes(recipientPublicKey, PUBLIC_KEY_BYTES, "recipient public key");
  if (!(wrapped instanceof Uint8Array) || wrapped.length !== WRAPPED_VAULT_KEY_BYTES) {
    throw new Error("invalid wrapped vault key length");
  }
  if (wrapped[0] !== WRAP_VERSION) throw new Error(`unsupported wrapping version: ${String(wrapped[0])}`);

  const senderPublicKey = wrapped.slice(1, 1 + PUBLIC_KEY_BYTES);
  const trustedSender = await publicKeyBytes(trustedSenderPublicKey);
  if (!constantTimeEqual(senderPublicKey, trustedSender)) {
    throw new Error("wrapped vault key came from an untrusted sender");
  }
  const nonce = wrapped.slice(1 + PUBLIC_KEY_BYTES, 1 + PUBLIC_KEY_BYTES + 12);
  const cipher = wrapped.slice(1 + PUBLIC_KEY_BYTES + 12);
  const senderKey = await importAccountPublicKey(senderPublicKey);
  const info = wrapInfo(vaultId, epoch, senderPublicKey, recipientPublicKey);
  const wrappingKey = await deriveWrapKey(recipientPrivateKey, senderKey, info);
  const vaultKey = new Uint8Array(
    await subtle().decrypt({ name: "AES-GCM", iv: bs(nonce), additionalData: bs(info), tagLength: 128 }, wrappingKey, bs(cipher)),
  );
  assertBytes(vaultKey, VAULT_KEY_BYTES, "vault key");
  return vaultKey;
}

export interface WrapVaultKeyWithKeyParams {
  vaultKey: Uint8Array;
  /** The wrapping member's non-extractable X25519 private key. */
  senderPrivateKey: CryptoKey;
  /** The wrapping member's raw public key. */
  senderPublicKey: Uint8Array;
  recipientPublicKey: AccountPublicKey;
  vaultId: string;
  epoch: number;
}

/** Same as `wrapVaultKey`, with the sender private key supplied as a `CryptoKey`. */
export async function wrapVaultKeyWithKey(params: WrapVaultKeyWithKeyParams): Promise<Uint8Array> {
  const { vaultKey, senderPrivateKey, senderPublicKey, vaultId, epoch } = params;
  assertVaultContext(vaultId, epoch);
  assertBytes(vaultKey, VAULT_KEY_BYTES, "vault key");
  assertBytes(senderPublicKey, PUBLIC_KEY_BYTES, "sender public key");
  const recipient = await asPublicKey(params.recipientPublicKey);
  const info = wrapInfo(vaultId, epoch, senderPublicKey, recipient.raw);
  const wrappingKey = await deriveWrapKey(senderPrivateKey, recipient.key, info);
  const nonce = randomBytes(12);
  const cipher = new Uint8Array(
    await subtle().encrypt({ name: "AES-GCM", iv: bs(nonce), additionalData: bs(info), tagLength: 128 }, wrappingKey, bs(vaultKey)),
  );
  const out = new Uint8Array(WRAPPED_VAULT_KEY_BYTES);
  out[0] = WRAP_VERSION;
  out.set(senderPublicKey, 1);
  out.set(nonce, 1 + PUBLIC_KEY_BYTES);
  out.set(cipher, 1 + PUBLIC_KEY_BYTES + 12);
  return out;
}
