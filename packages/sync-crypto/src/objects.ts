/**
 * Phase-2 sync objects (`spec/sync-manifest` §2–§4): encrypted commits,
 * snapshots and blobs, the keyless container, keyed blob ids and the commit
 * hash chain. The frame primitives stay in frames.ts.
 */

import {
  assertBytes,
  bs,
  concatBytes,
  readU32be,
  textEncoder,
  toBase64Url,
  toHex,
  u32be,
} from "./bytes.js";
import { randomBytes, subtle } from "./env.js";
import {
  decryptFrame,
  deriveFrameKey,
  encryptFrame,
  encryptFrameWithNonceForTest,
  frameKeyFor,
  isCryptoKey,
  FRAME_HEADER_BYTES,
  FRAME_MAGIC,
  TAG_BYTES,
  type VaultKey,
} from "./frames.js";

export const CONTAINER_VERSION = 1;
export const CHUNK_BYTES = 4 * 1024 * 1024;
export const COMMIT_OBJECT = "commit";
export const SNAPSHOT_OBJECT = "snapshot";
export const BLOB_OBJECT = "blob";
export const BLOB_ID_CONTEXT = "gumply-sync/blob-id/v1";

const MAX_U32 = 0xffffffff;
const BLOB_ID_PATTERN = /^b[A-Za-z0-9_-]{43}$/;

export class SyncObjectError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SyncObjectError";
  }
}

function assertSeq(seq: number): void {
  if (!Number.isSafeInteger(seq) || seq < 1 || seq > MAX_U32) throw new SyncObjectError("bad_seq");
}

function assertVault(vaultId: string): void {
  if (typeof vaultId !== "string" || vaultId.length === 0) throw new SyncObjectError("bad_vault");
}

function assertChunkBytes(chunkBytes: number): void {
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > CHUNK_BYTES) {
    throw new SyncObjectError("bad_chunk_size");
  }
}

/** Plaintext split into chunks; an empty input is one empty chunk. */
export function splitChunks(plaintext: Uint8Array, chunkBytes = CHUNK_BYTES): Uint8Array[] {
  assertChunkBytes(chunkBytes);
  if (!(plaintext instanceof Uint8Array)) throw new SyncObjectError("bad_plaintext");
  if (plaintext.length === 0) return [new Uint8Array(0)];
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < plaintext.length; offset += chunkBytes) {
    chunks.push(plaintext.slice(offset, Math.min(offset + chunkBytes, plaintext.length)));
  }
  return chunks;
}

/** `[u8 version][u32 n][ n × ([u32 length][frame]) ]`, parseable without a key. */
export function encodeContainer(frames: readonly Uint8Array[]): Uint8Array {
  if (frames.length === 0 || frames.length > MAX_U32) throw new SyncObjectError("bad_container");
  const parts: Uint8Array[] = [new Uint8Array([CONTAINER_VERSION]), u32be(frames.length)];
  for (const frame of frames) {
    if (!(frame instanceof Uint8Array) || frame.length === 0) throw new SyncObjectError("bad_container");
    parts.push(u32be(frame.length), frame);
  }
  return concatBytes(parts);
}

export interface ParsedContainer {
  frames: Uint8Array[];
}

/**
 * Parse a container without a key: version, exact frame count, no trailing
 * bytes, magic 1 and the caller's epoch on every frame.
 */
export function parseContainer(bytes: Uint8Array, epoch: number): ParsedContainer {
  if (!(bytes instanceof Uint8Array) || bytes.length < 5) throw new SyncObjectError("bad_container");
  if (bytes[0] !== CONTAINER_VERSION) throw new SyncObjectError("bad_container_version");
  const count = readU32be(bytes, 1);
  if (count === 0) throw new SyncObjectError("bad_container");
  const frames: Uint8Array[] = [];
  let offset = 5;
  for (let index = 0; index < count; index += 1) {
    if (offset + 4 > bytes.length) throw new SyncObjectError("bad_container");
    const length = readU32be(bytes, offset);
    offset += 4;
    if (length === 0 || offset + length > bytes.length) throw new SyncObjectError("bad_container");
    if (length < FRAME_HEADER_BYTES + TAG_BYTES) throw new SyncObjectError("bad_container");
    const frame = bytes.slice(offset, offset + length);
    offset += length;
    if (frame[0] !== FRAME_MAGIC) throw new SyncObjectError("bad_frame_magic");
    if (readU32be(frame, 1) !== epoch) throw new SyncObjectError("bad_frame_epoch");
    frames.push(frame);
  }
  if (offset !== bytes.length) throw new SyncObjectError("bad_container_trailing");
  return { frames };
}

/** The container's frame count (the server's S10 counter); validates the container. */
export function containerFrameCount(bytes: Uint8Array, epoch: number): number {
  return parseContainer(bytes, epoch).frames.length;
}

// --- commits -------------------------------------------------------------

export interface CommitFrameParams {
  /** Raw 32-byte vault key or a non-extractable HKDF base key. */
  vaultKey: VaultKey;
  epoch: number;
  vaultId: string;
  seq: number;
  plaintext: Uint8Array;
}

function commitContext(vaultId: string, seq: number): { vaultId: string; objectId: string; version: string } {
  assertVault(vaultId);
  assertSeq(seq);
  return { vaultId, objectId: COMMIT_OBJECT, version: String(seq) };
}

/** One commit frame, AAD `commit` + seq. */
export async function encryptCommit(params: CommitFrameParams): Promise<Uint8Array> {
  const key = await frameKeyFor(params.vaultKey, params.vaultId);
  return encryptFrame(key, params.epoch, commitContext(params.vaultId, params.seq), params.plaintext);
}

/** Test-vector variant with a fixed nonce; not exported from the index. */
export async function encryptCommitWithNonceForTest(
  params: CommitFrameParams,
  nonce: Uint8Array,
): Promise<Uint8Array> {
  const key = await frameKeyFor(params.vaultKey, params.vaultId);
  return encryptFrameWithNonceForTest(key, params.epoch, commitContext(params.vaultId, params.seq), params.plaintext, nonce);
}

export async function decryptCommit(params: CommitFrameParams & { frame: Uint8Array }): Promise<Uint8Array> {
  const key = await frameKeyFor(params.vaultKey, params.vaultId);
  return decryptFrame(key, params.epoch, commitContext(params.vaultId, params.seq), params.frame);
}

/** `prev`: unpadded base64url SHA-256 of a commit frame's bytes. */
export async function frameHash(frame: Uint8Array): Promise<string> {
  return toBase64Url(new Uint8Array(await subtle().digest("SHA-256", bs(frame))));
}

/**
 * Refuse a commit whose `prev` is not the stored head. The device stores only
 * `(seq, frame hash)` (spec §9), so the caller passes those, not the frame:
 * `prev: null` is allowed only for seq 1.
 */
export async function assertCommitPrev(params: {
  seq: number;
  prev: string | null;
  stored: { seq: number; hash: string } | null;
}): Promise<void> {
  assertSeq(params.seq);
  if (params.seq === 1) {
    if (params.prev !== null || params.stored !== null) throw new SyncObjectError("log_fork");
    return;
  }
  if (!params.stored || params.stored.seq !== params.seq - 1 || params.prev !== params.stored.hash) {
    throw new SyncObjectError("log_fork");
  }
}

// --- snapshots -----------------------------------------------------------

export interface SnapshotParams {
  vaultKey: VaultKey;
  epoch: number;
  vaultId: string;
  seq: number;
  plaintext: Uint8Array;
  /** Test hook; production uses CHUNK_BYTES. */
  chunkBytes?: number;
}

function snapshotContext(
  vaultId: string,
  seq: number,
  index = 0,
  count = 1,
): { vaultId: string; objectId: string; version: string } {
  assertVault(vaultId);
  assertSeq(seq);
  return {
    vaultId,
    objectId: SNAPSHOT_OBJECT,
    version: count === 1 ? String(seq) : `${seq}#${index}/${count}`,
  };
}

async function encryptFrames(
  chunks: readonly Uint8Array[],
  key: CryptoKey,
  epoch: number,
  contextFor: (index: number, count: number) => { vaultId: string; objectId: string; version: string },
  nonces?: readonly Uint8Array[],
): Promise<Uint8Array> {
  const frames: Uint8Array[] = [];
  for (let index = 0; index < chunks.length; index += 1) {
    const context = contextFor(index, chunks.length);
    const nonce = nonces?.[index];
    frames.push(
      nonce
        ? await encryptFrameWithNonceForTest(key, epoch, context, chunks[index]!, nonce)
        : await encryptFrame(key, epoch, context, chunks[index]!),
    );
  }
  return encodeContainer(frames);
}

async function decryptFrames(
  container: Uint8Array,
  key: CryptoKey,
  epoch: number,
  contextFor: (index: number, count: number) => { vaultId: string; objectId: string; version: string },
): Promise<Uint8Array> {
  const { frames } = parseContainer(container, epoch);
  const parts: Uint8Array[] = [];
  for (let index = 0; index < frames.length; index += 1) {
    parts.push(await decryptFrame(key, epoch, contextFor(index, frames.length), frames[index]!));
  }
  return concatBytes(parts);
}

export async function encryptSnapshot(params: SnapshotParams): Promise<Uint8Array> {
  const chunks = splitChunks(params.plaintext, params.chunkBytes);
  const key = await frameKeyFor(params.vaultKey, params.vaultId);
  return encryptFrames(chunks, key, params.epoch, (index, count) =>
    snapshotContext(params.vaultId, params.seq, index, count),
  );
}

export async function encryptSnapshotWithNoncesForTest(
  params: SnapshotParams,
  nonces: readonly Uint8Array[],
): Promise<Uint8Array> {
  const chunks = splitChunks(params.plaintext, params.chunkBytes);
  if (nonces.length !== chunks.length) throw new SyncObjectError("bad_test_nonces");
  const key = await frameKeyFor(params.vaultKey, params.vaultId);
  return encryptFrames(
    chunks,
    key,
    params.epoch,
    (index, count) => snapshotContext(params.vaultId, params.seq, index, count),
    nonces,
  );
}

export async function decryptSnapshot(params: Omit<SnapshotParams, "plaintext"> & { container: Uint8Array }): Promise<Uint8Array> {
  const key = await frameKeyFor(params.vaultKey, params.vaultId);
  return decryptFrames(params.container, key, params.epoch, (index, count) =>
    snapshotContext(params.vaultId, params.seq, index, count),
  );
}

// --- blobs ---------------------------------------------------------------

export interface BlobParams {
  vaultKey: VaultKey;
  epoch: number;
  vaultId: string;
  blobId: string;
  plaintext: Uint8Array;
  chunkBytes?: number;
}

function assertBlobIdFormat(blobId: string): void {
  if (!BLOB_ID_PATTERN.test(blobId)) throw new SyncObjectError("bad_blob_id");
}

function blobContext(vaultId: string, blobId: string, index: number, count: number): { vaultId: string; objectId: string; version: string } {
  assertVault(vaultId);
  assertBlobIdFormat(blobId);
  return {
    vaultId,
    objectId: BLOB_OBJECT,
    version: count === 1 ? blobId : `${blobId}#${index}/${count}`,
  };
}

export async function encryptBlob(params: BlobParams): Promise<Uint8Array> {
  const chunks = splitChunks(params.plaintext, params.chunkBytes);
  const key = await frameKeyFor(params.vaultKey, params.vaultId);
  return encryptFrames(chunks, key, params.epoch, (index, count) =>
    blobContext(params.vaultId, params.blobId, index, count),
  );
}

export async function encryptBlobWithNoncesForTest(
  params: BlobParams,
  nonces: readonly Uint8Array[],
): Promise<Uint8Array> {
  const chunks = splitChunks(params.plaintext, params.chunkBytes);
  if (nonces.length !== chunks.length) throw new SyncObjectError("bad_test_nonces");
  const key = await frameKeyFor(params.vaultKey, params.vaultId);
  return encryptFrames(
    chunks,
    key,
    params.epoch,
    (index, count) => blobContext(params.vaultId, params.blobId, index, count),
    nonces,
  );
}

export async function decryptBlob(params: Omit<BlobParams, "plaintext"> & { container: Uint8Array }): Promise<Uint8Array> {
  const key = await frameKeyFor(params.vaultKey, params.vaultId);
  return decryptFrames(params.container, key, params.epoch, (index, count) =>
    blobContext(params.vaultId, params.blobId, index, count),
  );
}

export interface OpenBlobParams {
  /** Vault keys by epoch (the wrapping list), for the blob's own epoch. */
  keysByEpoch: ReadonlyMap<number, VaultKey>;
  epoch: number;
  vaultId: string;
  blobId: string;
  container: Uint8Array;
}

/**
 * Decrypt and verify a downloaded blob in one call, with the epoch-key pairing
 * structural: an unknown epoch is refused, and the HMAC is checked after
 * decryption with that same epoch's key.
 */
export async function openBlob(params: OpenBlobParams): Promise<Uint8Array> {
  if (!Number.isSafeInteger(params.epoch) || params.epoch < 1) throw new SyncObjectError("bad_epoch");
  const vaultKey = params.keysByEpoch.get(params.epoch);
  if (!vaultKey) throw new SyncObjectError("unknown_epoch");
  const plaintext = await decryptBlob({
    vaultKey,
    epoch: params.epoch,
    vaultId: params.vaultId,
    blobId: params.blobId,
    container: params.container,
  });
  await assertBlobId(params.blobId, vaultKey, params.vaultId, plaintext, params.epoch);
  return plaintext;
}

// --- keyed blob ids ------------------------------------------------------

/** Keyed blob id key: HKDF(vault key, salt = vault id, info = blob-id v1). */
export async function deriveBlobIdKey(vaultKey: VaultKey, vaultId: string): Promise<CryptoKey> {
  assertVault(vaultId);
  if (!isCryptoKey(vaultKey)) assertBytes(vaultKey, 32, "vault key");
  return subtle().deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: bs(textEncoder.encode(vaultId)),
      info: bs(textEncoder.encode(BLOB_ID_CONTEXT)),
    },
    isCryptoKey(vaultKey) ? vaultKey : await subtle().importKey("raw", bs(vaultKey), "HKDF", false, ["deriveKey"]),
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

/** Blob id key from a vault key held as a non-extractable HKDF base key. */
export async function deriveBlobIdKeyFromBaseKey(vaultKey: CryptoKey, vaultId: string): Promise<CryptoKey> {
  assertVault(vaultId);
  return subtle().deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: bs(textEncoder.encode(vaultId)),
      info: bs(textEncoder.encode(BLOB_ID_CONTEXT)),
    },
    vaultKey,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

/** `computeBlobId` from a vault key held as a non-extractable HKDF base key. */
export async function computeBlobIdFromBaseKey(vaultKey: CryptoKey, vaultId: string, plaintext: Uint8Array): Promise<string> {
  const key = await deriveBlobIdKeyFromBaseKey(vaultKey, vaultId);
  const mac = new Uint8Array(await subtle().sign("HMAC", key, bs(plaintext)));
  return `b${toBase64Url(mac)}`;
}

/** Encrypt one blob chunk with the same AAD as `encryptBlob` (E9 streaming). */
export async function encryptBlobFrame(params: {
  vaultKey: VaultKey;
  epoch: number;
  vaultId: string;
  blobId: string;
  index: number;
  count: number;
  plaintext: Uint8Array;
}): Promise<Uint8Array> {
  if (!Number.isSafeInteger(params.index) || params.index < 0 || params.index >= params.count) {
    throw new SyncObjectError("bad_chunk_index");
  }
  const key = await frameKeyFor(params.vaultKey, params.vaultId);
  return encryptFrame(key, params.epoch, blobContext(params.vaultId, params.blobId, params.index, params.count), params.plaintext);
}

/** Decrypt one blob chunk with the same AAD as `encryptBlob` (E9 streaming). */
export async function decryptBlobFrame(params: {
  vaultKey: VaultKey;
  epoch: number;
  vaultId: string;
  blobId: string;
  index: number;
  count: number;
  frame: Uint8Array;
}): Promise<Uint8Array> {
  if (!Number.isSafeInteger(params.index) || params.index < 0 || params.index >= params.count) {
    throw new SyncObjectError("bad_chunk_index");
  }
  const key = await frameKeyFor(params.vaultKey, params.vaultId);
  return decryptFrame(key, params.epoch, blobContext(params.vaultId, params.blobId, params.index, params.count), params.frame);
}

/** `"b" + base64url(HMAC-SHA256(Kid, plaintext))`, unpadded. */
export async function computeBlobId(vaultKey: VaultKey, vaultId: string, plaintext: Uint8Array): Promise<string> {
  const key = await deriveBlobIdKey(vaultKey, vaultId);
  const mac = new Uint8Array(await subtle().sign("HMAC", key, bs(plaintext)));
  return `b${toBase64Url(mac)}`;
}

/** Recompute after download; a mismatch is as bad as tampering. */
export async function assertBlobId(
  expected: string,
  vaultKey: VaultKey,
  vaultId: string,
  plaintext: Uint8Array,
  epoch: number,
): Promise<void> {
  // The epoch is explicit so the caller must pass that epoch's vault key; a
  // wrong pairing is a wiring bug, and the HMAC catches a wrong key/plaintext.
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new SyncObjectError("bad_epoch");
  if (!isCryptoKey(vaultKey)) assertBytes(vaultKey, 32, "vault key");
  const actual = await computeBlobId(vaultKey, vaultId, plaintext);
  if (actual !== expected) throw new SyncObjectError("blob_id_mismatch");
}

/** Content hash used by the manifest and History: SHA-256 lowercase hex. */
export async function contentHash(plaintext: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await subtle().digest("SHA-256", bs(plaintext))));
}

/** A random 16-byte clientCommitId (idempotent retries, spec §5). */
export function newClientCommitId(): string {
  return toBase64Url(randomBytes(16));
}
