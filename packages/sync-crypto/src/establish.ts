/**
 * Proof that a device holds the account private key, used before the server
 * accepts the device's own wrapping (S6 "established device", plan/sync §4/§9).
 *
 * The server never sees the account key. It sends an ephemeral X25519 public
 * key and a nonce; the device does ECDH with the account private key, derives
 * an HMAC key with HKDF over an info string binding account, device and nonce,
 * and returns HMAC(nonce). The server repeats the ECDH from its ephemeral
 * private key and the account public key and verifies in constant time.
 *
 * A fresh nonce, stored server-side and single-use, stops a replay.
 */

import { assertBytes, bs, concatBytes, lengthPrefixed, textEncoder } from "./bytes.js";
import { randomBytes, subtle } from "./env.js";
import { importAccountPublicKey, type AccountPublicKey } from "./account.js";

export const ESTABLISH_CONTEXT = "gumply-establish/v1";
export const ESTABLISH_RESPONSE_CONTEXT = "gumply-establish/v1/response";
export const ESTABLISH_NONCE_BYTES = 32;
export const ESTABLISH_PROOF_BYTES = 32;
export const ESTABLISH_PUBLIC_KEY_BYTES = 32;

export interface EstablishChallenge {
  /** Keep private; the server computes the same shared secret with it. */
  serverPrivateKey: CryptoKey;
  /** Sent to the device (raw 32-byte X25519 public key). */
  serverPublicKey: Uint8Array;
  /** Sent to the device; single-use and short-lived server-side. */
  nonce: Uint8Array;
}

export async function generateEstablishChallenge(): Promise<EstablishChallenge> {
  const pair = (await subtle().generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  return {
    serverPrivateKey: pair.privateKey,
    serverPublicKey: new Uint8Array(await subtle().exportKey("raw", pair.publicKey)),
    nonce: randomBytes(ESTABLISH_NONCE_BYTES),
  };
}

export interface EstablishBinding {
  accountId: string;
  deviceId: string;
  /** Challenge nonce (also the HKDF salt). */
  nonce: Uint8Array;
  /** Server-side challenge id, bound into the HMAC message. */
  challengeId: string;
}

function assertBinding(binding: EstablishBinding): void {
  if (typeof binding.accountId !== "string" || binding.accountId.length === 0) {
    throw new Error("accountId must be a non-empty string");
  }
  if (typeof binding.deviceId !== "string" || binding.deviceId.length === 0) {
    throw new Error("deviceId must be a non-empty string");
  }
  if (typeof binding.challengeId !== "string" || binding.challengeId.length === 0) {
    throw new Error("challengeId must be a non-empty string");
  }
  assertBytes(binding.nonce, ESTABLISH_NONCE_BYTES, "nonce");
}

/**
 * HKDF info, length-prefixed: context + account + device + account public key
 * + server ephemeral public key. The nonce is the HKDF salt, not in info.
 */
export function establishmentInfo(
  binding: EstablishBinding,
  accountPublicKey: Uint8Array,
  serverPublicKey: Uint8Array,
): Uint8Array {
  assertBinding(binding);
  assertBytes(accountPublicKey, ESTABLISH_PUBLIC_KEY_BYTES, "account public key");
  assertBytes(serverPublicKey, ESTABLISH_PUBLIC_KEY_BYTES, "server public key");
  return concatBytes([
    textEncoder.encode(ESTABLISH_CONTEXT),
    lengthPrefixed(binding.accountId),
    lengthPrefixed(binding.deviceId),
    lengthPrefixed(accountPublicKey),
    lengthPrefixed(serverPublicKey),
  ]);
}

function proofMessage(challengeId: string): Uint8Array {
  return concatBytes([textEncoder.encode(ESTABLISH_RESPONSE_CONTEXT), textEncoder.encode(challengeId)]);
}

async function sharedSecret(privateKey: CryptoKey, publicKey: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await subtle().deriveBits({ name: "X25519", public: publicKey }, privateKey, 256));
}

async function macKey(
  shared: Uint8Array,
  binding: EstablishBinding,
  accountPublicKey: Uint8Array,
  serverPublicKey: Uint8Array,
): Promise<CryptoKey> {
  const hkdf = await subtle().importKey("raw", bs(shared), "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: bs(binding.nonce),
      info: bs(establishmentInfo(binding, accountPublicKey, serverPublicKey)),
    },
    hkdf,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

async function publicBytes(value: AccountPublicKey): Promise<Uint8Array> {
  if (value instanceof Uint8Array) {
    assertBytes(value, ESTABLISH_PUBLIC_KEY_BYTES, "account public key");
    return value;
  }
  const raw = new Uint8Array(await subtle().exportKey("raw", value));
  assertBytes(raw, ESTABLISH_PUBLIC_KEY_BYTES, "account public key");
  return raw;
}

async function asPublicKey(value: AccountPublicKey): Promise<CryptoKey> {
  return value instanceof Uint8Array ? importAccountPublicKey(value) : value;
}

export interface ComputeEstablishmentProofParams extends EstablishBinding {
  /** The account private key (PKCS#8 CryptoKey), held by the device. */
  accountPrivateKey: CryptoKey;
  /** The account's registered X25519 public key (raw 32 bytes or CryptoKey). */
  accountPublicKey: AccountPublicKey;
  /** The challenge's raw 32-byte ephemeral public key. */
  serverPublicKey: Uint8Array;
}

/** Device side: ECDH(account private, server ephemeral) → HKDF → HMAC(response). */
export async function computeEstablishmentProof(params: ComputeEstablishmentProofParams): Promise<Uint8Array> {
  assertBinding(params);
  assertBytes(params.serverPublicKey, ESTABLISH_PUBLIC_KEY_BYTES, "server public key");
  const accountPublicRaw = await publicBytes(params.accountPublicKey);
  const ephemeral = await importAccountPublicKey(params.serverPublicKey);
  const shared = await sharedSecret(params.accountPrivateKey, ephemeral);
  const key = await macKey(shared, params, accountPublicRaw, params.serverPublicKey);
  return new Uint8Array(await subtle().sign("HMAC", key, bs(proofMessage(params.challengeId))));
}

export interface VerifyEstablishmentProofParams extends EstablishBinding {
  /** The server's ephemeral private key from the challenge. */
  serverPrivateKey: CryptoKey;
  /** The server's ephemeral raw public key from the challenge. */
  serverPublicKey: Uint8Array;
  /** The account's registered X25519 public key. */
  accountPublicKey: AccountPublicKey;
  /** The device's 32-byte proof. */
  proof: Uint8Array;
}

/** Server side: ECDH(server ephemeral private, account public) → HKDF → verify HMAC. */
export async function verifyEstablishmentProof(params: VerifyEstablishmentProofParams): Promise<boolean> {
  assertBinding(params);
  if (!(params.proof instanceof Uint8Array) || params.proof.length !== ESTABLISH_PROOF_BYTES) return false;
  const accountPublicRaw = await publicBytes(params.accountPublicKey);
  const accountPublicKey = await asPublicKey(params.accountPublicKey);
  const shared = await sharedSecret(params.serverPrivateKey, accountPublicKey);
  const key = await macKey(shared, params, accountPublicRaw, params.serverPublicKey);
  return subtle().verify("HMAC", key, bs(params.proof), bs(proofMessage(params.challengeId)));
}
