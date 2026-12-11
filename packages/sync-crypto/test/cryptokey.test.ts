import { describe, expect, it } from "vitest";
import {
  computeBlobId,
  computeBlobIdFromBaseKey,
  assertBlobId,
  decryptBlob,
  decryptCommit,
  decryptSnapshot,
  encryptBlob,
  encryptCommit,
  encryptSnapshot,
  decryptFrame,
  deriveFrameKey,
  deriveFrameKeyFromBase,
  encryptFrame,
  exportAccountPrivateKey,
  exportAccountPublicKey,
  generateAccountKeyPair,
  generateNonextractableKeyPair,
  generateNonextractableSigningKeyPair,
  generateVaultKeyBytes,
  importVaultKeyBase,
  unwrapVaultKey,
  unwrapVaultKeyWithKey,
  wrapVaultKey,
  wrapVaultKeyWithKey,
} from "../src/index.js";

/** B8: browser keys are CryptoKeys and never need to be extracted. */
describe("CryptoKey entry points", () => {
  it("generates non-extractable device keys whose bytes cannot be exported", async () => {
    const device = await generateNonextractableKeyPair();
    const auth = await generateNonextractableSigningKeyPair();
    expect(device.publicKey).toHaveLength(32);
    expect(auth.publicKey).toHaveLength(32);
    await expect(crypto.subtle.exportKey("pkcs8", device.privateKey)).rejects.toThrow();
    await expect(crypto.subtle.exportKey("pkcs8", auth.privateKey)).rejects.toThrow();
    const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, auth.privateKey, new Uint8Array([1, 2, 3])));
    expect(signature).toHaveLength(64);
  });

  it("wraps and unwraps a vault key with CryptoKey private keys", async () => {
    const sender = await generateAccountKeyPair(false);
    const recipient = await generateAccountKeyPair(false);
    const senderPublic = await exportAccountPublicKey(sender);
    const recipientPublic = await exportAccountPublicKey(recipient);
    const vaultKey = generateVaultKeyBytes();
    const wrapped = await wrapVaultKeyWithKey({
      vaultKey,
      senderPrivateKey: sender.privateKey,
      senderPublicKey: senderPublic,
      recipientPublicKey: recipientPublic,
      vaultId: "v1",
      epoch: 1,
    });
    const opened = await unwrapVaultKeyWithKey({
      wrapped,
      recipientPrivateKey: recipient.privateKey,
      recipientPublicKey: recipientPublic,
      trustedSenderPublicKey: senderPublic,
      vaultId: "v1",
      epoch: 1,
    });
    expect(opened).toEqual(vaultKey);

    // Byte-based wrap and CryptoKey unwrap interoperate.
    const pair = await generateAccountKeyPair();
    const wrappedBytes = await wrapVaultKey({ vaultKey, sender: pair, recipientPublicKey: recipientPublic, vaultId: "v1", epoch: 1 });
    expect(
      await unwrapVaultKeyWithKey({
        wrapped: wrappedBytes,
        recipientPrivateKey: recipient.privateKey,
        recipientPublicKey: recipientPublic,
        trustedSenderPublicKey: await exportAccountPublicKey(pair),
        vaultId: "v1",
        epoch: 1,
      }),
    ).toEqual(vaultKey);
    // And the reverse.
    const unloaded = await unwrapVaultKey({
      wrapped,
      recipient,
      trustedSenderPublicKey: senderPublic,
      vaultId: "v1",
      epoch: 1,
    });
    expect(Array.from(unloaded)).toEqual(Array.from(vaultKey));
    await expect(exportAccountPrivateKey(sender)).rejects.toThrow();
  });

  it("derives frames and blob ids from a non-extractable HKDF base key", async () => {
    const raw = generateVaultKeyBytes();
    const base = await importVaultKeyBase(raw);
    await expect(crypto.subtle.exportKey("raw", base)).rejects.toThrow();
    const frameKey = await deriveFrameKeyFromBase(base, "v1");
    const frame = await encryptFrame(frameKey, 1, { vaultId: "v1", objectId: "f", version: "1" }, new Uint8Array([9, 8]));
    expect(await decryptFrame(frameKey, 1, { vaultId: "v1", objectId: "f", version: "1" }, frame)).toEqual(new Uint8Array([9, 8]));
    const bytesFrameKey = await deriveFrameKey(raw, "v1");
    const bytesFrame = await encryptFrame(bytesFrameKey, 1, { vaultId: "v1", objectId: "f", version: "1" }, new Uint8Array([1]));
    expect(await decryptFrame(frameKey, 1, { vaultId: "v1", objectId: "f", version: "1" }, bytesFrame)).toEqual(new Uint8Array([1]));

    const payload = new Uint8Array([1, 2, 3, 4]);
    expect(await computeBlobIdFromBaseKey(base, "v1", payload)).toBe(await computeBlobId(raw, "v1", payload));
  });

  it("encrypts commits, snapshots and blobs with a non-extractable base key", async () => {
    const raw = generateVaultKeyBytes();
    const base = await importVaultKeyBase(raw);
    const commit = await encryptCommit({ vaultKey: base, epoch: 1, vaultId: "v1", seq: 1, plaintext: new Uint8Array([1, 2]) });
    expect(await decryptCommit({ vaultKey: raw, epoch: 1, vaultId: "v1", seq: 1, frame: commit })).toEqual(new Uint8Array([1, 2]));
    const snapshot = await encryptSnapshot({ vaultKey: base, epoch: 1, vaultId: "v1", seq: 1, plaintext: new Uint8Array([3, 4, 5]) });
    expect(await decryptSnapshot({ vaultKey: base, epoch: 1, vaultId: "v1", seq: 1, container: snapshot })).toEqual(new Uint8Array([3, 4, 5]));
    const blobId = await computeBlobIdFromBaseKey(base, "v1", new Uint8Array([7, 8]));
    const blob = await encryptBlob({ vaultKey: base, epoch: 1, vaultId: "v1", blobId, plaintext: new Uint8Array([7, 8]) });
    expect(await decryptBlob({ vaultKey: base, epoch: 1, vaultId: "v1", blobId, container: blob })).toEqual(new Uint8Array([7, 8]));
    await assertBlobId(blobId, base, "v1", new Uint8Array([7, 8]), 1);
  });
});
