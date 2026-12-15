/** E2 engine types (`spec/sync-manifest` §4, §7.1, §9). Pure data; no vault I/O. */
import { keptStamp, type LiveStamp } from "./live/live-stamp.js";
import { keptCopyOrigin, type CopyOrigin } from "./copy-origin.js";

export type FileKind = "page" | "board" | "base" | "ink" | "settings" | "obsidian" | "file";

export interface ManifestEntry {
  fileId: string;
  /** Manifest path: vault-relative, `/`-separated, NFC. */
  path: string;
  kind: FileKind;
  /** SHA-256 lowercase hex of the plaintext. */
  hash: string;
  size: number;
  blobId: string;
  /** Blob's vault-key epoch. */
  epoch: number;
  /** #2cfkvgw7: a page's put from a live room names its room state (`LiveStamp`, read with `readStamp`). */
  live?: object;
  /** #sedjmvjg: conflict-copy origin (`CopyOrigin` v1); older copies have none. */
  copy?: CopyOrigin;
}

export interface Manifest {
  files: Map<string, ManifestEntry>;
  /** Empty plain folders (dirs implied by files are not listed). */
  folders: Set<string>;
}

export type Change =
  | {
      op: "put";
      fileId: string;
      path: string;
      kind: FileKind;
      hash: string;
      size: number;
      blobId: string;
      epoch: number;
      base: string | null;
      /** New-id put only: the file id whose Trash delete this put undoes. */
      revives?: string;
      /** #2cfkvgw7: a page committed from a live room, as that room's state (older versions ignore it). */
      live?: LiveStamp;
      /** #sedjmvjg: conflict-copy origin (`CopyOrigin` v1); older clients ignore it. */
      copy?: CopyOrigin;
    }
  | { op: "move"; fileId: string; path: string }
  | { op: "remove"; fileId: string }
  | { op: "dir"; path: string }
  | { op: "rmdir"; path: string };

export type IntentKind = "edit" | "rename" | "initial" | "link" | "restore" | "empty-trash" | "rotate";

export interface CommitIntent {
  kind: IntentKind;
  fileId?: string;
  /** Part i of n when a round is split; absent for a single commit. */
  part?: [number, number];
}

export interface CommitAuthor {
  account: string;
  device: string;
  deviceName: string;
}

export interface CommitPlaintext {
  v: 1;
  /** base64url SHA-256 of the previous commit frame, null only at seq 1. */
  prev: string | null;
  author: CommitAuthor;
  /** Informational only; never decides anything. */
  at: string;
  intent: CommitIntent;
  changes: Change[];
}

export interface SnapshotDocument {
  v: 1;
  seq: number;
  /** The commit hash chain at this seq. */
  prev: string | null;
  files: ManifestEntry[];
  folders: string[];
}

export interface StoredHead {
  seq: number;
  frameHash: string;
}

export class EngineError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "EngineError";
  }
}

/** Manifest paths are NFC; the disk may use NFD. */
export function manifestPath(path: string): string {
  if (typeof path !== "string" || path.length === 0) throw new EngineError("bad_path");
  if (path.startsWith("/") || path.includes("\\") || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new EngineError("bad_path");
  }
  return path.normalize("NFC");
}

/**
 * The observed local-disk spelling. Linux/Windows are usually NFC and macOS
 * NFD; store it exactly as seen so E5 never writes a duplicate name.
 */
export function localPath(path: string): string {
  if (typeof path !== "string" || path.length === 0) throw new EngineError("bad_path");
  if (path.startsWith("/") || path.includes("\\") || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new EngineError("bad_path");
  }
  return path;
}

export function emptyManifest(): Manifest {
  return { files: new Map(), folders: new Set() };
}

export function cloneManifest(manifest: Manifest): Manifest {
  return {
    files: new Map([...manifest.files].map(([id, entry]) => [id, { ...entry }])),
    folders: new Set(manifest.folders),
  };
}

export function entryFromPut(change: Extract<Change, { op: "put" }>): ManifestEntry {
  return {
    fileId: change.fileId,
    path: manifestPath(change.path),
    kind: change.kind,
    hash: change.hash,
    size: change.size,
    blobId: change.blobId,
    epoch: change.epoch,
    ...live(change.live),
    ...(keptCopyOrigin(change.copy) ? { copy: keptCopyOrigin(change.copy)! } : {}),
  };
}

/** The put's `live` field, if it is one to keep. */
function live(value: unknown): { live?: object } {
  const kept = keptStamp(value);
  return kept ? { live: kept } : {};
}
