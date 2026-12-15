/** The per-binding local index and base cache (`spec/sync-manifest` §9). */
import { createHash } from "./platform-crypto.js";
import { readFile, readdir, rm } from "./platform-fs.js";
import { atomicWrite } from "./fs-retry.js";
import { join } from "./platform-path.js";
import { EngineError, localPath, manifestPath, type FileKind, type ManifestEntry, type StoredHead } from "./types.js";
import { keptCopyOrigin, type CopyOrigin } from "./copy-origin.js";
import { keptStamp } from "./live/live-stamp.js";

export interface IndexRow {
  fileId: string;
  /** B's base path (manifest spelling, NFC). */
  path: string;
  /** Local-disk spelling as observed (NFC on Linux/Windows, NFD on macOS). */
  localPath: string;
  kind: FileKind;
  /** B: last agreed hash, or null for a new file. */
  base: string | null;
  blobId: string;
  /** Blob's vault-key epoch. */
  epoch: number;
  /** A Trash row whose bytes could not be recreated yet (E7e). */
  phantom?: boolean;
  /** Last scan: size, mtime and hash, so an unchanged file need not be re-read. */
  scanSize?: number;
  scanMtimeMs?: number;
  scanCtimeMs?: number;
  scanIno?: number;
  scanHash?: string;
  /** When those bytes were hashed (for the racy-stat window). */
  scanAt?: number;
  /** #sedjmvjg: conflict-copy origin (`CopyOrigin` v1); absent on older copies. */
  copy?: CopyOrigin;
}

/**
 * A server change this device has read but not handled, because a live session held the page
 * (or its path) during the round. `head` is already past the commit, and the row's `base` must
 * stay the version this device last agreed on, so the server's version is kept here.
 */
export interface DeferredChange {
  fileId: string;
  /** The server's version, or null when the id was removed there. */
  entry: ManifestEntry | null;
  /** Who made it: names a conflict copy and the brake's list. */
  device?: string;
  account?: string;
  /** Read on the long-absent path (§7.2), so it may not be merged later either. */
  longAbsent?: boolean;
}

export interface LocalIndexData {
  v: 1;
  head: StoredHead | null;
  rows: IndexRow[];
  deferred?: DeferredChange[];
  /** The manifest's empty folders (base state, §6.1). */
  folders?: string[];
}

export function emptyIndex(): LocalIndexData {
  return { v: 1, head: null, rows: [], folders: [] };
}

function validRow(value: unknown): value is IndexRow {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<IndexRow>;
  return (
    typeof row.fileId === "string" &&
    typeof row.path === "string" &&
    typeof row.localPath === "string" &&
    typeof row.kind === "string" &&
    (row.base === null || typeof row.base === "string") &&
    typeof row.blobId === "string" &&
    Number.isSafeInteger(row.epoch) &&
    (row.scanSize === undefined || Number.isFinite(row.scanSize)) &&
    (row.scanMtimeMs === undefined || Number.isFinite(row.scanMtimeMs)) &&
    (row.scanCtimeMs === undefined || Number.isFinite(row.scanCtimeMs)) &&
    (row.scanIno === undefined || Number.isFinite(row.scanIno)) &&
    (row.scanHash === undefined || typeof row.scanHash === "string") &&
    (row.scanAt === undefined || Number.isFinite(row.scanAt))
  );
}

function parseDeferred(value: unknown): DeferredChange {
  const item = value as Partial<DeferredChange> | null;
  if (!item || typeof item !== "object" || typeof item.fileId !== "string" || item.entry === undefined) throw new EngineError("bad_index");
  const entry = item.entry;
  if (
    entry !== null &&
    (typeof entry !== "object" ||
      entry.fileId !== item.fileId ||
      typeof entry.path !== "string" ||
      typeof entry.kind !== "string" ||
      typeof entry.hash !== "string" ||
      typeof entry.blobId !== "string" ||
      !Number.isSafeInteger(entry.size) ||
      !Number.isSafeInteger(entry.epoch))
  ) {
    throw new EngineError("bad_index");
  }
  return {
    fileId: item.fileId,
    entry: entry && {
      fileId: entry.fileId,
      path: manifestPath(entry.path),
      kind: entry.kind,
      hash: entry.hash,
      size: entry.size,
      blobId: entry.blobId,
      epoch: entry.epoch,
      ...(keptStamp(entry.live) ? { live: keptStamp(entry.live) } : {}),
      ...(keptCopyOrigin(entry.copy) ? { copy: keptCopyOrigin(entry.copy)! } : {}),
    },
    ...(typeof item.device === "string" ? { device: item.device } : {}),
    ...(typeof item.account === "string" ? { account: item.account } : {}),
    ...(item.longAbsent === true ? { longAbsent: true } : {}),
  };
}

export function parseIndex(raw: unknown): LocalIndexData {
  if (!raw || typeof raw !== "object") throw new EngineError("bad_index");
  const data = raw as Partial<LocalIndexData>;
  if (data.v !== 1 || !Array.isArray(data.rows)) throw new EngineError("bad_index");
  const head = data.head;
  if (
    head !== null &&
    (typeof head !== "object" || !Number.isSafeInteger(head.seq) || typeof head.frameHash !== "string")
  ) {
    throw new EngineError("bad_index");
  }
  const rows = data.rows.map((row) => {
    if (!validRow(row)) throw new EngineError("bad_index");
    return {
      fileId: row.fileId,
      path: manifestPath(row.path),
      localPath: localPath(row.localPath),
      kind: row.kind,
      base: row.base,
      blobId: row.blobId,
      epoch: row.epoch,
      ...(row.phantom ? { phantom: true } : {}),
      ...(row.scanSize !== undefined ? { scanSize: row.scanSize } : {}),
      ...(row.scanMtimeMs !== undefined ? { scanMtimeMs: row.scanMtimeMs } : {}),
      ...(row.scanCtimeMs !== undefined ? { scanCtimeMs: row.scanCtimeMs } : {}),
      ...(row.scanIno !== undefined ? { scanIno: row.scanIno } : {}),
      ...(row.scanHash !== undefined ? { scanHash: row.scanHash } : {}),
      ...(row.scanAt !== undefined ? { scanAt: row.scanAt } : {}),
      ...(keptCopyOrigin(row.copy) ? { copy: keptCopyOrigin(row.copy)! } : {}),
    };
  });
  const folders = Array.isArray(data.folders) ? data.folders.filter((folder): folder is string => typeof folder === "string").map(manifestPath) : [];
  if (data.deferred !== undefined && !Array.isArray(data.deferred)) throw new EngineError("bad_index");
  const deferred = (data.deferred ?? []).map(parseDeferred);
  return { v: 1, head: (head as StoredHead | null) ?? null, rows, folders, ...(deferred.length > 0 ? { deferred } : {}) };
}

export async function loadIndex(file: string): Promise<LocalIndexData> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyIndex();
    throw error;
  }
  try {
    return parseIndex(JSON.parse(raw));
  } catch {
    throw new EngineError("bad_index");
  }
}

export async function saveIndex(file: string, data: LocalIndexData): Promise<void> {
  await atomicWrite(file, JSON.stringify(data));
}

export function upsertRow(data: LocalIndexData, row: IndexRow): LocalIndexData {
  const previous = data.rows.find((existing) => existing.fileId === row.fileId);
  // #sedjmvjg: a copy origin is immutable while the copy still holds its recorded version; once
  // edited (base or scan hash moved past copy.base) the stale origin is dropped, so editing back
  // cannot make it "the same conflict" again.
  const previousCopy = previous?.copy;
  const stillOriginal = previousCopy !== undefined && row.base === previousCopy.base &&
    (row.scanHash === undefined || row.scanHash === previousCopy.base);
  const copy = keptCopyOrigin(row.copy) ?? (stillOriginal ? previousCopy : undefined);
  const rows = data.rows.filter((existing) => existing.fileId !== row.fileId);
  const stored: IndexRow = { ...row, path: manifestPath(row.path), localPath: localPath(row.localPath) };
  if (copy) stored.copy = copy;
  else delete stored.copy;
  rows.push(stored);
  return { ...data, rows };
}

export function removeRow(data: LocalIndexData, fileId: string): LocalIndexData {
  return { ...data, rows: data.rows.filter((row) => row.fileId !== fileId) };
}

/** Replace the deferred changes; an ordinary round drops the ones it handled. */
export function setDeferred(data: LocalIndexData, deferred: readonly DeferredChange[]): LocalIndexData {
  const { deferred: _previous, ...rest } = data;
  return deferred.length > 0 ? { ...rest, deferred: [...deferred] } : rest;
}

export function setHead(data: LocalIndexData, head: StoredHead): LocalIndexData {
  return { ...data, head };
}

const TEXT_KINDS: ReadonlySet<FileKind> = new Set(["page", "board", "base", "ink", "settings"]);

/** Content-addressed base cache for the text kinds that may be merged. */
export class BaseCache {
  constructor(private readonly dir: string) {}

  private file(hash: string): string {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new EngineError("bad_hash");
    return join(this.dir, hash);
  }

  async get(hash: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.file(hash)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async put(kind: FileKind, bytes: Uint8Array): Promise<string> {
    if (!TEXT_KINDS.has(kind)) throw new EngineError("base_not_text");
    const hash = createHash("sha256").update(bytes).digest("hex");
    await atomicWrite(this.file(hash), bytes);
    return hash;
  }

  /** Remove bases no index row refers to. */
  async prune(referenced: ReadonlySet<string>): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const name of names) {
      if (/^[0-9a-f]{64}$/.test(name) && !referenced.has(name)) await rm(this.file(name), { force: true });
    }
  }
}
