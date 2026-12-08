/** Log verification (`spec/sync-manifest` §4): seq, prev chain, rollback. */
import { assertCommitPrev } from "@gumply/sync-crypto";
import { EngineError, type StoredHead } from "./types.js";

export interface VerifyCommitParams {
  seq: number;
  prev: string | null;
  stored: StoredHead | null;
}

/** A commit must extend the stored head; a lower/equal seq or a bad prev is log_fork. */
export async function verifyCommit(params: VerifyCommitParams): Promise<void> {
  if (!Number.isSafeInteger(params.seq) || params.seq < 1) throw new EngineError("bad_seq");
  try {
    await assertCommitPrev({
      seq: params.seq,
      prev: params.prev,
      stored: params.stored ? { seq: params.stored.seq, hash: params.stored.frameHash } : null,
    });
  } catch {
    throw new EngineError("log_fork");
  }
}

/** A server head below what this device already applied is a rollback. */
export function verifyHead(head: number, stored: StoredHead | null): void {
  if (!Number.isSafeInteger(head) || head < 0) throw new EngineError("bad_seq");
  if (stored && head < stored.seq) throw new EngineError("log_fork");
}

/** A snapshot below an already-applied seq is a rollback; the same or newer is fine. */
export function verifySnapshot(snapshotSeq: number, stored: StoredHead | null, snapshotPrev?: string | null): void {
  if (!Number.isSafeInteger(snapshotSeq) || snapshotSeq < 1) throw new EngineError("bad_seq");
  if (stored && snapshotSeq < stored.seq) throw new EngineError("log_fork");
  // A same-seq snapshot must belong to the same log.
  if (stored && snapshotSeq === stored.seq && snapshotPrev !== undefined && snapshotPrev !== stored.frameHash) {
    throw new EngineError("log_fork");
  }
}
