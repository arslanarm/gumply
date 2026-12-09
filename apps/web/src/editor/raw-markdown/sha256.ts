/**
 * The source fingerprint for carried block/table sources (L-E1, `plan/sync-live` §15.3).
 *
 * `@noble/hashes`' SHA-256 is synchronous, so it can run inside the editor's
 * transaction path (stamp after parse, clear a stale source in the same
 * dispatch). It is not for secrets; it only makes a stale carried source
 * detectable.
 */
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

const textEncoder = new TextEncoder();

export function sha256Hex(input: string): string {
  return bytesToHex(sha256(textEncoder.encode(input)));
}

/** Truncated SHA-256-128: the first 16 bytes of SHA-256, as 32 hex chars. */
export function sha256_128Hex(input: string): string {
  return sha256Hex(input).slice(0, 32);
}
