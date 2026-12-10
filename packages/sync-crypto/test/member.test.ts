import { describe, expect, it } from "vitest";
import {
  exportAccountPublicKey,
  generateAccountKeyPair,
  generateVaultKeyBytes,
  memberDigest,
  memberFingerprint,
  parseMemberQr,
  toHex,
  unwrapVaultKey,
  wrapVaultKey,
} from "../src/index.js";

const KEY_A = Uint8Array.from({ length: 32 }, (_, index) => index);
const KEY_B = Uint8Array.from({ length: 32 }, (_, index) => index + 32);
const VAULT = "vault-test";
const EPOCH = 1;

describe("C1 member verification code", () => {
  it("C1-1 is symmetric in the two keys", async () => {
    const forward = await memberFingerprint(KEY_A, KEY_B);
    const backward = await memberFingerprint(KEY_B, KEY_A);
    expect(backward.words).toEqual(forward.words);
    expect(backward.qr).toBe(forward.qr);
  });

  it("C1-2 10,000 random key flips change the words and the QR, with no collision", { timeout: 120_000 }, async () => {
    const base = await memberFingerprint(KEY_A, KEY_B);
    const seenWords = new Set<string>();
    const seenQr = new Set<string>();
    // Deterministic xorshift so the sample is reproducible; each draw is a
    // different 256-bit variant of one key (a random subset of bit flips).
    let state = 0x9e3779b9;
    const nextByte = (): number => {
      state ^= state << 13; state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5; state >>>= 0;
      return state & 0xff;
    };
    for (let index = 0; index < 10_000; index += 1) {
      const single = index < 512;
      const whichA = single ? index < 256 : index % 2 === 0;
      const variant = (whichA ? KEY_A : KEY_B).slice();
      if (single) {
        // A minimal change: one flipped bit, 256 per key.
        const bit = index % 256;
        variant[bit >> 3]! ^= 1 << (7 - (bit % 8));
      } else {
        let changed = false;
        for (let byte = 0; byte < 32; byte += 1) {
          const delta = nextByte();
          if (delta !== 0) changed = true;
          variant[byte]! ^= delta;
        }
        if (!changed) variant[0]! ^= 0x01;
      }
      const next = await memberFingerprint(variant, whichA ? KEY_B : KEY_A);
      expect(next.words).not.toEqual(base.words);
      expect(next.qr).not.toBe(base.qr);
      seenWords.add(next.words.join(" "));
      seenQr.add(next.qr);
    }
    expect(seenWords.size).toBe(10_000);
    expect(seenQr.size).toBe(10_000);
  });

  it("C1-3 matches the fixed vector", async () => {
    const fingerprint = await memberFingerprint(KEY_A, KEY_B);
    expect(fingerprint.words).toEqual(["play", "clock", "load", "runway", "assault", "truly"]);
    expect(fingerprint.qr).toBe("gumply-member:v1:pkVuC96w2dLghSMwd19IplfTpjLXbosAdejowKQyoT8");
    expect(toHex(await memberDigest(KEY_A, KEY_B))).toBe("a6456e0bdeb0d9d2e0852330775f48a657d3a632d76e8b0075e8e8c0a432a13f");
    // The QR round-trips to the full digest.
    expect(toHex(parseMemberQr(fingerprint.qr))).toBe(toHex(await memberDigest(KEY_A, KEY_B)));
  });

  it("C1-4 the inviter's wrapping unwraps, and the code follows the two account keys", async () => {
    const inviter = await generateAccountKeyPair();
    const invitee = await generateAccountKeyPair();
    const vaultKey = generateVaultKeyBytes();
    const wrapped = await wrapVaultKey({
      vaultKey,
      sender: inviter,
      recipientPublicKey: await exportAccountPublicKey(invitee),
      vaultId: VAULT,
      epoch: EPOCH,
    });
    const got = await unwrapVaultKey({
      wrapped,
      recipient: invitee,
      trustedSenderPublicKey: await exportAccountPublicKey(inviter),
      vaultId: VAULT,
      epoch: EPOCH,
    });
    expect(Array.from(got)).toEqual(Array.from(vaultKey));

    // A wrapping from any other key pair is refused when the inviter is trusted.
    const server = await generateAccountKeyPair();
    const forged = await wrapVaultKey({
      vaultKey,
      sender: server,
      recipientPublicKey: await exportAccountPublicKey(invitee),
      vaultId: VAULT,
      epoch: EPOCH,
    });
    await expect(
      unwrapVaultKey({
        wrapped: forged,
        recipient: invitee,
        trustedSenderPublicKey: await exportAccountPublicKey(inviter),
        vaultId: VAULT,
        epoch: EPOCH,
      }),
    ).rejects.toThrow(/untrusted sender/);

    const inviterKey = await exportAccountPublicKey(inviter);
    const inviteeKey = await exportAccountPublicKey(invitee);
    expect(await memberFingerprint(inviterKey, inviteeKey)).toEqual(await memberFingerprint(inviteeKey, inviterKey));
  });

  it("C1-5 refuses a bad key length, equal keys and a bad QR", async () => {
    await expect(memberFingerprint(new Uint8Array(31), KEY_B)).rejects.toThrow(/32 bytes/);
    await expect(memberFingerprint(KEY_A, KEY_A)).rejects.toThrow(/must differ/);
    expect(() => parseMemberQr("gumply-member:v1:abc")).toThrow(/32 bytes/);
    expect(() => parseMemberQr("gumply-link:v1:abc")).toThrow(/not a gumply-member/);
  });
});
