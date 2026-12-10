/** Outgoing commit building (`spec/sync-manifest` §3.3, §4, §5). Pure. */
import { EngineError, type Change, type CommitAuthor, type CommitIntent, type CommitPlaintext } from "./types.js";
import { utf8Length } from "./encoding.js";

export const MAX_COMMIT_PLAINTEXT_BYTES = 4 * 1024 * 1024;

export interface BuildCommitParams {
  seq: number;
  prev: string | null;
  author: CommitAuthor;
  at: string;
  intent: CommitIntent;
  changes: readonly Change[];
}

/** Validate and build one commit plaintext. */
export function buildCommit(params: BuildCommitParams): CommitPlaintext {
  if (!Number.isSafeInteger(params.seq) || params.seq < 1) throw new EngineError("bad_seq");
  if (params.seq === 1 && params.prev !== null) throw new EngineError("bad_prev");
  if (params.seq > 1 && (params.prev === null || params.prev.length === 0)) throw new EngineError("bad_prev");
  if (!params.author?.account || !params.author.device) throw new EngineError("bad_author");
  if (!Number.isFinite(Date.parse(params.at))) throw new EngineError("bad_time");
  if (!params.changes.length) throw new EngineError("empty_commit");
  const commit: CommitPlaintext = {
    v: 1,
    prev: params.prev,
    author: { ...params.author },
    at: params.at,
    intent: { ...params.intent },
    changes: params.changes.map((change) => ({ ...change })),
  };
  if (plaintextBytes(commit) > MAX_COMMIT_PLAINTEXT_BYTES) throw new EngineError("commit_too_large");
  return commit;
}

export function plaintextBytes(commit: CommitPlaintext): number {
  return utf8Length(JSON.stringify(commit));
}

/** Every blob id referenced by a put in this commit, new or reused, in order. */
export function addsBlobs(changes: readonly Change[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const change of changes) {
    if (change.op !== "put") continue;
    if (!seen.has(change.blobId)) {
      seen.add(change.blobId);
      ids.push(change.blobId);
    }
  }
  return ids;
}

export interface CommitPart {
  changes: Change[];
}

/**
 * Split changes at file boundaries into parts whose commit plaintext stays
 * within the cap. The caller encrypts each part in order (each next commit's
 * seq/prev comes from the previous frame) and sets intent.part.
 */
export function splitCommitChanges(
  changes: readonly Change[],
  maxBytes = MAX_COMMIT_PLAINTEXT_BYTES,
): CommitPart[] {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new EngineError("bad_part_size");
  if (!changes.length) throw new EngineError("empty_commit");
  const parts: CommitPart[] = [];
  let current: Change[] = [];
  let currentBytes = 512; // envelope/author/intent overhead

  for (const change of changes) {
    const changeBytes = utf8Length(JSON.stringify(change)) + 1;
    if (changeBytes + 512 > maxBytes) throw new EngineError("change_too_large");
    if (current.length > 0 && currentBytes + changeBytes > maxBytes) {
      parts.push({ changes: current });
      current = [];
      currentBytes = 512;
    }
    current.push(change);
    currentBytes += changeBytes;
  }
  if (current.length > 0) parts.push({ changes: current });
  return parts;
}
