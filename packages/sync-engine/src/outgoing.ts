/**
 * Turns E2 upload decisions into server writes (`spec/sync-manifest` §3.3–§5).
 * The outbox is written before the first POST and retried with the same frame
 * and `clientCommitId`; snapshots compact the log.
 */
import type { VaultKey } from "@gumply/sync-crypto";
import { createReadStream } from "./platform-fs.js";
import { open, stat } from "./platform-fs.js";
import { Readable } from "./platform-stream.js";
import { CHUNK_BYTES, computeBlobId, encryptBlob, encryptBlobFrame, encryptCommit, encryptSnapshot, frameHash } from "@gumply/sync-crypto";
import { EngineError, type Change, type CommitIntent, type CommitPlaintext, type Manifest } from "./types.js";
import { buildCommit, addsBlobs, splitCommitChanges, plaintextBytes, MAX_COMMIT_PLAINTEXT_BYTES } from "./commit.js";
import { encodeSnapshot, snapshotOf } from "./manifest.js";
import { resolveNameClashes, type Rename } from "./names.js";
import { newClientCommitId, saveOutbox, loadOutbox, clearOutbox, type OutboxEntry } from "./outbox.js";
import { platform } from "./platform.js";
import type { Remote } from "./remote.js";
import { base64ToBytes, bytesToBase64, concatBytes } from "./encoding.js";

export const MAX_BLOB_BYTES = 100 * 1024 * 1024;
export const STREAM_BLOB_BYTES = 8 * 1024 * 1024;
const FRAME_OVERHEAD = 33;
export const SNAPSHOT_EVERY_COMMITS = 500;
export const SNAPSHOT_EVERY_BYTES = 4 * 1024 * 1024;

export interface UploadRoundParams {
  remote: Remote;
  vaultId: string;
  /** The current vault-key epoch; older blob epochs are re-encrypted on upload. */
  epoch: number;
  vaultKey: VaultKey;
  seq: number;
  prev: string | null;
  author: CommitPlaintext["author"];
  intent: CommitIntent;
  changes: readonly Change[];
  outboxFile: string;
  readBlob(change: Extract<Change, { op: "put" }>): Promise<Uint8Array>;
  /** Files above STREAM_BLOB_BYTES are read twice from disk and streamed. */
  blobFile?(change: Extract<Change, { op: "put" }>): { path: string; size: number } | null;
  /** Folded manifest path -> file id; required so §6.3 cannot be skipped. */
  existingPaths: ReadonlyMap<string, string>;
  now?: () => Date;
  maxCommitBytes?: number;
  maxBlobBytes?: number;
  sleep?: (ms: number) => Promise<void>;
  retries?: number;
  log?: (event: string) => void;
  /** W-8: stop between upload commits; the outbox keeps the next one. */
  shouldStop?: () => boolean;
  onProgress?: (bytesDone: number, bytesTotal: number) => void;
}

export interface UploadRoundResult {
  seq: number;
  prev: string | null;
  commits: number;
  uploadedBlobs: number;
  tooLarge: string[];
  /** Local file moves the caller must perform before/after the POST. */
  renamed: Rename[];
  /** A crash-left commit was accepted; E7 must re-pull and re-decide. */
  drained?: boolean;
  /** Plaintext bytes of the commits this call built (snapshot threshold). */
  plaintextBytes: number;
  /** The changes actually sealed, in commit order (over-cap/re-epoched puts excluded/rewritten). */
  committedChanges: Change[];
  /** W-8: shouldStop fired between parts. */
  stopped?: boolean;
  /** Files that changed while being read; they wait for the next round. */
  changed: string[];
}

function codeOf(error: unknown): string | null {
  return error instanceof Error && "code" in error ? ((error as { code?: string }).code ?? null) : null;
}
function statusOf(error: unknown): number | null {
  return error instanceof Error && "status" in error ? ((error as { status?: number }).status ?? null) : null;
}

export async function uploadRound(params: UploadRoundParams): Promise<UploadRoundResult> {
  const sleep = params.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const maxBlobBytes = params.maxBlobBytes ?? MAX_BLOB_BYTES;
  const maxCommitBytes = params.maxCommitBytes ?? MAX_COMMIT_PLAINTEXT_BYTES;
  const retries = params.retries ?? 3;
  const now = params.now ?? (() => new Date());
  const tooLarge: string[] = [];
  const changed: string[] = [];
  let plaintextBytes = 0;
  const committedChanges: Change[] = [];
  let seq = params.seq;
  let prev = params.prev;

  const sendEntry = async (entry: OutboxEntry, frame: Uint8Array): Promise<"accepted" | "stale"> => {
    let attempt = 0;
    for (;;) {
      try {
        await params.remote.postCommit(params.vaultId, {
          seq: entry.seq,
          epoch: entry.epoch,
          clientCommitId: entry.clientCommitId,
          addsBlobs: entry.blobIds,
          frame,
        });
        return "accepted";
      } catch (error) {
        const code = codeOf(error);
        const status = statusOf(error);
        if (status === 503 && attempt < retries) {
          attempt += 1;
          await sleep(Math.min(5_000, 100 * 2 ** attempt));
          continue;
        }
        if (status === 409 && (code === "stale" || code === "missing_blob")) {
          // A missing blob means this pending frame can never be accepted (its
          // blob was GC'd or the epoch moved); drop it and let the round re-decide.
          await clearOutbox(params.outboxFile);
          return "stale";
        }
        if (status === 410) {
          await clearOutbox(params.outboxFile);
          throw new EngineError("pruned");
        }
        if (status === 409 && (code === "stale_epoch" || code === "epoch_exhausted")) {
          await clearOutbox(params.outboxFile);
          throw new EngineError(code);
        }
        throw error;
      }
    }
  };

  // Drain a crash-left outbox first: its old changes must not be replaced by
  // this round's changes, nor the other way round.
  const pending = await loadOutbox(params.outboxFile, params.log);
  if (pending) {
    const frame = base64ToBytes(pending.frame);
    const outcome = await sendEntry(pending, frame);
    if (outcome === "accepted" && pending.seq >= params.seq) {
      // The caller's manifest did not include this commit: adopt it, then make
      // E7 re-pull and re-decide instead of building against a stale base.
      seq = pending.seq + 1;
      prev = await frameHash(frame);
      return { seq, prev, commits: 0, uploadedBlobs: 0, tooLarge, renamed: [], drained: true, plaintextBytes, committedChanges, changed: [] };
    }
    // An older pending entry that is accepted now means the caller is ahead;
    // keep its seq/prev and never rewind them.
  }

  const bytesTotal = params.changes.reduce((total, change) => total + (change.op === "put" ? change.size : 0), 0);
  let bytesDone = 0;
  params.onProgress?.(0, bytesTotal);
  const progress = (change: Change) => {
    bytesDone += change.op === "put" ? change.size : 0;
    params.onProgress?.(bytesDone, bytesTotal);
  };

  const large = params.changes.filter((change) => change.op === "put" && change.size > STREAM_BLOB_BYTES);
  const small = params.changes.filter((change) => change.op !== "put" || change.size <= STREAM_BLOB_BYTES);
  if (large.length > 0 && small.length > 0) {
    const first = await uploadRound({ ...params, changes: small, onProgress: undefined });
    if (first.stopped || first.drained) return first;
    if (params.shouldStop?.()) return { ...first, stopped: true };
    const second = await uploadRound({ ...params, changes: large, seq: first.seq, prev: first.prev, onProgress: undefined });
    for (const change of small) progress(change);
    for (const change of large) progress(change);
    return {
      seq: second.seq,
      prev: second.prev,
      commits: first.commits + second.commits,
      uploadedBlobs: first.uploadedBlobs + second.uploadedBlobs,
      tooLarge: [...first.tooLarge, ...second.tooLarge],
      renamed: [...first.renamed, ...second.renamed],
      plaintextBytes: first.plaintextBytes + second.plaintextBytes,
      committedChanges: [...first.committedChanges, ...second.committedChanges],
      changed: [...first.changed, ...second.changed],
      ...(second.stopped ? { stopped: true } : {}),
      drained: second.drained ? true : undefined,
    };
  }

  const named = resolveNameClashes(params.changes, params.existingPaths, params.author.deviceName, now());
  const changes: Change[] = [];

  const readChunks = async function* (path: string, size: number, chunkBytes: number) {
    const handle = await open(path, "r");
    try {
      let offset = 0;
      while (offset < size) {
        const want = Math.min(chunkBytes, size - offset);
        const buffer = new Uint8Array(want);
        const { bytesRead } = await handle.read(buffer, 0, want, offset);
        if (bytesRead !== want) throw new EngineError("scan_changed");
        offset += want;
        yield new Uint8Array(buffer.subarray(0, bytesRead));
      }
    } finally {
      await handle.close();
    }
  };

  const uploadStreamed = async (change: Extract<Change, { op: "put" }>, file: { path: string; size: number }): Promise<Change> => {
    if (!params.remote.putBlobStream) throw new EngineError("no_streams");
    const count = Math.max(1, Math.ceil(file.size / CHUNK_BYTES));
    const hasher = await platform().blobIdHasher(params.vaultKey, params.vaultId);
    let seen = 0;
    for await (const chunk of readChunks(file.path, file.size, 1024 * 1024)) {
      seen += chunk.length;
      hasher.update(chunk);
    }
    if (seen !== file.size || hasher.digest() !== change.blobId) throw new EngineError("scan_changed");

    let index = 0;
    let secondSeen = 0;
    const second = await platform().blobIdHasher(params.vaultKey, params.vaultId);
    const container = Readable.from(
      (async function* () {
        yield new Uint8Array([1, (count >>> 24) & 255, (count >>> 16) & 255, (count >>> 8) & 255, count & 255]);
        for await (const chunk of readChunks(file.path, file.size, CHUNK_BYTES)) {
          secondSeen += chunk.length;
          if (secondSeen > file.size) throw new EngineError("scan_changed");
          second.update(chunk);
          if (secondSeen === file.size) {
            const current = await stat(file.path).catch(() => null);
            if (!current || current.size !== file.size || second.digest() !== change.blobId) {
              throw new EngineError("scan_changed");
            }
          }
          const frame = await encryptBlobFrame({
            vaultKey: params.vaultKey,
            epoch: change.epoch,
            vaultId: params.vaultId,
            blobId: change.blobId,
            index,
            count,
            plaintext: chunk,
          });
          index += 1;
          yield concatBytes([new Uint8Array([(frame.length >>> 24) & 255, (frame.length >>> 16) & 255, (frame.length >>> 8) & 255, frame.length & 255]), frame]);
        }
        if (secondSeen !== file.size) throw new EngineError("scan_changed");
      })(),
    );
    const length = 5 + count * 4 + file.size + count * FRAME_OVERHEAD;
    try {
      await params.remote.putBlobStream(params.vaultId, change.blobId, change.epoch, container, length);
    } catch (error) {
      const cause = (error as { cause?: unknown }).cause;
      if ((error as Error)?.message === "scan_changed" || (cause as Error)?.message === "scan_changed") {
        throw new EngineError("scan_changed");
      }
      throw error;
    }
    return change;
  };

  const uploadOne = async (change: Extract<Change, { op: "put" }>, bytes: Uint8Array): Promise<Change | null> => {
    let current = change;
    if (await params.remote.headBlob(params.vaultId, current.blobId)) return current;
    if (current.epoch !== params.epoch) {
      const blobId = await computeBlobId(params.vaultKey, params.vaultId, bytes);
      current = { ...current, blobId, epoch: params.epoch };
    }
    const container = await encryptBlob({
      vaultKey: params.vaultKey,
      epoch: current.epoch,
      vaultId: params.vaultId,
      blobId: current.blobId,
      plaintext: bytes,
    });
    await params.remote.putBlob(params.vaultId, current.blobId, current.epoch, container);
    return current;
  };

  for (const change of named.changes) {
    if (change.op !== "put") {
      changes.push(change);
      continue;
    }
    const file = change.size > STREAM_BLOB_BYTES && change.epoch === params.epoch ? params.blobFile?.(change) ?? null : null;
    if (file && params.remote.putBlobStream) {
      if (await params.remote.headBlob(params.vaultId, change.blobId)) {
        changes.push(change);
        progress(change);
        continue;
      }
      try {
        const uploaded = await uploadStreamed(change, file);
        changes.push(uploaded);
        progress(uploaded);
      } catch (error) {
        if (codeOf(error) === "scan_changed" || (error as Error)?.message === "scan_changed") {
          changed.push(change.path);
          continue;
        }
        throw error;
      }
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await params.readBlob(change);
    } catch (error) {
      if (codeOf(error) === "scan_changed" || (error as Error)?.message === "scan_changed") {
        changed.push(change.path);
        continue;
      }
      throw error;
    }
    if (bytes.length > maxBlobBytes) {
      tooLarge.push(change.path);
      continue;
    }
    const uploaded = await uploadOne(change, bytes);
    if (uploaded) {
      changes.push(uploaded);
      progress(uploaded);
    }
  }
  if (changes.length === 0) {
    return { seq, prev, commits: 0, uploadedBlobs: 0, tooLarge, renamed: named.renamed, plaintextBytes, committedChanges, changed };
  }

  const parts = splitCommitChanges(changes, maxCommitBytes);
  let uploadedBlobs = 0;
  let committedParts = 0;
  let stopped = false;
  for (let index = 0; index < parts.length; index += 1) {
    if (params.shouldStop?.()) { stopped = true; break; }
    const intent: CommitIntent = { ...params.intent };
    if (parts.length > 1) intent.part = [index + 1, parts.length];
    const commit = buildCommit({
      seq,
      prev,
      author: params.author,
      at: now().toISOString(),
      intent,
      changes: parts[index]!.changes,
    });
    const plaintext = new TextEncoder().encode(JSON.stringify(commit));
    const frame = await encryptCommit({
      vaultKey: params.vaultKey,
      epoch: params.epoch,
      vaultId: params.vaultId,
      seq,
      plaintext,
    });
    const entry: OutboxEntry = {
      seq,
      epoch: params.epoch,
      clientCommitId: newClientCommitId(),
      plaintext: bytesToBase64(plaintext),
      frame: bytesToBase64(frame),
      blobIds: addsBlobs(parts[index]!.changes),
    };
    await saveOutbox(params.outboxFile, entry);

    let attempt = 0;
    for (;;) {
      try {
        await params.remote.postCommit(params.vaultId, {
          seq,
          epoch: params.epoch,
          clientCommitId: entry.clientCommitId,
          addsBlobs: entry.blobIds,
          frame,
        });
        committedParts += 1;
        params.onProgress?.(committedParts, parts.length);
        break;
      } catch (error) {
        const code = codeOf(error);
        const status = statusOf(error);
        if (status === 503 && attempt < retries) {
          attempt += 1;
          await sleep(Math.min(5_000, 100 * 2 ** attempt));
          continue;
        }
        if (status === 409 && code === "missing_blob" && attempt < retries) {
          attempt += 1;
          for (const change of parts[index]!.changes) {
            if (change.op !== "put" || !entry.blobIds.includes(change.blobId)) continue;
            const bytes = await params.readBlob(change);
            if (change.epoch !== params.epoch) {
              await clearOutbox(params.outboxFile);
              throw new EngineError("stale_epoch");
            }
            const container = await encryptBlob({
              vaultKey: params.vaultKey,
              epoch: change.epoch,
              vaultId: params.vaultId,
              blobId: change.blobId,
              plaintext: bytes,
            });
            await params.remote.putBlob(params.vaultId, change.blobId, change.epoch, container);
          }
          continue;
        }
        if (status === 409 && code === "stale") {
          await clearOutbox(params.outboxFile);
          throw new EngineError("stale");
        }
        if (status === 410) {
          await clearOutbox(params.outboxFile);
          throw new EngineError("pruned");
        }
        if (status === 409 && (code === "stale_epoch" || code === "epoch_exhausted")) {
          await clearOutbox(params.outboxFile);
          throw new EngineError(code);
        }
        throw error;
      }
    }
    await clearOutbox(params.outboxFile);
    committedChanges.push(...parts[index]!.changes);
    prev = await frameHash(frame);
    seq += 1;
    uploadedBlobs += entry.blobIds.length;
    plaintextBytes += plaintext.length;
  }
  return { seq, prev, commits: committedParts, uploadedBlobs, tooLarge, renamed: named.renamed, plaintextBytes, committedChanges, changed, ...(stopped ? { stopped: true } : {}) };
}

export interface SnapshotParamsIn {
  remote: Remote;
  vaultId: string;
  epoch: number;
  vaultKey: VaultKey;
  manifest: Manifest;
  seq: number;
  prev: string | null;
  commitsSinceSnapshot: number;
  commitBytesSinceSnapshot: number;
  maxCommits?: number;
  maxBytes?: number;
}

/** Write a snapshot when the thresholds are met; returns whether one was written. */
export async function maybeWriteSnapshot(params: SnapshotParamsIn): Promise<boolean> {
  const maxCommits = params.maxCommits ?? SNAPSHOT_EVERY_COMMITS;
  const maxBytes = params.maxBytes ?? SNAPSHOT_EVERY_BYTES;
  if (params.commitsSinceSnapshot < maxCommits && params.commitBytesSinceSnapshot < maxBytes) return false;
  const latest = await params.remote.latestSnapshot(params.vaultId);
  if (latest && latest.seq >= params.seq) return false;
  const document = snapshotOf(params.manifest, params.seq, params.prev);
  const plaintext = encodeSnapshot(document);
  const container = await encryptSnapshot({
    vaultKey: params.vaultKey,
    epoch: params.epoch,
    vaultId: params.vaultId,
    seq: params.seq,
    plaintext,
  });
  const liveBlobs = [...new Set([...params.manifest.files.values()].map((entry) => entry.blobId))];
  await params.remote.putSnapshot(params.vaultId, params.seq, params.epoch, liveBlobs, container);
  return true;
}

export { plaintextBytes };
