import { computeBlobId, importVaultKeyBase } from "@gumply/sync-crypto";
import { describe, expect, it } from "vitest";
import { browserBlobIdHasher } from "../src/browser.js";

const vaultId = "00000000-0000-4000-8000-0000000000bb";
const vaultKey = new Uint8Array(32).map((_, index) => (index * 13 + 5) & 0xff);
const CHUNK = 1 << 20;

function bytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) out[index] = (index * 17 + 11) & 0xff;
  return out;
}

/** B9-3 vectors on the browser's pure-JS streaming HMAC. */
describe("browser streaming blob-id HMAC", () => {
  for (const size of [0, 1, 8 * 1024 * 1024 - 1, 8 * 1024 * 1024, 8 * 1024 * 1024 + 1, 60 * 1024 * 1024]) {
    it(`equals computeBlobId at ${size} B`, async () => {
      const plaintext = bytes(size);
      const hasher = await browserBlobIdHasher(vaultKey, vaultId);
      for (let offset = 0; offset < plaintext.length; offset += CHUNK) {
        hasher.update(plaintext.subarray(offset, Math.min(offset + CHUNK, plaintext.length)));
      }
      expect(hasher.digest()).toBe(await computeBlobId(vaultKey, vaultId, plaintext));
    });
  }

  it("is order-independent across chunk boundaries", async () => {
    const plaintext = bytes(200_000);
    for (const chunk of [1, 7, 64, 4096, 131_072]) {
      const hasher = await browserBlobIdHasher(vaultKey, vaultId);
      for (let offset = 0; offset < plaintext.length; offset += chunk) {
        hasher.update(plaintext.subarray(offset, Math.min(offset + chunk, plaintext.length)));
      }
      expect(hasher.digest()).toBe(await computeBlobId(vaultKey, vaultId, plaintext));
    }
  });

  it("equals computeBlobId from a non-extractable HKDF base key", async () => {
    const base = await importVaultKeyBase(vaultKey);
    await expect(crypto.subtle.exportKey("raw", base)).rejects.toThrow();
    const plaintext = bytes(300_000);
    const hasher = await browserBlobIdHasher(base, vaultId);
    hasher.update(plaintext.subarray(0, 100_000));
    hasher.update(plaintext.subarray(100_000));
    expect(hasher.digest()).toBe(await computeBlobId(base, vaultId, plaintext));
  });
});
