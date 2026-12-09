import { describe, expect, it } from "vitest";
import {
  decryptLiveFrame,
  deriveFrameKey,
  encryptLiveFrame,
  frameEpoch,
  liveFrameAad,
  liveFrameAuthor,
  liveFrameEpoch,
  LIVE_KIND_AWARENESS,
  LIVE_KIND_SNAPSHOT,
  LIVE_KIND_STATE_VECTOR,
  LIVE_KIND_Y_UPDATE,
  LIVE_FRAME_MIN_BYTES,
  NONCE_BYTES,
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
const PAYLOAD = new TextEncoder().encode("hello live gumply");
const EPOCH = 5;
const CONTEXT: LiveFrameContext = {
  vaultId: "vault-live",
  fileId: "page-abc",
  sessionId: "session-1",
  counter: 7,
  kind: LIVE_KIND_Y_UPDATE,
};

// Fixed vector: key = deriveFrameKey(00..1f, "vault-live"), nonce = c0..cb,
// epoch 5, the context above and the author above; body "hello live gumply".
const FIXED_FRAME_HEX =
  "01000000050000000a616363742d6f776e6572000000086465766963652d61000000064c6170746f70c0c1c2c3c4c5c6c7c8c9cacbe59e7c6f37a159ec4820e2b78c775a665a20e88175dabe0d49d7f8aa7fd18ba1e5";

// Cleartext header: [magic][epoch:4][accountLen:4][account]…; the account bytes start here.
const ACCOUNT_OFFSET = 1 + 4 + 4;

function flip(bytes: Uint8Array, index: number): Uint8Array {
  const copy = bytes.slice();
  copy[index]! ^= 0x01;
  return copy;
}

async function fixedKey(): Promise<CryptoKey> {
  return deriveFrameKey(KEY_BYTES, CONTEXT.vaultId);
}

describe("live frames", () => {
  it("decrypts a fixed vector to its body", async () => {
    const frame = fromHex(FIXED_FRAME_HEX);
    expect(liveFrameEpoch(frame)).toBe(EPOCH);
    expect(frameEpoch(frame)).toBe(EPOCH);
    expect(liveFrameAuthor(frame)).toEqual(AUTHOR);
    const plain = await decryptLiveFrame({ vaultKey: await fixedKey(), epoch: EPOCH, frame, ...CONTEXT });
    expect(plain).toEqual(PAYLOAD);
  });

  it("encrypts the fixed vector byte for byte", async () => {
    const frame = await encryptLiveFrameWithNonceForTest(
      { vaultKey: await fixedKey(), epoch: EPOCH, author: AUTHOR, payload: PAYLOAD, ...CONTEXT },
      NONCE,
    );
    expect(toHex(frame)).toBe(FIXED_FRAME_HEX);
  });

  it("reads the cleartext author and epoch without a key", async () => {
    const frame = await encryptLiveFrame({
      vaultKey: await fixedKey(),
      epoch: EPOCH,
      author: AUTHOR,
      payload: PAYLOAD,
      ...CONTEXT,
    });
    expect(liveFrameAuthor(frame)).toEqual(AUTHOR);
    expect(liveFrameEpoch(frame)).toBe(EPOCH);
  });

  it("keeps the body out of the cleartext header but the author in it", async () => {
    const frame = await encryptLiveFrame({
      vaultKey: await fixedKey(),
      epoch: EPOCH,
      author: AUTHOR,
      payload: PAYLOAD,
      ...CONTEXT,
    });
    const bytes = toHex(frame);
    expect(bytes).toContain(toHex(new TextEncoder().encode(AUTHOR.account)));
    expect(bytes).toContain(toHex(new TextEncoder().encode(AUTHOR.device)));
    expect(bytes).toContain(toHex(new TextEncoder().encode(AUTHOR.deviceName)));
    expect(bytes).not.toContain(toHex(PAYLOAD));
  });

  it("round-trips every kind on a fresh random frame", async () => {
    const key = await fixedKey();
    for (const kind of [LIVE_KIND_Y_UPDATE, LIVE_KIND_STATE_VECTOR, LIVE_KIND_AWARENESS, LIVE_KIND_SNAPSHOT]) {
      const frame = await encryptLiveFrame({
        vaultKey: key,
        epoch: EPOCH,
        author: AUTHOR,
        payload: PAYLOAD,
        ...CONTEXT,
        kind,
      });
      expect(liveFrameEpoch(frame)).toBe(EPOCH);
      const plain = await decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame, ...CONTEXT, kind });
      expect(Array.from(plain)).toEqual(Array.from(PAYLOAD));
    }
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
        decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame, ...CONTEXT, ...change }),
      ).rejects.toThrow();
    }
  });

  it("fails decryption when the cleartext header author is changed", async () => {
    const key = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    const tampered = flip(frame, ACCOUNT_OFFSET);
    // The AAD is taken from the header author, so the tag check rejects it.
    expect(liveFrameAuthor(tampered)).not.toEqual(AUTHOR);
    await expect(
      decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame: tampered, ...CONTEXT }),
    ).rejects.toThrow();
  });

  it("refuses a frame claiming another author through the expected peer", async () => {
    const key = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    await expect(
      decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame, ...CONTEXT, author: { ...AUTHOR, device: "device-b" } }),
    ).rejects.toThrow(/author mismatch/);
    await expect(
      decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame, ...CONTEXT, author: { ...AUTHOR, account: "acct-evil" } }),
    ).rejects.toThrow(/author mismatch/);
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

  it("refuses a tampered nonce or ciphertext, bad magic, or a truncated frame", async () => {
    const key = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    const nonceOffset = frame.length - PAYLOAD.length - TAG_BYTES - NONCE_BYTES;
    await expect(
      decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame: flip(frame, nonceOffset), ...CONTEXT }),
    ).rejects.toThrow();
    await expect(
      decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame: flip(frame, frame.length - TAG_BYTES - 1), ...CONTEXT }),
    ).rejects.toThrow();
    await expect(
      decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame: flip(frame, 0), ...CONTEXT }),
    ).rejects.toThrow(/magic/);
    await expect(
      decryptLiveFrame({ vaultKey: key, epoch: EPOCH, frame: frame.slice(0, LIVE_FRAME_MIN_BYTES - 1), ...CONTEXT }),
    ).rejects.toThrow(/short/);
  });

  it("never leaks the body text to the relay (relay-capture test)", async () => {
    const key = await fixedKey();
    const secret = "SECRET-PARAGRAPH-42";
    const frame = await encryptLiveFrame({
      vaultKey: key,
      epoch: EPOCH,
      author: AUTHOR,
      payload: new TextEncoder().encode(secret),
      ...CONTEXT,
    });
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
    // The author is deliberately cleartext so the server can check roles.
    expect(toHex(frame)).toContain(toHex(new TextEncoder().encode(AUTHOR.account)));
  });

  it("uses the frame key, not the raw vault key", async () => {
    const rawKey = await importVaultKey(KEY_BYTES);
    const derived = await fixedKey();
    const frame = fromHex(FIXED_FRAME_HEX);
    await expect(decryptLiveFrame({ vaultKey: rawKey, epoch: EPOCH, frame, ...CONTEXT })).rejects.toThrow();
    const rawFrame = await encryptLiveFrameWithNonceForTest(
      { vaultKey: rawKey, epoch: EPOCH, author: AUTHOR, payload: PAYLOAD, ...CONTEXT },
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

  it("is exactly one frame, so the existing per-key counter charges one", async () => {
    const key = await fixedKey();
    const frame = await encryptLiveFrame({
      vaultKey: key,
      epoch: EPOCH,
      author: AUTHOR,
      payload: PAYLOAD,
      ...CONTEXT,
    });
    const authorBytes =
      4 + AUTHOR.account.length + 4 + AUTHOR.device.length + 4 + AUTHOR.deviceName.length;
    // One frame: magic + epoch + cleartext author + nonce + ciphertext + GCM tag.
    // The server's S10 counter counts frames (as containerFrameCount does for
    // blobs), so N live updates add N.
    expect(frame.length).toBe(1 + 4 + authorBytes + NONCE_BYTES + PAYLOAD.length + TAG_BYTES);
    expect(liveFrameEpoch(frame)).toBe(EPOCH);
  });

  it("validates the epoch, counter, kind, author and context", async () => {
    const key = await fixedKey();
    const base = { vaultKey: key, epoch: EPOCH, author: AUTHOR, payload: PAYLOAD, ...CONTEXT };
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
    await expect(encryptLiveFrame({ ...base, author: { ...AUTHOR, account: "" } })).rejects.toThrow(/account/);
    await expect(encryptLiveFrame({ ...base, author: { ...AUTHOR, device: "" } })).rejects.toThrow(/device/);
    await expect(encryptLiveFrame({ ...base, author: { ...AUTHOR, deviceName: "" } })).rejects.toThrow(
      /deviceName/,
    );
    await expect(encryptLiveFrame({ ...base, author: undefined as never })).rejects.toThrow(/author/);
    await expect(
      encryptLiveFrameWithNonceForTest(base, new Uint8Array(11)),
    ).rejects.toThrow(/nonce/);
  });

  it("builds an unambiguous AAD that includes the author", () => {
    const aad = liveFrameAad(EPOCH, CONTEXT, AUTHOR);
    const swapped = liveFrameAad(EPOCH, { ...CONTEXT, vaultId: CONTEXT.fileId, fileId: CONTEXT.vaultId }, AUTHOR);
    const otherAuthor = liveFrameAad(EPOCH, CONTEXT, { ...AUTHOR, device: "device-b" });
    expect(toHex(aad)).not.toBe(toHex(swapped));
    expect(toHex(aad)).not.toBe(toHex(otherAuthor));
    expect(toHex(liveFrameAad(EPOCH + 1, CONTEXT, AUTHOR))).not.toBe(toHex(aad));
  });
});
