import { describe, expect, it } from "vitest";
import {
  decryptLiveFrame,
  deriveFrameKey,
  encodeLivePayload,
  decodeLivePayload,
  encryptLiveFrame,
  frameEpoch,
  liveFrameAad,
  LIVE_KIND_AWARENESS,
  LIVE_KIND_SNAPSHOT,
  LIVE_KIND_STATE_VECTOR,
  LIVE_KIND_Y_UPDATE,
  LIVE_PAYLOAD_VERSION,
  FRAME_HEADER_BYTES,
  TAG_BYTES,
  MAX_KEY_EPOCH,
  toHex,
  fromHex,
  type LiveAuthor,
  type LiveFrameContext,
} from "../src/index.js";
import { encryptLiveFrameWithNonceForTest } from "../src/live.js";
import { importVaultKey } from "../src/frames.js";

const KEY_BYTES = new Uint8Array(32).map((_, i) => i);
const NONCE = new Uint8Array(12).map((_, i) => 0xc0 + i);
const AUTHOR: LiveAuthor = { account: "acct-owner", device: "device-a", deviceName: "Laptop" };
const BODY = new TextEncoder().encode("hello live gumply");
const PAYLOAD = encodeLivePayload(AUTHOR, BODY);
const EPOCH = 5;
const CONTEXT: LiveFrameContext = {
  vaultId: "vault-live",
  fileId: "page-abc",
  sessionId: "session-1",
  device: "device-a",
  counter: 7,
  kind: LIVE_KIND_Y_UPDATE,
};

// Fixed vector: key = deriveFrameKey(00..1f, "vault-live"), nonce = c0..cb,
// epoch 5 and the context above; payload = {author, "hello live gumply"}.
const FIXED_FRAME_HEX =
  "0100000005c0c1c2c3c4c5c6c7c8c9cacb8cfb100352e056e64a68ada7977f580a23d6a6b6aac24c2a15beec0e51fce6ac4bba907220a566cce3e40e93feae62f826fa3a9a2db089d2f373576c8bb790da87fc683d17ad";

function flip(bytes: Uint8Array, index: number): Uint8Array {
  const copy = bytes.slice();
  copy[index]! ^= 0x01;
  return copy;
}

async function fixedKey(): Promise<CryptoKey> {
  return deriveFrameKey(KEY_BYTES, CONTEXT.vaultId);
}

describe("live frames", () => {
  it("decrypts a fixed vector to its author and body", async () => {
    const frame = fromHex(FIXED_FRAME_HEX);
    expect(frameEpoch(frame)).toBe(EPOCH);
    const plain = await decryptLiveFrame({ vaultKey: await fixedKey(), epoch: EPOCH, frame, ...CONTEXT });
    expect(plain).toEqual(PAYLOAD);
    expect(decodeLivePayload(plain)).toEqual({ author: AUTHOR, body: BODY });
  });

  it("encrypts the fixed vector byte for byte", async () => {
    const frame = await encryptLiveFrameWithNonceForTest(
      { vaultKey: await fixedKey(), epoch: EPOCH, payload: PAYLOAD, ...CONTEXT },
      NONCE,
    );
    expect(toHex(frame)).toBe(FIXED_FRAME_HEX);
  });

  it("round-trips every kind on a fresh random frame", async () => {
    const key = await fixedKey();
    for (const kind of [LIVE_KIND_Y_UPDATE, LIVE_KIND_STATE_VECTOR, LIVE_KIND_AWARENESS, LIVE_KIND_SNAPSHOT]) {
      const frame = await encryptLiveFrame({ vaultKey: key, epoch: EPOCH, payload: PAYLOAD, ...CONTEXT, kind });
      expect(frameEpoch(frame)).toBe(EPOCH);
      const plain = await decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame, ...CONTEXT, kind });
      expect(Array.from(plain)).toEqual(Array.from(PAYLOAD));
    }
  });

  it("refuses a frame moved to another vault, file, session, device, counter or kind", async () => {
    const key = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    const moved: Array<Partial<LiveFrameContext>> = [
      { vaultId: "vault-other" },
      { fileId: "page-other" },
      { sessionId: "session-2" },
      { device: "device-b" },
      { counter: 8 },
      { kind: LIVE_KIND_AWARENESS },
    ];
    for (const change of moved) {
      await expect(
        decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame, ...CONTEXT, ...change }),
      ).rejects.toThrow();
    }
  });

  it("binds the epoch in both the header and the AAD", async () => {
    const key = await fixedKey();
    const frame = flip(fromHex(FIXED_FRAME_HEX), 4);
    // Caller expects the original epoch but the header says another.
    await expect(decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame, ...CONTEXT })).rejects.toThrow(
      /epoch mismatch/,
    );
    // Relabelled epoch: frame and caller agree, but the AAD does not.
    await expect(decryptLiveFrame({ vaultKey: key, epoch: EPOCH - 1, frame, ...CONTEXT })).rejects.toThrow();
  });

  it("refuses a tampered nonce, ciphertext, magic or a truncated frame", async () => {
    const key = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    await expect(
      decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame: flip(frame, FRAME_HEADER_BYTES - 1), ...CONTEXT }),
    ).rejects.toThrow();
    await expect(
      decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame: flip(frame, FRAME_HEADER_BYTES + 2), ...CONTEXT }),
    ).rejects.toThrow();
    await expect(
      decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame: flip(frame, 0), ...CONTEXT }),
    ).rejects.toThrow(/magic/);
    await expect(
      decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame: frame.slice(0, FRAME_HEADER_BYTES), ...CONTEXT }),
    ).rejects.toThrow(/short/);
  });

  it("never leaks page text to the relay (relay-capture test)", async () => {
    const key = await fixedKey();
    const secret = "SECRET-PARAGRAPH-42";
    const payload = encodeLivePayload(AUTHOR, new TextEncoder().encode(secret));
    const frame = await encryptLiveFrame({ vaultKey: key, epoch: EPOCH, payload, ...CONTEXT });
    const needle = new TextEncoder().encode(secret);
    let found = false;
    for (let i = 0; i + needle.length <= frame.length; i += 1) {
      if (needle.every((byte, j) => frame[i + j] === byte)) {
        found = true;
        break;
      }
    }
    expect(found).toBe(false);
    expect(toHex(frame)).not.toContain(toHex(needle));
  });

  it("uses the frame key, not the raw vault key", async () => {
    const rawKey = await importVaultKey(KEY_BYTES);
    const derived = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    await expect(decryptLiveFrame({ vaultKey: rawKey, epoch: EPOCH, frame, ...CONTEXT })).rejects.toThrow();
    const rawFrame = await encryptLiveFrameWithNonceForTest(
      { vaultKey: rawKey, epoch: EPOCH, payload: PAYLOAD, ...CONTEXT },
      NONCE,
    );
    await expect(
      decryptLiveFrame({ vaultKey: derived, epoch: EPOCH, frame: rawFrame, ...CONTEXT }),
    ).rejects.toThrow();
  });

  it("refuses the wrong key", async () => {
    const other = await deriveFrameKey(new Uint8Array(32).fill(9), CONTEXT.vaultId);
    await expect(
      decryptLiveFrame({ vaultKey: other, epoch: EPOCH, frame: fromHex(FIXED_FRAME_HEX), ...CONTEXT }),
    ).rejects.toThrow();
  });

  it("is exactly one phase-1 frame, so the existing per-key counter charges one", async () => {
    const key = await fixedKey();
    const frame = await encryptLiveFrame({ vaultKey: key, epoch: EPOCH, payload: PAYLOAD, ...CONTEXT });
    // One frame: header + ciphertext + GCM tag. The server's S10 counter counts
    // frames (as containerFrameCount does for blobs), so N live updates add N.
    expect(frame.length).toBe(FRAME_HEADER_BYTES + PAYLOAD.length + TAG_BYTES);
    expect(frameEpoch(frame)).toBe(EPOCH);
  });

  it("validates the epoch, counter, kind and context", async () => {
    const key = await fixedKey();
    const base = { vaultKey: key, epoch: EPOCH, payload: PAYLOAD, ...CONTEXT };
    for (const epoch of [-1, 1.5, MAX_KEY_EPOCH + 1, Number.NaN]) {
      await expect(encryptLiveFrame({ ...base, epoch })).rejects.toThrow(/epoch/);
    }
    for (const counter of [-1, 1.5, 0x100000000]) {
      await expect(encryptLiveFrame({ ...base, counter })).rejects.toThrow(/counter/);
    }
    for (const kind of [-1, 4, 1.5]) {
      await expect(encryptLiveFrame({ ...base, kind: kind as never })).rejects.toThrow(/kind/);
    }
    await expect(encryptLiveFrame({ ...base, vaultId: "" })).rejects.toThrow(/vaultId/);
    await expect(encryptLiveFrame({ ...base, device: "" })).rejects.toThrow(/device/);
    await expect(
      encryptLiveFrameWithNonceForTest(base, new Uint8Array(11)),
    ).rejects.toThrow(/nonce/);
  });

  it("builds an unambiguous AAD", () => {
    const aad = liveFrameAad(EPOCH, CONTEXT);
    const swapped = liveFrameAad(EPOCH, { ...CONTEXT, vaultId: CONTEXT.fileId, fileId: CONTEXT.vaultId });
    expect(toHex(aad)).not.toBe(toHex(swapped));
    expect(toHex(liveFrameAad(EPOCH + 1, CONTEXT))).not.toBe(toHex(aad));
  });
});

describe("live payload", () => {
  it("round-trips the author and the body", () => {
    expect(decodeLivePayload(PAYLOAD)).toEqual({ author: AUTHOR, body: BODY });
  });

  it("handles an empty body", () => {
    const payload = encodeLivePayload(AUTHOR, new Uint8Array(0));
    expect(decodeLivePayload(payload)).toEqual({ author: AUTHOR, body: new Uint8Array(0) });
  });

  it("rejects an unknown version and a short payload", () => {
    expect(() => decodeLivePayload(flip(PAYLOAD, 0))).toThrow(/version/);
    expect(() => decodeLivePayload(new Uint8Array(0))).toThrow(/short/);
    expect(() => decodeLivePayload(PAYLOAD.slice(0, 3))).toThrow(/short/);
  });

  it("rejects an empty author field", () => {
    expect(() => encodeLivePayload({ ...AUTHOR, account: "" }, BODY)).toThrow(/account/);
    expect(() => encodeLivePayload({ ...AUTHOR, device: "" }, BODY)).toThrow(/device/);
    expect(() => encodeLivePayload({ ...AUTHOR, deviceName: "" }, BODY)).toThrow(/deviceName/);
  });

  it("carries a version byte first", () => {
    expect(PAYLOAD[0]).toBe(LIVE_PAYLOAD_VERSION);
  });
});
