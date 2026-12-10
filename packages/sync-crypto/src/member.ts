/**
 * The member verification code for sharing (plan/sync-sharing §14.3/§14.4 C1).
 *
 * Unlike device linking, the keys here are long-term and static, so a 6-digit
 * code could be ground offline; the code carries 66 bits, read as six words
 * from the recovery wordlist. The QR carries the full 256-bit digest.
 */
import { assertBytes, bs, concatBytes, fromBase64Url, lengthPrefixed, textEncoder, toBase64Url } from "./bytes.js";
import { subtle } from "./env.js";
import { BIP39_ENGLISH_WORDS } from "./wordlist.js";

export const MEMBER_KEY_BYTES = 32;
export const MEMBER_WORD_COUNT = 6;
export const MEMBER_CODE_BITS = 66;
const BITS_PER_WORD = 11;
const FINGERPRINT_CONTEXT = "gumply-member-v1/fingerprint";
export const MEMBER_QR_PREFIX = "gumply-member:v1:";

export interface MemberFingerprint {
  /** Six recovery-wordlist words (66 bits) both people read aloud. */
  words: string[];
  /** `gumply-member:v1:` + unpadded base64url of the full 32-byte digest. */
  qr: string;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return 0;
}

/** First `count` bits of `bytes`, most significant bit first. */
function leadingBits(bytes: Uint8Array, count: number): number[] {
  const bits: number[] = [];
  for (const byte of bytes) {
    for (let shift = 7; shift >= 0 && bits.length < count; shift -= 1) bits.push((byte >> shift) & 1);
    if (bits.length >= count) break;
  }
  return bits;
}

function bitsToValue(bits: readonly number[]): number {
  let value = 0;
  for (const bit of bits) value = (value << 1) | bit;
  return value;
}

/**
 * `d = SHA-256("gumply-member-v1/fingerprint" || lp(lo) || lp(hi))`, over the
 * two raw X25519 account public keys sorted bytewise, so (A,B) = (B,A).
 */
export async function memberDigest(publicKeyA: Uint8Array, publicKeyB: Uint8Array): Promise<Uint8Array> {
  assertBytes(publicKeyA, MEMBER_KEY_BYTES, "account public key A");
  assertBytes(publicKeyB, MEMBER_KEY_BYTES, "account public key B");
  if (compareBytes(publicKeyA, publicKeyB) === 0) throw new Error("member keys must differ");
  const [lo, hi] = compareBytes(publicKeyA, publicKeyB) < 0 ? [publicKeyA, publicKeyB] : [publicKeyB, publicKeyA];
  const data = concatBytes([textEncoder.encode(FINGERPRINT_CONTEXT), lengthPrefixed(lo), lengthPrefixed(hi)]);
  return new Uint8Array(await subtle().digest("SHA-256", bs(data)));
}

/** The six words and the full-digest QR for one pair of account keys. */
export async function memberFingerprint(publicKeyA: Uint8Array, publicKeyB: Uint8Array): Promise<MemberFingerprint> {
  const digest = await memberDigest(publicKeyA, publicKeyB);
  const bits = leadingBits(digest, MEMBER_CODE_BITS);
  const words: string[] = [];
  for (let index = 0; index < MEMBER_WORD_COUNT; index += 1) {
    const word = BIP39_ENGLISH_WORDS[bitsToValue(bits.slice(index * BITS_PER_WORD, (index + 1) * BITS_PER_WORD))];
    if (word === undefined) throw new Error("member word index out of range");
    words.push(word);
  }
  return { words, qr: `${MEMBER_QR_PREFIX}${toBase64Url(digest)}` };
}

/** Decode a scanned `gumply-member:v1:` payload to the full digest. */
export function parseMemberQr(qr: string): Uint8Array {
  if (!qr.startsWith(MEMBER_QR_PREFIX)) throw new Error("not a gumply-member:v1 QR payload");
  const digest = fromBase64Url(qr.slice(MEMBER_QR_PREFIX.length));
  if (digest.length !== 32) throw new Error("member QR digest must be 32 bytes");
  return digest;
}
