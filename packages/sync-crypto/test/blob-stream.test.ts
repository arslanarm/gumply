import { describe, expect, it } from "vitest";
import {
  computeBlobId,
  encryptBlob,
  encryptBlobFrame,
  decryptBlobFrame,
  encodeContainer,
  openBlob,
  splitChunks,
} from "../src/index.js";
import { createBlobIdHasher } from "../src/node.js";

const key = new Uint8Array(32).map((_, index) => index + 1);
const vaultId = "11111111-1111-4111-8111-111111111111";

describe("streaming blob primitives (E9a)", () => {
  it("the incremental Kid HMAC equals computeBlobId", async () => {
    const bytes = new Uint8Array(9 * 1024 * 1024).map((_, index) => index % 251);
    const hasher = await createBlobIdHasher(key, vaultId);
    for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
      hasher.update(bytes.subarray(offset, Math.min(bytes.length, offset + 1024 * 1024)));
    }
    expect(hasher.digest()).toBe(await computeBlobId(key, vaultId, bytes));
  });

  it("frame-by-frame encryption opens as one blob", { timeout: 120_000 }, async () => {
    const bytes = new Uint8Array(9 * 1024 * 1024).fill(7);
    const blobId = await computeBlobId(key, vaultId, bytes);
    const chunks = splitChunks(bytes);
    const frames = await Promise.all(
      chunks.map((chunk, index) =>
        encryptBlobFrame({ vaultKey: key, epoch: 1, vaultId, blobId, index, count: chunks.length, plaintext: chunk }),
      ),
    );
    const container = encodeContainer(frames);
    const opened = await openBlob({ keysByEpoch: new Map([[1, key]]), epoch: 1, vaultId, blobId, container });
    expect(Buffer.from(opened).equals(Buffer.from(bytes))).toBe(true);
    const rebuilt = Buffer.concat(
      await Promise.all(
        frames.map((frame, index) =>
          decryptBlobFrame({ vaultKey: key, epoch: 1, vaultId, blobId, index, count: frames.length, frame }).then((chunk) => Buffer.from(chunk)),
        ),
      ),
    );
    expect(rebuilt.equals(Buffer.from(bytes))).toBe(true);
    expect(container.length).toBe((await encryptBlob({ vaultKey: key, epoch: 1, vaultId, blobId, plaintext: bytes })).length);
  });
});
