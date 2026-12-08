import { describe, expect, it } from "vitest";
import {
  decryptFrame,
  encryptFrame,
  frameEpoch,
  importVaultKey,
  deriveFrameKey,
  generateVaultKeyBytes,
  FRAME_HEADER_BYTES,
  MAX_KEY_EPOCH,
  exportVaultKey,
  toHex,
  fromHex,
  type FrameContext,
} from "../src/index.js";
import { encryptFrameWithNonceForTest } from "../src/frames.js";

const KEY_BYTES = new Uint8Array(32).map((_, i) => i);
const NONCE = new Uint8Array(12).map((_, i) => 0xa0 + i);
const CONTEXT: FrameContext = { vaultId: "vault-test", objectId: "page-1", version: "7" };
const PLAINTEXT = new TextEncoder().encode("hello gumply sync");

// Fixed vector: key = 00..1f, nonce = a0..ab, epoch 3, context above.
const FIXED_FRAME_HEX =
  "0100000003a0a1a2a3a4a5a6a7a8a9aaab363777f938fac877abe4c066aeb1c777a31ffb65cb048477f78d52a62dff44b424";

function flip(bytes: Uint8Array, index: number): Uint8Array {
  const copy = bytes.slice();
  copy[index]! ^= 0x01;
  return copy;
}

async function fixedKey(): Promise<CryptoKey> {
  return deriveFrameKey(KEY_BYTES, CONTEXT.vaultId);
}

describe("encrypted frames", () => {
  it("decrypts a fixed vector to the fixed plaintext", async () => {
    const frame = fromHex(FIXED_FRAME_HEX);
    expect(frameEpoch(frame)).toBe(3);
    const plain = await decryptFrame(await fixedKey(), 3, CONTEXT, frame);
    expect(new TextDecoder().decode(plain)).toBe("hello gumply sync");
  });

  it("encrypts the fixed vector byte for byte", async () => {
    const frame = await encryptFrameWithNonceForTest(await fixedKey(), 3, CONTEXT, PLAINTEXT, NONCE);
    expect(toHex(frame)).toBe(FIXED_FRAME_HEX);
  });

  it("round-trips a fresh random frame and reads its epoch", async () => {
    const key = await importVaultKey(generateVaultKeyBytes());
    const frame = await encryptFrame(key, 1, CONTEXT, PLAINTEXT);
    expect(frameEpoch(frame)).toBe(1);
    expect(frame.length).toBe(FRAME_HEADER_BYTES + PLAINTEXT.length + 16);
    const plain = await decryptFrame(key, 1, CONTEXT, frame);
    expect(Array.from(plain)).toEqual(Array.from(PLAINTEXT));
  });

  it("round-trips an empty payload", async () => {
    const key = await importVaultKey(generateVaultKeyBytes());
    const frame = await encryptFrame(key, MAX_KEY_EPOCH, CONTEXT, new Uint8Array(0));
    expect((await decryptFrame(key, MAX_KEY_EPOCH, CONTEXT, frame)).length).toBe(0);
  });

  it("refuses a tampered key epoch", async () => {
    const key = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    const tampered = flip(frame, 4);
    // Relabelled epoch: frame and caller agree, but the AAD does not.
    await expect(decryptFrame(key, 2, CONTEXT, tampered)).rejects.toThrow();
    // Caller expects the original epoch but the header says another.
    await expect(decryptFrame(key, 3, CONTEXT, tampered)).rejects.toThrow(/epoch mismatch/);
  });

  it("refuses a tampered AAD: wrong vault, object, version or epoch", async () => {
    const key = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    await expect(decryptFrame(key, 3, { ...CONTEXT, vaultId: "other-vault" }, frame)).rejects.toThrow();
    await expect(decryptFrame(key, 3, { ...CONTEXT, objectId: "other-page" }, frame)).rejects.toThrow();
    await expect(decryptFrame(key, 3, { ...CONTEXT, version: "8" }, frame)).rejects.toThrow();
    await expect(decryptFrame(key, 4, CONTEXT, frame)).rejects.toThrow(/epoch mismatch/);
  });

  it("refuses a tampered nonce", async () => {
    const key = await fixedKey();
    const tampered = flip(fromHex(FIXED_FRAME_HEX), FRAME_HEADER_BYTES - 1);
    await expect(decryptFrame(key, 3, CONTEXT, tampered)).rejects.toThrow();
  });

  it("refuses tampered ciphertext", async () => {
    const key = await fixedKey();
    const tampered = flip(fromHex(FIXED_FRAME_HEX), FRAME_HEADER_BYTES + 2);
    await expect(decryptFrame(key, 3, CONTEXT, tampered)).rejects.toThrow();
  });

  it("refuses a bad magic and a truncated frame", async () => {
    const key = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    await expect(decryptFrame(key, 3, CONTEXT, flip(frame, 0))).rejects.toThrow(/magic/);
    await expect(decryptFrame(key, 3, CONTEXT, frame.slice(0, FRAME_HEADER_BYTES))).rejects.toThrow(/short/);
    expect(() => frameEpoch(frame.slice(0, 3))).toThrow(/short/);
  });

  it("refuses a frame made with the raw vault key instead of the derived frame key", async () => {
    const rawKey = await importVaultKey(KEY_BYTES);
    const rawFrame = await encryptFrameWithNonceForTest(rawKey, 3, CONTEXT, PLAINTEXT, NONCE);
    await expect(decryptFrame(await fixedKey(), 3, CONTEXT, rawFrame)).rejects.toThrow();

    const derivedFrame = await encryptFrameWithNonceForTest(await fixedKey(), 3, CONTEXT, PLAINTEXT, NONCE);
    await expect(decryptFrame(rawKey, 3, CONTEXT, derivedFrame)).rejects.toThrow();
  });

  it("refuses the wrong key", async () => {
    const frame = fromHex(FIXED_FRAME_HEX);
    await expect(decryptFrame(await importVaultKey(new Uint8Array(32).fill(9)), 3, CONTEXT, frame)).rejects.toThrow();
  });

  it("validates the epoch and the context on encrypt", async () => {
    const key = await fixedKey();
    for (const epoch of [-1, 1.5, MAX_KEY_EPOCH + 1, Number.NaN]) {
      await expect(encryptFrame(key, epoch, CONTEXT, PLAINTEXT)).rejects.toThrow(/epoch/);
    }
    await expect(encryptFrame(key, 1, { ...CONTEXT, vaultId: "" }, PLAINTEXT)).rejects.toThrow(/vaultId/);
  });

  it("imports vault keys non-extractable by default", async () => {
    const raw = generateVaultKeyBytes();
    const locked = await importVaultKey(raw);
    await expect(exportVaultKey(locked)).rejects.toThrow();
    const open = await importVaultKey(raw, true);
    expect(Array.from(await exportVaultKey(open))).toEqual(Array.from(raw));
  });

  it("rejects a non-32-byte vault key", async () => {
    await expect(importVaultKey(new Uint8Array(31))).rejects.toThrow(/vault key/);
  });
});
