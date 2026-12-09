import { describe, expect, it } from "vitest";
import {
  decryptLiveFrame,
  deriveFrameKey,
  encodeLivePayload,
  decodeLivePayload,
  encryptLiveFrame,
  encodeContainer,
  parseContainer,
  frameEpoch,
  liveFrameAad,
  liveFrameSender,
  liveFrameEpoch,
  LIVE_KIND_AWARENESS,
  LIVE_KIND_SNAPSHOT,
  LIVE_KIND_STATE_VECTOR,
  LIVE_KIND_Y_UPDATE,
  LIVE_FRAME_MAGIC,
  LIVE_FRAME_MIN_BYTES,
  LIVE_ID_MAX_BYTES,
  LIVE_DEVICE_NAME_MAX_BYTES,
  LIVE_PAYLOAD_VERSION,
  NONCE_BYTES,
  TAG_BYTES,
  MAX_KEY_EPOCH,
  toHex,
  fromHex,
  type LiveSender,
  type LiveFrameContext,
} from "../src/index.js";
import { encryptLiveFrameWithNonceForTest } from "../src/live.js";
import { importVaultKey } from "../src/frames.js";

const KEY_BYTES = new Uint8Array(32).map((_, i) => i);
const NONCE = new Uint8Array(12).map((_, i) => 0xc0 + i);
const SENDER: LiveSender = { account: "acct-owner", device: "device-a" };
const DEVICE_NAME = "Anna's laptop";
const BODY = new TextEncoder().encode("hello live gumply");
const PAYLOAD = encodeLivePayload(DEVICE_NAME, BODY);
const EPOCH = 5;
const CONTEXT: LiveFrameContext = {
  vaultId: "vault-live",
  fileId: "page-abc",
  sessionId: "session-1",
  counter: 7,
  kind: LIVE_KIND_Y_UPDATE,
};

// Fixed vector: key = deriveFrameKey(00..1f, "vault-live"), nonce = c0..cb,
// epoch 5, the context above, sender above; payload = {deviceName, body}.
const FIXED_FRAME_HEX =
  "02000000050000000a616363742d6f776e6572000000086465766963652d61c0c1c2c3c4c5c6c7c8c9cacb8cfb100355c05beb5f62b1f0957b5a7e4ca6c6b7a3d84a691cfafb6b719b958d5aa69d6f0492ee046bd8486870252d095c176a";

function flip(bytes: Uint8Array, index: number): Uint8Array {
  const copy = bytes.slice();
  copy[index]! ^= 0x01;
  return copy;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
  for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    if (needle.every((byte, j) => haystack[i + j] === byte)) return i;
  }
  return -1;
}

async function fixedKey(): Promise<CryptoKey> {
  return deriveFrameKey(KEY_BYTES, CONTEXT.vaultId);
}

describe("live frames", () => {
  it("decrypts a fixed vector to its device name and body", async () => {
    const frame = fromHex(FIXED_FRAME_HEX);
    expect(frame[0]).toBe(LIVE_FRAME_MAGIC);
    expect(liveFrameEpoch(frame)).toBe(EPOCH);
    // A live frame's distinct magic means the phase-1 reader refuses it.
    expect(() => frameEpoch(frame)).toThrow(/bad frame magic/);
    expect(liveFrameSender(frame)).toEqual(SENDER);
    const plain = await decryptLiveFrame({ frameKey: await fixedKey(), epoch: EPOCH, frame, ...CONTEXT });
    expect(decodeLivePayload(plain)).toEqual({ deviceName: DEVICE_NAME, body: BODY });
  });

  it("encrypts the fixed vector byte for byte", async () => {
    const frame = await encryptLiveFrameWithNonceForTest(
      { frameKey: await fixedKey(), epoch: EPOCH, sender: SENDER, payload: PAYLOAD, ...CONTEXT },
      NONCE,
    );
    expect(toHex(frame)).toBe(FIXED_FRAME_HEX);
  });

  it("reads the cleartext sender and epoch without a key", async () => {
    const frame = await encryptLiveFrame({
      frameKey: await fixedKey(),
      epoch: EPOCH,
      sender: SENDER,
      payload: PAYLOAD,
      ...CONTEXT,
    });
    expect(liveFrameSender(frame)).toEqual(SENDER);
    expect(liveFrameEpoch(frame)).toBe(EPOCH);
  });

  it("keeps the device name and body out of the cleartext header", async () => {
    const frame = await encryptLiveFrame({
      frameKey: await fixedKey(),
      epoch: EPOCH,
      sender: SENDER,
      payload: PAYLOAD,
      ...CONTEXT,
    });
    const bytes = toHex(frame);
    // Only account and device ids are cleartext; the server needs no more.
    expect(bytes).toContain(toHex(new TextEncoder().encode(SENDER.account)));
    expect(bytes).toContain(toHex(new TextEncoder().encode(SENDER.device)));
    // The personal device name and the body are encrypted.
    expect(bytes).not.toContain(toHex(new TextEncoder().encode(DEVICE_NAME)));
    expect(bytes).not.toContain(toHex(new TextEncoder().encode("Anna")));
    expect(bytes).not.toContain(toHex(BODY));
    // But the receiver gets the name back from the decrypted payload.
    const plain = await decryptLiveFrame({
      frameKey: await fixedKey(),
      epoch: EPOCH,
      frame,
      ...CONTEXT,
    });
    expect(decodeLivePayload(plain).deviceName).toBe(DEVICE_NAME);
  });

  it("round-trips every kind on a fresh random frame", async () => {
    const key = await fixedKey();
    for (const kind of [LIVE_KIND_Y_UPDATE, LIVE_KIND_STATE_VECTOR, LIVE_KIND_AWARENESS, LIVE_KIND_SNAPSHOT]) {
      const frame = await encryptLiveFrame({
        frameKey: key,
        epoch: EPOCH,
        sender: SENDER,
        payload: PAYLOAD,
        ...CONTEXT,
        kind,
      });
      expect(liveFrameEpoch(frame)).toBe(EPOCH);
      const plain = await decryptLiveFrame({ frameKey: key, epoch: EPOCH, frame, ...CONTEXT, kind });
      expect(decodeLivePayload(plain)).toEqual({ deviceName: DEVICE_NAME, body: BODY });
    }
  });

  it("rejects invalid UTF-8 in a header id instead of replacing it", async () => {
    const frame = fromHex(FIXED_FRAME_HEX);
    const accountAt = indexOf(frame, new TextEncoder().encode(SENDER.account));
    const broken = frame.slice();
    broken[accountAt] = 0xff;
    expect(() => liveFrameSender(broken)).toThrow(/not valid UTF-8/);
    expect(() => liveFrameEpoch(broken)).toThrow(/not valid UTF-8/);
  });

  it("is refused by the phase-1 container parser (distinct magic)", () => {
    const frame = fromHex(FIXED_FRAME_HEX);
    // A phase-1 container can hold any bytes; its keyless parser then rejects
    // the live frame's magic instead of reading the sender block as a nonce.
    const container = encodeContainer([frame]);
    expect(() => parseContainer(container, EPOCH)).toThrow(/magic/);
  });

  it("refuses a frame moved to another vault, file, session, counter or kind", async () => {
    const key = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    const moved: Array<Partial<LiveFrameContext>> = [
      { vaultId: "vault-other" },
      { fileId: "page-other" },
      { sessionId: "session-2" },
      { counter: 8 },
      { kind: LIVE_KIND_AWARENESS },
    ];
    for (const change of moved) {
      await expect(
        decryptLiveFrame({ frameKey: key, epoch: EPOCH, frame, ...CONTEXT, ...change }),
      ).rejects.toThrow();
    }
  });

  it("fails decryption when the cleartext header sender is changed", async () => {
    const key = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    const accountAt = indexOf(frame, new TextEncoder().encode(SENDER.account));
    const deviceAt = indexOf(frame, new TextEncoder().encode(SENDER.device));
    expect(accountAt).toBeGreaterThan(0);
    expect(deviceAt).toBeGreaterThan(accountAt);
    for (const at of [accountAt, deviceAt]) {
      const tampered = flip(frame, at);
      // The AAD is taken from the header sender, so the tag check rejects it.
      await expect(
        decryptLiveFrame({ frameKey: key, epoch: EPOCH, frame: tampered, ...CONTEXT }),
      ).rejects.toThrow();
    }
  });

  it("refuses a frame claiming another sender through the expected peer", async () => {
    const key = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    await expect(
      decryptLiveFrame({ frameKey: key, epoch: EPOCH, frame, ...CONTEXT, sender: { ...SENDER, device: "device-b" } }),
    ).rejects.toThrow(/sender mismatch/);
    await expect(
      decryptLiveFrame({ frameKey: key, epoch: EPOCH, frame, ...CONTEXT, sender: { ...SENDER, account: "acct-evil" } }),
    ).rejects.toThrow(/sender mismatch/);
  });

  it("binds the epoch in both the header and the AAD", async () => {
    const key = await fixedKey();
    const frame = flip(fromHex(FIXED_FRAME_HEX), 4);
    // Caller expects the original epoch but the header says another.
    await expect(decryptLiveFrame({ frameKey: key, epoch: EPOCH, frame, ...CONTEXT })).rejects.toThrow(
      /epoch mismatch/,
    );
    // Relabelled epoch: frame and caller agree, but the AAD does not.
    await expect(decryptLiveFrame({ frameKey: key, epoch: EPOCH - 1, frame, ...CONTEXT })).rejects.toThrow();
  });

  it("refuses a tampered nonce or ciphertext, bad magic, or a truncated frame", async () => {
    const key = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    const nonceOffset = frame.length - PAYLOAD.length - TAG_BYTES - NONCE_BYTES;
    await expect(
      decryptLiveFrame({ frameKey: key, epoch: EPOCH, frame: flip(frame, nonceOffset), ...CONTEXT }),
    ).rejects.toThrow();
    await expect(
      decryptLiveFrame({ frameKey: key, epoch: EPOCH, frame: flip(frame, frame.length - TAG_BYTES - 1), ...CONTEXT }),
    ).rejects.toThrow();
    await expect(
      decryptLiveFrame({ frameKey: key, epoch: EPOCH, frame: flip(frame, 0), ...CONTEXT }),
    ).rejects.toThrow(/magic/);
    await expect(
      decryptLiveFrame({ frameKey: key, epoch: EPOCH, frame: frame.slice(0, LIVE_FRAME_MIN_BYTES - 1), ...CONTEXT }),
    ).rejects.toThrow(/short/);
  });

  it("never leaks the body text to the relay (relay-capture test)", async () => {
    const key = await fixedKey();
    const secret = "SECRET-PARAGRAPH-42";
    const payload = encodeLivePayload(DEVICE_NAME, new TextEncoder().encode(secret));
    const frame = await encryptLiveFrame({ frameKey: key, epoch: EPOCH, sender: SENDER, payload, ...CONTEXT });
    const needle = new TextEncoder().encode(secret);
    expect(indexOf(frame, needle)).toBe(-1);
    expect(toHex(frame)).not.toContain(toHex(needle));
    // The account is deliberately cleartext so the server can check roles.
    expect(toHex(frame)).toContain(toHex(new TextEncoder().encode(SENDER.account)));
  });

  it("uses the frame key, not the raw vault key", async () => {
    const rawKey = await importVaultKey(KEY_BYTES);
    const derived = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    await expect(decryptLiveFrame({ frameKey: rawKey, epoch: EPOCH, frame, ...CONTEXT })).rejects.toThrow();
    const rawFrame = await encryptLiveFrameWithNonceForTest(
      { frameKey: rawKey, epoch: EPOCH, sender: SENDER, payload: PAYLOAD, ...CONTEXT },
      NONCE,
    );
    await expect(
      decryptLiveFrame({ frameKey: derived, epoch: EPOCH, frame: rawFrame, ...CONTEXT }),
    ).rejects.toThrow();
  });

  it("refuses the wrong key", async () => {
    const other = await deriveFrameKey(new Uint8Array(32).fill(9), CONTEXT.vaultId);
    await expect(
      decryptLiveFrame({ frameKey: other, epoch: EPOCH, frame: fromHex(FIXED_FRAME_HEX), ...CONTEXT }),
    ).rejects.toThrow();
  });

  it("is exactly one frame, so the existing per-key counter charges one", async () => {
    const key = await fixedKey();
    const frame = await encryptLiveFrame({
      frameKey: key,
      epoch: EPOCH,
      sender: SENDER,
      payload: PAYLOAD,
      ...CONTEXT,
    });
    const senderBytes = 4 + SENDER.account.length + 4 + SENDER.device.length;
    // One frame: magic + epoch + cleartext sender + nonce + ciphertext + GCM tag.
    // The server's S10 counter counts frames (as containerFrameCount does for
    // blobs), so N live updates add N.
    expect(frame.length).toBe(1 + 4 + senderBytes + NONCE_BYTES + PAYLOAD.length + TAG_BYTES);
    expect(liveFrameEpoch(frame)).toBe(EPOCH);
  });

  it("validates the epoch, counter, kind, sender and context", async () => {
    const key = await fixedKey();
    const base = { frameKey: key, epoch: EPOCH, sender: SENDER, payload: PAYLOAD, ...CONTEXT };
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
    await expect(encryptLiveFrame({ ...base, sender: { ...SENDER, account: "" } })).rejects.toThrow(/account/);
    await expect(encryptLiveFrame({ ...base, sender: { ...SENDER, device: "" } })).rejects.toThrow(/device/);
    await expect(encryptLiveFrame({ ...base, sender: undefined as never })).rejects.toThrow(/sender/);
    const tooLong = "x".repeat(LIVE_ID_MAX_BYTES + 1);
    await expect(encryptLiveFrame({ ...base, sender: { ...SENDER, account: tooLong } })).rejects.toThrow(/too long/);
    await expect(encryptLiveFrame({ ...base, sender: { ...SENDER, device: tooLong } })).rejects.toThrow(/too long/);
    await expect(encryptLiveFrameWithNonceForTest(base, new Uint8Array(11))).rejects.toThrow(/nonce/);
  });

  it("builds an unambiguous AAD that includes the sender but not the device name", () => {
    const aad = liveFrameAad(EPOCH, CONTEXT, SENDER);
    const swapped = liveFrameAad(EPOCH, { ...CONTEXT, vaultId: CONTEXT.fileId, fileId: CONTEXT.vaultId }, SENDER);
    const otherDevice = liveFrameAad(EPOCH, CONTEXT, { ...SENDER, device: "device-b" });
    expect(toHex(aad)).not.toBe(toHex(swapped));
    expect(toHex(aad)).not.toBe(toHex(otherDevice));
    expect(toHex(liveFrameAad(EPOCH + 1, CONTEXT, SENDER))).not.toBe(toHex(aad));
    expect(toHex(aad)).not.toContain(toHex(new TextEncoder().encode(DEVICE_NAME)));
  });
});

describe("live payload", () => {
  it("round-trips the device name and the body", () => {
    expect(decodeLivePayload(PAYLOAD)).toEqual({ deviceName: DEVICE_NAME, body: BODY });
  });

  it("handles an empty body", () => {
    const payload = encodeLivePayload(DEVICE_NAME, new Uint8Array(0));
    expect(decodeLivePayload(payload)).toEqual({ deviceName: DEVICE_NAME, body: new Uint8Array(0) });
  });

  it("rejects an unknown version and a short payload", () => {
    expect(() => decodeLivePayload(flip(PAYLOAD, 0))).toThrow(/version/);
    expect(() => decodeLivePayload(new Uint8Array(0))).toThrow(/short/);
    expect(() => decodeLivePayload(PAYLOAD.slice(0, 3))).toThrow(/short/);
    const length = new DataView(PAYLOAD.slice(1, 5).buffer).getUint32(0);
    expect(() => decodeLivePayload(PAYLOAD.slice(0, 5 + length - 1))).toThrow(/short/);
  });

  it("rejects an empty device name", () => {
    expect(() => encodeLivePayload("", BODY)).toThrow(/deviceName/);
  });

  it("round-trips a 100-character Cyrillic name", () => {
    const name = "я".repeat(100);
    expect(new TextEncoder().encode(name).length).toBe(200);
    const payload = encodeLivePayload(name, BODY);
    expect(decodeLivePayload(payload)).toEqual({ deviceName: name, body: BODY });
  });

  it("round-trips a 100-emoji name", async () => {
    const name = "😀".repeat(100);
    expect(new TextEncoder().encode(name).length).toBe(400);
    const payload = encodeLivePayload(name, BODY);
    expect(decodeLivePayload(payload)).toEqual({ deviceName: name, body: BODY });
    // And it survives a real encrypt/decrypt frame.
    const frame = await encryptLiveFrame({
      frameKey: await fixedKey(),
      epoch: EPOCH,
      sender: SENDER,
      payload,
      ...CONTEXT,
    });
    const plain = await decryptLiveFrame({ frameKey: await fixedKey(), epoch: EPOCH, frame, ...CONTEXT });
    expect(decodeLivePayload(plain).deviceName).toBe(name);
  });

  it("rejects an over-long device name (over 400 UTF-8 bytes)", () => {
    expect(() => encodeLivePayload("x".repeat(LIVE_DEVICE_NAME_MAX_BYTES + 1), BODY)).toThrow(/too long/);
    // 101 emoji = 404 bytes, one past the cap.
    expect(() => encodeLivePayload("😀".repeat(101), BODY)).toThrow(/too long/);
    // 129-byte (ASCII) names are fine; only the header ids keep the 128 cap.
    expect(() => encodeLivePayload("x".repeat(LIVE_ID_MAX_BYTES + 1), BODY)).not.toThrow();
  });

  it("carries a version byte first", () => {
    expect(PAYLOAD[0]).toBe(LIVE_PAYLOAD_VERSION);
  });
});
