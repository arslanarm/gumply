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

export const ESTABLISH_CONTEXT = "gumply-sync/device-establish/v1";
export const ESTABLISH_NONCE_BYTES = 32;
export const ESTABLISH_PROOF_BYTES = 32;
export const ESTABLISH_PUBLIC_KEY_BYTES = 32;

const SALT = textEncoder.encode(`${ESTABLISH_CONTEXT}/salt`);
const PROOF_PREFIX = textEncoder.encode(`${ESTABLISH_CONTEXT}/proof\n`);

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
  nonce: Uint8Array;
}

function assertBinding(binding: EstablishBinding): void {
  if (typeof binding.accountId !== "string" || binding.accountId.length === 0) {
    throw new Error("accountId must be a non-empty string");
  }
  if (typeof binding.deviceId !== "string" || binding.deviceId.length === 0) {
    throw new Error("deviceId must be a non-empty string");
  }
  assertBytes(binding.nonce, ESTABLISH_NONCE_BYTES, "nonce");
}

/** HKDF info: context + account + device + nonce, length-prefixed. */
export function establishmentInfo(binding: EstablishBinding): Uint8Array {
  assertBinding(binding);
  return concatBytes([
    textEncoder.encode(`${ESTABLISH_CONTEXT}\n`),
    lengthPrefixed(binding.accountId),
    lengthPrefixed(binding.deviceId),
    lengthPrefixed(binding.nonce),
  ]);
}

function proofMessage(nonce: Uint8Array): Uint8Array {
  return concatBytes([PROOF_PREFIX, nonce]);
}

async function sharedSecret(privateKey: CryptoKey, publicKey: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await subtle().deriveBits({ name: "X25519", public: publicKey }, privateKey, 256));
}

async function macKey(shared: Uint8Array, binding: EstablishBinding): Promise<CryptoKey> {
  const hkdf = await subtle().importKey("raw", bs(shared), "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: bs(SALT), info: bs(establishmentInfo(binding)) },
    hkdf,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

async function asPublicKey(value: AccountPublicKey): Promise<CryptoKey> {
  return value instanceof Uint8Array ? importAccountPublicKey(value) : value;
}

export interface ComputeEstablishmentProofParams extends EstablishBinding {
  /** The account private key (PKCS#8 CryptoKey), held by the device. */
  accountPrivateKey: CryptoKey;
  /** The challenge's raw 32-byte ephemeral public key. */
  serverPublicKey: Uint8Array;
}

/** Device side: ECDH(account private, server ephemeral) → HKDF → HMAC(nonce). */
export async function computeEstablishmentProof(params: ComputeEstablishmentProofParams): Promise<Uint8Array> {
  assertBinding(params);
  assertBytes(params.serverPublicKey, ESTABLISH_PUBLIC_KEY_BYTES, "server public key");
  const ephemeral = await importAccountPublicKey(params.serverPublicKey);
  const shared = await sharedSecret(params.accountPrivateKey, ephemeral);
  const key = await macKey(shared, params);
  return new Uint8Array(await subtle().sign("HMAC", key, bs(proofMessage(params.nonce))));
}

export interface VerifyEstablishmentProofParams extends EstablishBinding {
  /** The server's ephemeral private key from the challenge. */
  serverPrivateKey: CryptoKey;
  /** The account's registered X25519 public key. */
  accountPublicKey: AccountPublicKey;
  /** The device's 32-byte proof. */
  proof: Uint8Array;
}

/** Server side: ECDH(server ephemeral private, account public) → HKDF → verify HMAC. */
export async function verifyEstablishmentProof(params: VerifyEstablishmentProofParams): Promise<boolean> {
  assertBinding(params);
  if (!(params.proof instanceof Uint8Array) || params.proof.length !== ESTABLISH_PROOF_BYTES) return false;
  const accountPublicKey = await asPublicKey(params.accountPublicKey);
  const shared = await sharedSecret(params.serverPrivateKey, accountPublicKey);
  const key = await macKey(shared, params);
  return subtle().verify("HMAC", key, bs(params.proof), bs(proofMessage(params.nonce)));
}
