import { describe, expect, it } from "vitest";
import {
  assertBlobId,
  assertCommitPrev,
  computeBlobId,
  containerFrameCount,
  contentHash,
  decryptBlob,
  decryptCommit,
  decryptSnapshot,
  encryptBlob,
  encryptCommit,
  encryptSnapshot,
  encodeContainer,
  frameHash,
  fromHex,
  importVaultKey,
  newClientCommitId,
  parseContainer,
  splitChunks,
  toHex,
  CONTAINER_VERSION,
} from "../src/index.js";
import {
  encryptBlobWithNoncesForTest,
  encryptCommitWithNonceForTest,
  encryptSnapshotWithNoncesForTest,
} from "../src/objects.js";

const KEY_RAW = new Uint8Array(32).map((_, index) => index);
const EPOCH = 5;
const VAULT = "vault-test";
const SEQ = 7;
const COMMIT_PLAINTEXT = new TextEncoder().encode('{"v":1,"prev":null,"changes":[]}');
const SNAPSHOT_PLAINTEXT = new TextEncoder().encode("snapshot plaintext split into chunks");
const BLOB_PLAINTEXT = new TextEncoder().encode("blob chunks for the fixed vector");
const BLOB_ID = "bCY5ntejm8BA5cUaSeIwrSj17o7R_DYpYwjsq6_j_bN8";
const BLOB_ID_OTHER_VAULT = "bqIWCZmiqc2ruyzAeTug3SENhx8lOES2JTSNTODy_pSc";

const FIXED_COMMIT =
  "0100000005a0a1a2a3a4a5a6a7a8a9aaab9d3a0a0f7ffa2e9d1217e2a52540aeab1cc07532f1df2302fb6b55a445f0287ceff5dd860d0cf6e8faec9f3dc3f48eda";
const FIXED_COMMIT_HASH = "7Ufx_NOs5SZXHFreHAzAOrhUcp4hth3p2a_PzIhQuwU";
const FIXED_SNAPSHOT =
  "0100000005000000290100000005b0b1b2b3b4b5b6b7b8b9babbea3b3bdb9fa5d42b40b3599190953e01fc0105b5b3bad18c000000290100000005c0c1c2c3c4c5c6c7c8c9cacb20384b061e16e23bade07e353386256b1f5eef3491427b54000000290100000005d0d1d2d3d4d5d6d7d8d9dadb54d3c61d18cb98d5465ac2d129c68b1fdd2335b1c7f0d22f000000290100000005e0e1e2e3e4e5e6e7e8e9eaeb14aba7f79ae0e943b2ed1b2e0b9b5ea2cd8ccc770f99b170000000250100000005f0f1f2f3f4f5f6f7f8f9fafb1c68287304f78135c6c1a36a272f7cca4e4e57ca";
const FIXED_BLOB =
  "0100000004000000290100000005101112131415161718191a1b1f92f77469aa52c611976c7e932f35a3fc1ecfef8e7d506e000000290100000005202122232425262728292a2bbc51d5500af7682e5e749d2b4f9bf2400e39774807c356ee000000290100000005303132333435363738393a3bc75d54e08f063266a568db5099a328a0e1fb351a65951ea7000000290100000005404142434445464748494a4b8699d8464548e87128305677bf805d2a898bf6ada5b41fad";
const FIXED_CONTENT_HASH = "cca6f0e4da945007cafa6e339a9ae74d7b0a7d9d09bfddb3e786e00a62aae137";

async function key(): Promise<CryptoKey> {
  return importVaultKey(KEY_RAW);
}

/** Read a container, apply `mutate` to its frames, and re-encode it. */
function tamperContainer(container: Uint8Array, mutate: (frames: Uint8Array[]) => Uint8Array[]): Uint8Array {
  const { frames } = parseContainer(container, EPOCH);
  return encodeContainer(mutate(frames));
}

describe("commit frames", () => {
  it("matches the fixed vector and decrypts", async () => {
    const fixed = fromHex(FIXED_COMMIT);
    expect(
      await decryptCommit({ key: await key(), epoch: EPOCH, vaultId: VAULT, seq: SEQ, frame: fixed }),
    ).toEqual(COMMIT_PLAINTEXT);
    expect(toHex(await encryptCommitWithNonceForTest(
      { key: await key(), epoch: EPOCH, vaultId: VAULT, seq: SEQ, plaintext: COMMIT_PLAINTEXT },
      new Uint8Array(12).map((_, index) => 0xa0 + index),
    ))).toBe(FIXED_COMMIT);
  });

  it("binds seq, vault and epoch", async () => {
    const frame = fromHex(FIXED_COMMIT);
    await expect(decryptCommit({ key: await key(), epoch: EPOCH, vaultId: VAULT, seq: SEQ + 1, frame })).rejects.toThrow();
    await expect(decryptCommit({ key: await key(), epoch: EPOCH, vaultId: "other", seq: SEQ, frame })).rejects.toThrow();
    await expect(decryptCommit({ key: await key(), epoch: EPOCH + 1, vaultId: VAULT, seq: SEQ, frame })).rejects.toThrow();
  });

  it("hashes frames for the prev chain", async () => {
    const frame = fromHex(FIXED_COMMIT);
    expect(await frameHash(frame)).toBe(FIXED_COMMIT_HASH);
    await expect(assertCommitPrev(FIXED_COMMIT_HASH, frame)).resolves.toBeUndefined();
    await expect(assertCommitPrev(null, frame)).rejects.toThrow(/log_fork/);
    await expect(assertCommitPrev(FIXED_COMMIT_HASH, null)).rejects.toThrow(/log_fork/);
    await expect(assertCommitPrev("wrong", frame)).rejects.toThrow(/log_fork/);
    await expect(assertCommitPrev(null, null)).resolves.toBeUndefined();
  });

  it("round-trips a fresh commit", async () => {
    const frame = await encryptCommit({
      key: await key(),
      epoch: EPOCH,
      vaultId: VAULT,
      seq: 12,
      plaintext: new TextEncoder().encode("fresh"),
    });
    expect(frame[0]).toBe(1);
    expect(
      new TextDecoder().decode(
        await decryptCommit({ key: await key(), epoch: EPOCH, vaultId: VAULT, seq: 12, frame }),
      ),
    ).toBe("fresh");
  });
});

describe("snapshot containers", () => {
  it("matches the fixed vector and decrypts", async () => {
    const fixed = fromHex(FIXED_SNAPSHOT);
    expect(containerFrameCount(fixed)).toBe(5);
    expect(
      await decryptSnapshot({ key: await key(), epoch: EPOCH, vaultId: VAULT, seq: SEQ, container: fixed }),
    ).toEqual(SNAPSHOT_PLAINTEXT);

    const nonces = [
      new Uint8Array(12).map((_, index) => 0xb0 + index),
      new Uint8Array(12).map((_, index) => 0xc0 + index),
      new Uint8Array(12).map((_, index) => 0xd0 + index),
      new Uint8Array(12).map((_, index) => 0xe0 + index),
      new Uint8Array(12).map((_, index) => 0xf0 + index),
    ];
    const encrypted = await encryptSnapshotWithNoncesForTest(
      { key: await key(), epoch: EPOCH, vaultId: VAULT, seq: SEQ, plaintext: SNAPSHOT_PLAINTEXT, chunkBytes: 8 },
      nonces,
    );
    expect(toHex(encrypted)).toBe(FIXED_SNAPSHOT);
  });

  it("binds the snapshot seq, vault and epoch", async () => {
    const fixed = fromHex(FIXED_SNAPSHOT);
    await expect(
      decryptSnapshot({ key: await key(), epoch: EPOCH, vaultId: VAULT, seq: SEQ + 1, container: fixed }),
    ).rejects.toThrow();
    await expect(
      decryptSnapshot({ key: await key(), epoch: EPOCH, vaultId: "other", seq: SEQ, container: fixed }),
    ).rejects.toThrow();
    await expect(
      decryptSnapshot({ key: await key(), epoch: EPOCH + 1, vaultId: VAULT, seq: SEQ, container: fixed }),
    ).rejects.toThrow();
  });

  it("refuses a dropped, reordered or swapped snapshot chunk", async () => {
    const fixed = fromHex(FIXED_SNAPSHOT);
    const params = { key: await key(), epoch: EPOCH, vaultId: VAULT, seq: SEQ };

    const dropped = tamperContainer(fixed, (frames) => frames.slice(0, -1));
    await expect(decryptSnapshot({ ...params, container: dropped })).rejects.toThrow();

    const reordered = tamperContainer(fixed, (frames) => [frames[1]!, frames[0]!, ...frames.slice(2)]);
    await expect(decryptSnapshot({ ...params, container: reordered })).rejects.toThrow();

    const other = await encryptSnapshot({
      key: await key(),
      epoch: EPOCH,
      vaultId: VAULT,
      seq: SEQ + 1,
      plaintext: new TextEncoder().encode("another snapshot of similar size"),
      chunkBytes: 8,
    });
    const swapped = tamperContainer(fixed, (frames) => {
      const foreign = parseContainer(other, EPOCH).frames;
      return [foreign[0]!, ...frames.slice(1)];
    });
    await expect(decryptSnapshot({ ...params, container: swapped })).rejects.toThrow();
  });

  it("round-trips a fresh snapshot and an empty one", async () => {
    const params = { key: await key(), epoch: EPOCH, vaultId: VAULT, seq: 9, chunkBytes: 8 };
    const container = await encryptSnapshot({ ...params, plaintext: new TextEncoder().encode("abcdefghij") });
    expect(containerFrameCount(container)).toBe(2);
    expect(
      new TextDecoder().decode(await decryptSnapshot({ ...params, container })),
    ).toBe("abcdefghij");

    const empty = await encryptSnapshot({ ...params, plaintext: new Uint8Array(0) });
    expect(containerFrameCount(empty)).toBe(1);
    expect((await decryptSnapshot({ ...params, container: empty })).length).toBe(0);
  });
});

describe("blob containers", () => {
  it("matches the fixed vector and decrypts", async () => {
    const fixed = fromHex(FIXED_BLOB);
    expect(containerFrameCount(fixed)).toBe(4);
    expect(
      await decryptBlob({ key: await key(), epoch: EPOCH, vaultId: VAULT, blobId: BLOB_ID, container: fixed }),
    ).toEqual(BLOB_PLAINTEXT);
    const nonces = [
      new Uint8Array(12).map((_, index) => 0x10 + index),
      new Uint8Array(12).map((_, index) => 0x20 + index),
      new Uint8Array(12).map((_, index) => 0x30 + index),
      new Uint8Array(12).map((_, index) => 0x40 + index),
    ];
    const encrypted = await encryptBlobWithNoncesForTest(
      { key: await key(), epoch: EPOCH, vaultId: VAULT, blobId: BLOB_ID, plaintext: BLOB_PLAINTEXT, chunkBytes: 8 },
      nonces,
    );
    expect(toHex(encrypted)).toBe(FIXED_BLOB);
  });

  it("refuses a dropped, reordered or swapped chunk", async () => {
    const fixed = fromHex(FIXED_BLOB);
    const params = { key: await key(), epoch: EPOCH, vaultId: VAULT, blobId: BLOB_ID };

    const dropped = tamperContainer(fixed, (frames) => frames.slice(0, -1));
    await expect(decryptBlob({ ...params, container: dropped })).rejects.toThrow();

    const reordered = tamperContainer(fixed, (frames) => [frames[1]!, frames[0]!, ...frames.slice(2)]);
    await expect(decryptBlob({ ...params, container: reordered })).rejects.toThrow();

    const otherBlob = await encryptBlob({
      key: await key(),
      epoch: EPOCH,
      vaultId: VAULT,
      blobId: BLOB_ID_OTHER_VAULT,
      plaintext: new TextEncoder().encode("another blob with some bytes"),
      chunkBytes: 8,
    });
    const swapped = tamperContainer(fixed, (frames) => {
      const other = parseContainer(otherBlob, EPOCH).frames;
      return [other[0]!, ...frames.slice(1)];
    });
    await expect(decryptBlob({ ...params, container: swapped })).rejects.toThrow();
  });

  it("binds the blob id, vault and epoch", async () => {
    const fixed = fromHex(FIXED_BLOB);
    await expect(
      decryptBlob({ key: await key(), epoch: EPOCH, vaultId: VAULT, blobId: BLOB_ID_OTHER_VAULT, container: fixed }),
    ).rejects.toThrow();
    await expect(
      decryptBlob({ key: await key(), epoch: EPOCH, vaultId: "other", blobId: BLOB_ID, container: fixed }),
    ).rejects.toThrow();
    await expect(
      decryptBlob({ key: await key(), epoch: EPOCH + 1, vaultId: VAULT, blobId: BLOB_ID, container: fixed }),
    ).rejects.toThrow();
  });

  it("round-trips single-frame and empty blobs", async () => {
    const params = { key: await key(), epoch: EPOCH, vaultId: VAULT, blobId: BLOB_ID };
    const single = await encryptBlob({ ...params, plaintext: new TextEncoder().encode("one") });
    expect(containerFrameCount(single)).toBe(1);
    expect(new TextDecoder().decode(await decryptBlob({ ...params, container: single }))).toBe("one");
    const empty = await encryptBlob({ ...params, plaintext: new Uint8Array(0) });
    expect(containerFrameCount(empty)).toBe(1);
    expect((await decryptBlob({ ...params, container: empty })).length).toBe(0);
  });
});

describe("containers", () => {
  it("parses and refuses a bad version, count, magic or trailing bytes", async () => {
    const frames = parseContainer(fromHex(FIXED_BLOB), EPOCH).frames;
    const encoded = encodeContainer(frames);
    expect(encoded[0]).toBe(CONTAINER_VERSION);
    expect(containerFrameCount(encoded)).toBe(frames.length);

    const badVersion = encoded.slice();
    badVersion[0] = 2;
    expect(() => parseContainer(badVersion, EPOCH)).toThrow(/container_version/);

    const badCount = encoded.slice();
    badCount[1] = 9;
    expect(() => parseContainer(badCount, EPOCH)).toThrow(/bad_container/);

    const badMagic = encoded.slice();
    badMagic[5 + 4] = 9;
    expect(() => parseContainer(badMagic, EPOCH)).toThrow(/magic/);

    expect(() => parseContainer(new Uint8Array([...encoded, 0]), EPOCH)).toThrow(/trailing/);
    expect(() => parseContainer(encoded, EPOCH + 1)).toThrow(/epoch/);
  });

  it("splits 4 MiB boundaries and keeps an empty file as one chunk", () => {
    expect(splitChunks(new Uint8Array(0))).toHaveLength(1);
    expect(splitChunks(new Uint8Array(4 * 1024 * 1024 + 1))).toHaveLength(2);
    expect(splitChunks(new TextEncoder().encode("abcdefghij"), 8)).toHaveLength(2);
  });
});

describe("keyed blob ids and hashes", () => {
  it("matches the fixed ids and never dedupes across vaults", async () => {
    expect(await computeBlobId(KEY_RAW, VAULT, BLOB_PLAINTEXT)).toBe(BLOB_ID);
    expect(await computeBlobId(KEY_RAW, VAULT, BLOB_PLAINTEXT)).toBe(BLOB_ID);
    expect(await computeBlobId(KEY_RAW, "other-vault", BLOB_PLAINTEXT)).toBe(BLOB_ID_OTHER_VAULT);
    await expect(assertBlobId(BLOB_ID, KEY_RAW, VAULT, BLOB_PLAINTEXT, EPOCH)).resolves.toBeUndefined();
    await expect(assertBlobId(BLOB_ID, KEY_RAW, "other-vault", BLOB_PLAINTEXT, EPOCH)).rejects.toThrow(/blob_id_mismatch/);
    await expect(assertBlobId(BLOB_ID, KEY_RAW, VAULT, new TextEncoder().encode("tampered"), EPOCH)).rejects.toThrow(
      /blob_id_mismatch/,
    );
  });

  it("verifies an old-epoch blob with its old key after rotation", async () => {
    const oldKey = new Uint8Array(32).fill(7);
    const newKey = new Uint8Array(32).fill(8);
    const oldId = await computeBlobId(oldKey, VAULT, BLOB_PLAINTEXT);
    const container = await encryptBlob({
      key: await importVaultKey(oldKey),
      epoch: 1,
      vaultId: VAULT,
      blobId: oldId,
      plaintext: BLOB_PLAINTEXT,
    });

    // After rotation to epoch 2, the old epoch's key still verifies and decrypts.
    await expect(assertBlobId(oldId, oldKey, VAULT, BLOB_PLAINTEXT, 1)).resolves.toBeUndefined();
    await expect(
      decryptBlob({ key: await importVaultKey(oldKey), epoch: 1, vaultId: VAULT, blobId: oldId, container }),
    ).resolves.toEqual(BLOB_PLAINTEXT);

    // The new epoch's key/id never accepts the old object.
    const newId = await computeBlobId(newKey, VAULT, BLOB_PLAINTEXT);
    expect(newId).not.toBe(oldId);
    await expect(assertBlobId(oldId, newKey, VAULT, BLOB_PLAINTEXT, 2)).rejects.toThrow(/blob_id_mismatch/);
    await expect(
      decryptBlob({ key: await importVaultKey(newKey), epoch: 2, vaultId: VAULT, blobId: oldId, container }),
    ).rejects.toThrow();
  });

  it("hashes content as History does", async () => {
    expect(await contentHash(BLOB_PLAINTEXT)).toBe(FIXED_CONTENT_HASH);
  });

  it("makes a 16-byte clientCommitId for idempotent retries", () => {
    expect(newClientCommitId()).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(newClientCommitId()).not.toBe(newClientCommitId());
  });
});
