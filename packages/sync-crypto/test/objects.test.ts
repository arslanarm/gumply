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
  newClientCommitId,
  openBlob,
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
import { encryptFrameWithNonceForTest, importVaultKey } from "../src/frames.js";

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
  "0100000005a0a1a2a3a4a5a6a7a8a9aaab25706db76deb8320b6e6c969acf8d06cac40173187e5d35dbc705692c6cec57a0be56d912dab785438feb121c04ab6ec";
const FIXED_COMMIT_HASH = "Rj7wQLPUsHLkDo_bmJsdUJBtG0J04JU6QpGmoeRH-co";
const FIXED_SNAPSHOT =
  "0100000005000000290100000005b0b1b2b3b4b5b6b7b8b9babbe3ce28045da93da753d281c158842ff15bf3f8c1760089d3000000290100000005c0c1c2c3c4c5c6c7c8c9cacbb6753d446e4fa9942b735ecb39c1a4657156394b3963763a000000290100000005d0d1d2d3d4d5d6d7d8d9dadb606741c4288843262d3061bade4c71ae210bc4c74bce49f1000000290100000005e0e1e2e3e4e5e6e7e8e9eaeb134c09d33dd5cc874df08c73ec0ee5db9743a371f1d6a15c000000250100000005f0f1f2f3f4f5f6f7f8f9fafbca58b4bf2cdbd4230e605ca756b4190c3763dfc0";
const FIXED_BLOB =
  "0100000004000000290100000005101112131415161718191a1beab9989c6cff8c2f6eb5e0a67807993278c2b6e6e7b89f80000000290100000005202122232425262728292a2b4866726f77fd623981734cd70250bf1c1525a85727eca0fa000000290100000005303132333435363738393a3b95fd221c8e62899f1597d7bada5a29c9058d2c5b03bc4765000000290100000005404142434445464748494a4b44b08778263c3811817bfc4ce5fa99ffa116396ff5bfd3ee";
const FIXED_CONTENT_HASH = "cca6f0e4da945007cafa6e339a9ae74d7b0a7d9d09bfddb3e786e00a62aae137";

/** Read a container, apply `mutate` to its frames, and re-encode it. */
function tamperContainer(container: Uint8Array, mutate: (frames: Uint8Array[]) => Uint8Array[]): Uint8Array {
  const { frames } = parseContainer(container, EPOCH);
  return encodeContainer(mutate(frames));
}

describe("commit frames", () => {
  it("matches the fixed vector and decrypts", async () => {
    const fixed = fromHex(FIXED_COMMIT);
    expect(
      await decryptCommit({ vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, seq: SEQ, frame: fixed }),
    ).toEqual(COMMIT_PLAINTEXT);
    expect(toHex(await encryptCommitWithNonceForTest(
      { vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, seq: SEQ, plaintext: COMMIT_PLAINTEXT },
      new Uint8Array(12).map((_, index) => 0xa0 + index),
    ))).toBe(FIXED_COMMIT);
  });

  it("binds seq, vault and epoch", async () => {
    const frame = fromHex(FIXED_COMMIT);
    await expect(decryptCommit({ vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, seq: SEQ + 1, frame })).rejects.toThrow();
    await expect(decryptCommit({ vaultKey: KEY_RAW, epoch: EPOCH, vaultId: "other", seq: SEQ, frame })).rejects.toThrow();
    await expect(decryptCommit({ vaultKey: KEY_RAW, epoch: EPOCH + 1, vaultId: VAULT, seq: SEQ, frame })).rejects.toThrow();
  });

  it("hashes frames for the prev chain", async () => {
    const frame = fromHex(FIXED_COMMIT);
    expect(await frameHash(frame)).toBe(FIXED_COMMIT_HASH);
    const stored = { seq: SEQ - 1, hash: FIXED_COMMIT_HASH };
    await expect(assertCommitPrev({ seq: SEQ, prev: FIXED_COMMIT_HASH, stored })).resolves.toBeUndefined();
    await expect(assertCommitPrev({ seq: SEQ, prev: null, stored })).rejects.toThrow(/log_fork/);
    await expect(assertCommitPrev({ seq: SEQ, prev: FIXED_COMMIT_HASH, stored: null })).rejects.toThrow(/log_fork/);
    await expect(assertCommitPrev({ seq: SEQ, prev: "wrong", stored })).rejects.toThrow(/log_fork/);
    await expect(assertCommitPrev({ seq: SEQ, prev: FIXED_COMMIT_HASH, stored: { seq: SEQ, hash: FIXED_COMMIT_HASH } })).rejects.toThrow(/log_fork/);
    await expect(assertCommitPrev({ seq: 1, prev: null, stored: null })).resolves.toBeUndefined();
    await expect(assertCommitPrev({ seq: 1, prev: FIXED_COMMIT_HASH, stored: null })).rejects.toThrow(/log_fork/);
    await expect(assertCommitPrev({ seq: 1, prev: null, stored: { seq: 5, hash: FIXED_COMMIT_HASH } })).rejects.toThrow(
      /log_fork/,
    );
  });

  it("round-trips a fresh commit", async () => {
    const frame = await encryptCommit({
      vaultKey: KEY_RAW,
      epoch: EPOCH,
      vaultId: VAULT,
      seq: 12,
      plaintext: new TextEncoder().encode("fresh"),
    });
    expect(frame[0]).toBe(1);
    expect(
      new TextDecoder().decode(
        await decryptCommit({ vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, seq: 12, frame }),
      ),
    ).toBe("fresh");
  });
});

describe("snapshot containers", () => {
  it("matches the fixed vector and decrypts", async () => {
    const fixed = fromHex(FIXED_SNAPSHOT);
    expect(containerFrameCount(fixed, EPOCH)).toBe(5);
    expect(
      await decryptSnapshot({ vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, seq: SEQ, container: fixed }),
    ).toEqual(SNAPSHOT_PLAINTEXT);

    const nonces = [
      new Uint8Array(12).map((_, index) => 0xb0 + index),
      new Uint8Array(12).map((_, index) => 0xc0 + index),
      new Uint8Array(12).map((_, index) => 0xd0 + index),
      new Uint8Array(12).map((_, index) => 0xe0 + index),
      new Uint8Array(12).map((_, index) => 0xf0 + index),
    ];
    const encrypted = await encryptSnapshotWithNoncesForTest(
      { vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, seq: SEQ, plaintext: SNAPSHOT_PLAINTEXT, chunkBytes: 8 },
      nonces,
    );
    expect(toHex(encrypted)).toBe(FIXED_SNAPSHOT);
  });

  it("binds the snapshot seq, vault and epoch", async () => {
    const fixed = fromHex(FIXED_SNAPSHOT);
    await expect(
      decryptSnapshot({ vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, seq: SEQ + 1, container: fixed }),
    ).rejects.toThrow();
    await expect(
      decryptSnapshot({ vaultKey: KEY_RAW, epoch: EPOCH, vaultId: "other", seq: SEQ, container: fixed }),
    ).rejects.toThrow();
    await expect(
      decryptSnapshot({ vaultKey: KEY_RAW, epoch: EPOCH + 1, vaultId: VAULT, seq: SEQ, container: fixed }),
    ).rejects.toThrow();
  });

  it("refuses a dropped, reordered or swapped snapshot chunk", async () => {
    const fixed = fromHex(FIXED_SNAPSHOT);
    const params = { vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, seq: SEQ };

    const dropped = tamperContainer(fixed, (frames) => frames.slice(0, -1));
    await expect(decryptSnapshot({ ...params, container: dropped })).rejects.toThrow();

    const reordered = tamperContainer(fixed, (frames) => [frames[1]!, frames[0]!, ...frames.slice(2)]);
    await expect(decryptSnapshot({ ...params, container: reordered })).rejects.toThrow();

    const other = await encryptSnapshot({
      vaultKey: KEY_RAW,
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
    const params = { vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, seq: 9, chunkBytes: 8 };
    const container = await encryptSnapshot({ ...params, plaintext: new TextEncoder().encode("abcdefghij") });
    expect(containerFrameCount(container, EPOCH)).toBe(2);
    expect(
      new TextDecoder().decode(await decryptSnapshot({ ...params, container })),
    ).toBe("abcdefghij");

    const empty = await encryptSnapshot({ ...params, plaintext: new Uint8Array(0) });
    expect(containerFrameCount(empty, EPOCH)).toBe(1);
    expect((await decryptSnapshot({ ...params, container: empty })).length).toBe(0);
  });
});

describe("blob containers", () => {
  it("matches the fixed vector and decrypts", async () => {
    const fixed = fromHex(FIXED_BLOB);
    expect(containerFrameCount(fixed, EPOCH)).toBe(4);
    expect(
      await decryptBlob({ vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, blobId: BLOB_ID, container: fixed }),
    ).toEqual(BLOB_PLAINTEXT);
    const nonces = [
      new Uint8Array(12).map((_, index) => 0x10 + index),
      new Uint8Array(12).map((_, index) => 0x20 + index),
      new Uint8Array(12).map((_, index) => 0x30 + index),
      new Uint8Array(12).map((_, index) => 0x40 + index),
    ];
    const encrypted = await encryptBlobWithNoncesForTest(
      { vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, blobId: BLOB_ID, plaintext: BLOB_PLAINTEXT, chunkBytes: 8 },
      nonces,
    );
    expect(toHex(encrypted)).toBe(FIXED_BLOB);
  });

  it("refuses a dropped, reordered or swapped chunk", async () => {
    const fixed = fromHex(FIXED_BLOB);
    const params = { vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, blobId: BLOB_ID };

    const dropped = tamperContainer(fixed, (frames) => frames.slice(0, -1));
    await expect(decryptBlob({ ...params, container: dropped })).rejects.toThrow();

    const reordered = tamperContainer(fixed, (frames) => [frames[1]!, frames[0]!, ...frames.slice(2)]);
    await expect(decryptBlob({ ...params, container: reordered })).rejects.toThrow();

    const otherBlob = await encryptBlob({
      vaultKey: KEY_RAW,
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
      decryptBlob({ vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, blobId: BLOB_ID_OTHER_VAULT, container: fixed }),
    ).rejects.toThrow();
    await expect(
      decryptBlob({ vaultKey: KEY_RAW, epoch: EPOCH, vaultId: "other", blobId: BLOB_ID, container: fixed }),
    ).rejects.toThrow();
    await expect(
      decryptBlob({ vaultKey: KEY_RAW, epoch: EPOCH + 1, vaultId: VAULT, blobId: BLOB_ID, container: fixed }),
    ).rejects.toThrow();
  });

  it("a raw-vault-key frame never decrypts through commit, snapshot or openBlob", async () => {
    const rawKey = await importVaultKey(KEY_RAW);
    const nonce = new Uint8Array(12).fill(1);

    const rawCommit = await encryptFrameWithNonceForTest(
      rawKey,
      EPOCH,
      { vaultId: VAULT, objectId: "commit", version: String(SEQ) },
      COMMIT_PLAINTEXT,
      nonce,
    );
    await expect(
      decryptCommit({ vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, seq: SEQ, frame: rawCommit }),
    ).rejects.toThrow();

    const rawSnapshot = encodeContainer([
      await encryptFrameWithNonceForTest(
        rawKey,
        EPOCH,
        { vaultId: VAULT, objectId: "snapshot", version: String(SEQ) },
        SNAPSHOT_PLAINTEXT,
        nonce,
      ),
    ]);
    await expect(
      decryptSnapshot({ vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, seq: SEQ, container: rawSnapshot }),
    ).rejects.toThrow();

    const rawBlob = encodeContainer([
      await encryptFrameWithNonceForTest(
        rawKey,
        EPOCH,
        { vaultId: VAULT, objectId: "blob", version: BLOB_ID },
        BLOB_PLAINTEXT,
        nonce,
      ),
    ]);
    await expect(
      openBlob({
        keysByEpoch: new Map([[EPOCH, KEY_RAW]]),
        epoch: EPOCH,
        vaultId: VAULT,
        blobId: BLOB_ID,
        container: rawBlob,
      }),
    ).rejects.toThrow();
  });

  it("round-trips single-frame and empty blobs", async () => {
    const params = { vaultKey: KEY_RAW, epoch: EPOCH, vaultId: VAULT, blobId: BLOB_ID };
    const single = await encryptBlob({ ...params, plaintext: new TextEncoder().encode("one") });
    expect(containerFrameCount(single, EPOCH)).toBe(1);
    expect(new TextDecoder().decode(await decryptBlob({ ...params, container: single }))).toBe("one");
    const empty = await encryptBlob({ ...params, plaintext: new Uint8Array(0) });
    expect(containerFrameCount(empty, EPOCH)).toBe(1);
    expect((await decryptBlob({ ...params, container: empty })).length).toBe(0);
  });
});

describe("containers", () => {
  it("parses and refuses a bad version, count, magic or trailing bytes", async () => {
    const frames = parseContainer(fromHex(FIXED_BLOB), EPOCH).frames;
    const encoded = encodeContainer(frames);
    expect(encoded[0]).toBe(CONTAINER_VERSION);
    expect(containerFrameCount(encoded, EPOCH)).toBe(frames.length);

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

  it("refuses a mixed-epoch container and a frame shorter than 33 bytes", async () => {
    const epoch5 = fromHex(FIXED_BLOB);
    const epoch6 = await encryptBlob({
      vaultKey: KEY_RAW,
      epoch: EPOCH + 1,
      vaultId: VAULT,
      blobId: BLOB_ID,
      plaintext: BLOB_PLAINTEXT,
      chunkBytes: 8,
    });
    const mixed = encodeContainer([
      parseContainer(epoch5, EPOCH).frames[0]!,
      parseContainer(epoch6, EPOCH + 1).frames[1]!,
      ...parseContainer(epoch5, EPOCH).frames.slice(2),
    ]);
    expect(() => parseContainer(mixed, EPOCH)).toThrow(/bad_frame_epoch/);

    const short = new Uint8Array(5 + 4 + 32);
    short[0] = CONTAINER_VERSION;
    short[4] = 1;
    short[8] = 32;
    expect(() => parseContainer(short, EPOCH)).toThrow(/bad_container/);
  });

  it("splits 4 MiB boundaries and keeps an empty file as one chunk", () => {
    expect(splitChunks(new Uint8Array(0))).toHaveLength(1);
    expect(splitChunks(new Uint8Array(4 * 1024 * 1024))).toHaveLength(1);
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
      vaultKey: oldKey,
      epoch: 1,
      vaultId: VAULT,
      blobId: oldId,
      plaintext: BLOB_PLAINTEXT,
    });

    // After rotation to epoch 2, the old epoch's key still verifies and decrypts.
    await expect(assertBlobId(oldId, oldKey, VAULT, BLOB_PLAINTEXT, 1)).resolves.toBeUndefined();
    await expect(
      decryptBlob({ vaultKey: oldKey, epoch: 1, vaultId: VAULT, blobId: oldId, container }),
    ).resolves.toEqual(BLOB_PLAINTEXT);

    // The new epoch's key/id never accepts the old object.
    const newId = await computeBlobId(newKey, VAULT, BLOB_PLAINTEXT);
    expect(newId).not.toBe(oldId);
    await expect(assertBlobId(oldId, newKey, VAULT, BLOB_PLAINTEXT, 2)).rejects.toThrow(/blob_id_mismatch/);
    await expect(
      decryptBlob({ vaultKey: newKey, epoch: 2, vaultId: VAULT, blobId: oldId, container }),
    ).rejects.toThrow();
  });

  it("openBlob looks up the epoch key, decrypts and verifies in one call", async () => {
    const oldKey = new Uint8Array(32).fill(7);
    const newKey = new Uint8Array(32).fill(8);
    const id = await computeBlobId(oldKey, VAULT, BLOB_PLAINTEXT);
    const container = await encryptBlob({
      vaultKey: oldKey,
      epoch: 1,
      vaultId: VAULT,
      blobId: id,
      plaintext: BLOB_PLAINTEXT,
      chunkBytes: 8,
    });
    const keys = new Map<number, Uint8Array>([
      [1, oldKey],
      [2, newKey],
    ]);
    await expect(openBlob({ keysByEpoch: keys, epoch: 1, vaultId: VAULT, blobId: id, container })).resolves.toEqual(
      BLOB_PLAINTEXT,
    );
    await expect(
      openBlob({ keysByEpoch: new Map([[2, newKey]]), epoch: 1, vaultId: VAULT, blobId: id, container }),
    ).rejects.toThrow(/unknown_epoch/);
    await expect(
      openBlob({ keysByEpoch: new Map([[1, newKey]]), epoch: 1, vaultId: VAULT, blobId: id, container }),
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
