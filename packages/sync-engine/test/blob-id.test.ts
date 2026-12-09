/**
 * B9-3: the streaming blob-id HMAC (platform port) equals `computeBlobId` for
 * 0 B, 1 B, 8 MiB ± 1 and 60 MB. This is the invariant a browser's pure-JS
 * streaming HMAC must keep against the reference WebCrypto implementation.
 */
import { computeBlobId } from "@gumply/sync-crypto";
import { describe, expect, it } from "vitest";
import "../src/node-platform.js";
import { platform } from "../src/platform.js";

const vaultId = "00000000-0000-4000-8000-0000000000aa";
const vaultKey = new Uint8Array(32).map((_, index) => (index * 7 + 3) & 0xff);
const CHUNK = 1 << 20;

function bytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) out[index] = (index * 31 + 17) & 0xff;
  return out;
}

describe("streaming blob-id HMAC (B9-3)", () => {
  for (const size of [0, 1, 8 * 1024 * 1024 - 1, 8 * 1024 * 1024, 8 * 1024 * 1024 + 1, 60 * 1024 * 1024]) {
    it(`equals computeBlobId at ${size} B`, async () => {
      const plaintext = bytes(size);
      const hasher = await platform().blobIdHasher(vaultKey, vaultId);
      for (let offset = 0; offset < plaintext.length; offset += CHUNK) {
        hasher.update(plaintext.subarray(offset, Math.min(offset + CHUNK, plaintext.length)));
      }
      expect(hasher.digest()).toBe(await computeBlobId(vaultKey, vaultId, plaintext));
    });
  }
});
