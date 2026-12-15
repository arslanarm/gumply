/** Manifest fold: commits, snapshots (`spec/sync-manifest` §4, §4.1). Pure. */
import { deflateSync, inflateSync } from "./platform-zlib.js";
import {
  EngineError,
  cloneManifest,
  entryFromPut,
  manifestPath,
  type CommitPlaintext,
  type Manifest,
  type ManifestEntry,
  type SnapshotDocument,
} from "./types.js";
import { utf8Decode, utf8Encode } from "./encoding.js";
import { keptCopyOrigin } from "./copy-origin.js";

/** Apply one commit's changes to a manifest (returns a new manifest). */
export function applyCommit(manifest: Manifest, commit: CommitPlaintext): Manifest {
  if (!commit || commit.v !== 1) throw new EngineError("bad_commit");
  const next = cloneManifest(manifest);
  for (const change of commit.changes) {
    switch (change.op) {
      case "put": {
        // A put with a different path is also a move.
        next.files.set(change.fileId, entryFromPut(change));
        break;
      }
      case "move": {
        const current = next.files.get(change.fileId);
        if (!current) throw new EngineError("unknown_file");
        next.files.set(change.fileId, { ...current, path: manifestPath(change.path) });
        break;
      }
      case "remove": {
        // Idempotent: one buggy commit must not stop every device's fold.
        next.files.delete(change.fileId);
        break;
      }
      case "dir": {
        next.folders.add(manifestPath(change.path));
        break;
      }
      case "rmdir": {
        const path = manifestPath(change.path);
        if (!next.folders.delete(path)) throw new EngineError("unknown_folder");
        break;
      }
    }
  }
  return next;
}

/** Fold commits in seq order. */
export function foldCommits(manifest: Manifest, commits: readonly CommitPlaintext[]): Manifest {
  let result = manifest;
  for (const commit of commits) result = applyCommit(result, commit);
  return result;
}

/** Snapshot plaintext: JSON then deflate (spec §4.1). */
export function encodeSnapshot(snapshot: SnapshotDocument): Uint8Array {
  if (!snapshot || snapshot.v !== 1) throw new EngineError("bad_snapshot");
  return deflateSync(utf8Encode(JSON.stringify(snapshot)));
}

export function decodeSnapshot(compressed: Uint8Array): SnapshotDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(inflateSync(compressed)));
  } catch {
    throw new EngineError("bad_snapshot");
  }
  if (!parsed || typeof parsed !== "object") throw new EngineError("bad_snapshot");
  const snapshot = parsed as Partial<SnapshotDocument>;
  if (snapshot.v !== 1 || !Number.isSafeInteger(snapshot.seq) || (snapshot.seq as number) < 1) {
    throw new EngineError("bad_snapshot");
  }
  if (snapshot.prev !== null && typeof snapshot.prev !== "string") throw new EngineError("bad_snapshot");
  if (!Array.isArray(snapshot.files) || !Array.isArray(snapshot.folders)) throw new EngineError("bad_snapshot");
  const files = snapshot.files.map((entry) => normaliseEntry(entry));
  const folders = snapshot.folders.map((path) => manifestPath(path));
  return { v: 1, seq: snapshot.seq as number, prev: snapshot.prev as string | null, files, folders };
}

function normaliseEntry(value: unknown): ManifestEntry {
  if (!value || typeof value !== "object") throw new EngineError("bad_snapshot");
  const entry = value as Partial<ManifestEntry>;
  if (
    typeof entry.fileId !== "string" ||
    typeof entry.path !== "string" ||
    typeof entry.kind !== "string" ||
    typeof entry.hash !== "string" ||
    typeof entry.blobId !== "string" ||
    !Number.isSafeInteger(entry.size) ||
    !Number.isSafeInteger(entry.epoch)
  ) {
    throw new EngineError("bad_snapshot");
  }
  return {
    fileId: entry.fileId,
    path: manifestPath(entry.path),
    kind: entry.kind as ManifestEntry["kind"],
    hash: entry.hash,
    size: entry.size as number,
    blobId: entry.blobId,
    epoch: entry.epoch as number,
    ...(keptCopyOrigin(entry.copy) ? { copy: keptCopyOrigin(entry.copy)! } : {}),
  };
}

/** Build the manifest a snapshot describes. */
export function manifestFromSnapshot(snapshot: SnapshotDocument): Manifest {
  const files = new Map<string, ManifestEntry>();
  for (const entry of snapshot.files) files.set(entry.fileId, { ...entry });
  return { files, folders: new Set(snapshot.folders.map((path) => manifestPath(path))) };
}

/** Snapshot the manifest at a seq (the caller encrypts the bytes with E1). */
export function snapshotOf(manifest: Manifest, seq: number, prev: string | null): SnapshotDocument {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new EngineError("bad_seq");
  return {
    v: 1,
    seq,
    prev,
    files: [...manifest.files.values()].map((entry) => ({ ...entry, path: manifestPath(entry.path) })),
    folders: [...manifest.folders].map((path) => manifestPath(path)).sort(),
  };
}
