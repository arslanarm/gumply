/** The per-binding local index and base cache (`spec/sync-manifest` §9). */
import { createHash, randomBytes } from "./platform-crypto.js";
import { mkdir, readFile, readdir, rename, rm, unlink, writeFile } from "./platform-fs.js";
import { dirname, join } from "./platform-path.js";
import { EngineError, localPath, manifestPath, type FileKind, type StoredHead } from "./types.js";
import { bytesToHex } from "./encoding.js";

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
}

export interface LocalIndexData {
  v: 1;
  head: StoredHead | null;
  rows: IndexRow[];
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
    };
  });
  const folders = Array.isArray(data.folders) ? data.folders.filter((folder): folder is string => typeof folder === "string").map(manifestPath) : [];
  return { v: 1, head: (head as StoredHead | null) ?? null, rows, folders };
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

/** Atomic write: temp in the same directory, then rename. */
export async function saveIndex(file: string, data: LocalIndexData): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${bytesToHex(randomBytes(8))}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(data), { mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

export function upsertRow(data: LocalIndexData, row: IndexRow): LocalIndexData {
  const rows = data.rows.filter((existing) => existing.fileId !== row.fileId);
  rows.push({
    ...row,
    path: manifestPath(row.path),
    localPath: localPath(row.localPath),
  });
  return { ...data, rows };
}

export function removeRow(data: LocalIndexData, fileId: string): LocalIndexData {
  return { ...data, rows: data.rows.filter((row) => row.fileId !== fileId) };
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
    await mkdir(this.dir, { recursive: true });
    const target = this.file(hash);
    const temp = `${target}.${bytesToHex(randomBytes(8))}.tmp`;
    try {
      await writeFile(temp, bytes, { mode: 0o600 });
      await rename(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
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
