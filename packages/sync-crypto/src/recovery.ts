/**
 * The 12-word recovery key (`plan/sync` §4).
 *
 * 128 random bits are encoded as 12 words: BIP39 appends a 4-bit SHA-256
 * checksum, giving 132 bits (12 × 11). Each group of 11 bits indexes the BIP39
 * English wordlist. The same 128 bits are run through HKDF-SHA-256 to get an
 * AES-256-GCM key that wraps the account private key.
 */

import { assertBytes, bs, concatBytes, textEncoder } from "./bytes.js";
import { randomBytes, subtle } from "./env.js";
import { BIP39_ENGLISH_INDEX, BIP39_ENGLISH_WORDS } from "./wordlist.js";

export const RECOVERY_ENTROPY_BYTES = 16;
export const RECOVERY_WORD_COUNT = 12;
export const RECOVERY_CHECKSUM_BITS = 4;

const WRAP_VERSION = 1;
const WRAP_AAD = textEncoder.encode("gumply-sync/recovery-wrap/v1");
const DERIVE_SALT = textEncoder.encode("gumply-sync/recovery-key/v1/salt");
const DERIVE_INFO = textEncoder.encode("gumply-sync/recovery-key/v1/info");

/** 128 random bits. */
export function generateRecoveryEntropy(): Uint8Array {
  return randomBytes(RECOVERY_ENTROPY_BYTES);
}

function bytesToBits(bytes: Uint8Array): number[] {
  const bits: number[] = [];
  for (const byte of bytes) {
    for (let shift = 7; shift >= 0; shift -= 1) bits.push((byte >> shift) & 1);
  }
  return bits;
}

function bitsToBytes(bits: readonly number[]): Uint8Array {
  if (bits.length % 8 !== 0) throw new Error("bit length must be a multiple of 8");
  const out = new Uint8Array(bits.length / 8);
  for (let i = 0; i < bits.length; i += 1) {
    out[i >> 3]! |= bits[i]! << (7 - (i % 8));
  }
  return out;
}

function bitsToValue(bits: readonly number[]): number {
  let value = 0;
  for (const bit of bits) value = (value << 1) | bit;
  return value;
}

function valueToBits(value: number, length: number): number[] {
  const bits: number[] = [];
  for (let shift = length - 1; shift >= 0; shift -= 1) bits.push((value >> shift) & 1);
  return bits;
}

async function checksumBits(entropy: Uint8Array): Promise<number[]> {
  const digest = new Uint8Array(await subtle().digest("SHA-256", bs(entropy)));
  return bytesToBits(digest).slice(0, RECOVERY_CHECKSUM_BITS);
}

/** Encode 128 bits as 12 BIP39 English words (checksummed). */
export async function recoveryEntropyToWords(entropy: Uint8Array): Promise<string[]> {
  assertBytes(entropy, RECOVERY_ENTROPY_BYTES, "recovery entropy");
  const bits = [...bytesToBits(entropy), ...(await checksumBits(entropy))];
  const words: string[] = [];
  for (let i = 0; i < RECOVERY_WORD_COUNT; i += 1) {
    const index = bitsToValue(bits.slice(i * 11, i * 11 + 11));
    const word = BIP39_ENGLISH_WORDS[index];
    if (word === undefined) throw new Error("BIP39 index out of range");
    words.push(word);
  }
  return words;
}

/** Accept either the words or the phrase typed as one string; normalise case and spacing. */
export function splitRecoveryWords(input: readonly string[] | string): string[] {
  const raw = typeof input === "string" ? input.trim().split(/\s+/) : [...input];
  return raw.map((word) => word.normalize("NFKD").toLowerCase()).filter((word) => word.length > 0);
}

/** Decode 12 words back to 128 bits, refusing an unknown word or a bad checksum. */
export async function recoveryWordsToEntropy(input: readonly string[] | string): Promise<Uint8Array> {
  const words = splitRecoveryWords(input);
  if (words.length !== RECOVERY_WORD_COUNT) {
    throw new Error(`recovery key must be ${RECOVERY_WORD_COUNT} words, got ${words.length}`);
  }
  const bits: number[] = [];
  for (const word of words) {
    const index = BIP39_ENGLISH_INDEX.get(word);
    if (index === undefined) throw new Error(`unknown recovery word: ${word}`);
    bits.push(...valueToBits(index, 11));
  }

  const entropyBits = bits.slice(0, RECOVERY_ENTROPY_BYTES * 8);
  const gotChecksum = bits.slice(RECOVERY_ENTROPY_BYTES * 8);
  const entropy = bitsToBytes(entropyBits);
  const expected = await checksumBits(entropy);
  if (gotChecksum.length !== expected.length || gotChecksum.some((bit, i) => bit !== expected[i])) {
    throw new Error("recovery key checksum does not match");
  }
  return entropy;
}

/** HKDF-SHA-256 from the 128 recovery bits to the AES-256-GCM key that wraps the account key. */
export async function deriveRecoveryAesKey(entropy: Uint8Array): Promise<CryptoKey> {
  assertBytes(entropy, RECOVERY_ENTROPY_BYTES, "recovery entropy");
  const ikm = await subtle().importKey("raw", bs(entropy), "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: bs(DERIVE_SALT), info: bs(DERIVE_INFO) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Convenience: derive the wrapping key straight from the 12 words. */
export async function recoveryAesKeyFromWords(input: readonly string[] | string): Promise<CryptoKey> {
  return deriveRecoveryAesKey(await recoveryWordsToEntropy(input));
}

/**
 * Wrap the account private key (PKCS#8) with the recovery key. Output:
 *   [version:u8][nonce:12][AES-256-GCM(pkcs8)+tag:16]
 */
export async function wrapAccountPrivateKey(recoveryKey: CryptoKey, privateKeyPkcs8: Uint8Array): Promise<Uint8Array> {
  if (!(privateKeyPkcs8 instanceof Uint8Array) || privateKeyPkcs8.length === 0) {
    throw new Error("account private key must be non-empty PKCS#8 bytes");
  }
  const nonce = randomBytes(12);
  const cipher = new Uint8Array(
    await subtle().encrypt(
      { name: "AES-GCM", iv: bs(nonce), additionalData: bs(WRAP_AAD), tagLength: 128 },
      recoveryKey,
      bs(privateKeyPkcs8),
    ),
  );
  return concatBytes([new Uint8Array([WRAP_VERSION]), nonce, cipher]);
}

/** Unwrap the account private key (PKCS#8) with the recovery key. */
export async function unwrapAccountPrivateKey(recoveryKey: CryptoKey, wrapped: Uint8Array): Promise<Uint8Array> {
  if (!(wrapped instanceof Uint8Array) || wrapped.length < 1 + 12 + 16) {
    throw new Error("invalid wrapped account key");
  }
  if (wrapped[0] !== WRAP_VERSION) throw new Error(`unsupported wrapping version: ${String(wrapped[0])}`);
  const nonce = wrapped.slice(1, 13);
  const cipher = wrapped.slice(13);
  return new Uint8Array(
    await subtle().decrypt(
      { name: "AES-GCM", iv: bs(nonce), additionalData: bs(WRAP_AAD), tagLength: 128 },
      recoveryKey,
      bs(cipher),
    ),
  );
}

/** One-call setup: a fresh recovery phrase and its wrapping key. */
export async function generateRecoveryKey(): Promise<{ entropy: Uint8Array; words: string[]; aesKey: CryptoKey }> {
  const entropy = generateRecoveryEntropy();
  return { entropy, words: await recoveryEntropyToWords(entropy), aesKey: await deriveRecoveryAesKey(entropy) };
}
