/**
 * The browser engine's `node:fs` core: a POSIX file tree held in memory (so
 * `VaultStore`'s synchronous calls work) and mirrored into a
 * `VaultStorageBackend` (OPFS or IndexedDB) so a reload keeps the vault.
 *
 * This is the maintained version of the mobile spike's memfs. The storage
 * backend is pluggable; see `backend.ts`. Every persistence operation runs on
 * one queue, so a burst of writes cannot reorder or interleave.
 */

import { Buffer } from "../shims/browser-buffer.js";
import { dirname, normalize } from "../shims/path.js";
import type { LoadedFile, StoredFile, VaultStorageBackend } from "./backend.js";
import { ROOT } from "./paths.js";

export { ROOT };

export interface Meta {
  mtimeMs: number;
  birthtimeMs: number;
  ino: number;
}

interface FileRec extends Meta {
  data: Uint8Array;
}

const files = new Map<string, FileRec>();
const dirs = new Map<string, Meta>();
let nextIno = 1;
let nowOffset = 0;
let backend: VaultStorageBackend | null = null;

function logPersistenceError(error: unknown): void {
  console.error("[gumply] browser vault persistence failed:", error);
}

function nextMeta(): Meta {
  const now = Date.now() + nowOffset;
  nowOffset += 1;
  return { mtimeMs: now, birthtimeMs: now, ino: nextIno++ };
}

function addDir(path: string): void {
  let current = normalize(path);
  while (!dirs.has(current)) {
    dirs.set(current, nextMeta());
    if (current === "/") break;
    current = dirname(current);
  }
}

function findFile(path: string): FileRec | undefined {
  return files.get(normalize(path));
}

export function resetMemory(): void {
  files.clear();
  dirs.clear();
  addDir("/");
  addDir(ROOT);
  nextIno = 1;
}

resetMemory();

function enoent(path: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: "ENOENT", path });
}

function enotdir(path: string): Error {
  return Object.assign(new Error(`ENOTDIR: not a directory, '${path}'`), { code: "ENOTDIR", path });
}

function eexist(path: string): Error {
  return Object.assign(new Error(`EEXIST: file already exists, '${path}'`), { code: "EEXIST", path });
}

function toBytes(data: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data);
}

function decode(data: Uint8Array, encoding?: string | { encoding?: string } | null): string | Buffer {
  const enc = typeof encoding === "string" ? encoding : encoding?.encoding;
  if (enc) return Buffer.from(data).toString(enc as BufferEncoding);
  return Buffer.from(data);
}

function makeStats(rec: Meta | undefined, isDir: boolean): Record<string, unknown> {
  const meta = rec ?? { mtimeMs: 0, birthtimeMs: 0, ino: 0 };
  return {
    size: 0,
    ...meta,
    ctimeMs: meta.mtimeMs,
    mtime: new Date(meta.mtimeMs),
    birthtime: new Date(meta.birthtimeMs),
    ctime: new Date(meta.mtimeMs),
    dev: 1,
    mode: isDir ? 0o040755 : 0o100644,
    isDirectory: () => isDir,
    isFile: () => !isDir,
    isSymbolicLink: () => false,
  };
}

function statPath(path: string, follow = true): Record<string, unknown> {
  void follow;
  const norm = normalize(path);
  const file = files.get(norm);
  if (file) {
    const stat = makeStats(file, false);
    stat.size = file.data.length;
    return stat;
  }
  const dir = dirs.get(norm);
  if (dir) return makeStats(dir, true);
  throw enoent(path);
}

function childrenOf(path: string): Array<{ name: string; isDir: boolean }> {
  const norm = normalize(path);
  if (!dirs.has(norm)) throw enoent(path);
  const found = new Map<string, boolean>();
  const prefix = norm === "/" ? "/" : `${norm}/`;
  for (const dir of dirs.keys()) {
    if (dir !== norm && dir.startsWith(prefix)) {
      const rest = dir.slice(prefix.length);
      if (rest && !rest.includes("/")) found.set(rest, true);
    }
  }
  for (const file of files.keys()) {
    if (file.startsWith(prefix)) {
      const rest = file.slice(prefix.length);
      if (rest && !rest.includes("/")) found.set(rest, false);
    }
  }
  return [...found.entries()].map(([name, isDir]) => ({ name, isDir }));
}

// ---------------------------------------------------------------- persistence

/** Point the tree at a persistence backend (a reload replaces the tree). */
export function useBackend(next: VaultStorageBackend): void {
  backend = next;
}

export function backendKind(): string | null {
  return backend?.kind ?? null;
}

function stored(rec: FileRec): StoredFile {
  return { data: rec.data, mtimeMs: rec.mtimeMs, birthtimeMs: rec.birthtimeMs };
}

let writeQueue: Promise<void> = Promise.resolve();

/** Run persistence work in order, never letting one failure break the queue. */
function enqueue(op: () => Promise<void>): Promise<void> {
  const run = writeQueue.then(op, op);
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function schedule(op: () => Promise<void>): void {
  if (!backend) return;
  void enqueue(op).catch(logPersistenceError);
}

/**
 * Replace the in-memory tree with what the backend holds, returning the number
 * of files loaded. Called once at Worker boot.
 */
export async function loadFromBackend(): Promise<number> {
  const entries: LoadedFile[] = backend ? await backend.loadAll() : [];
  files.clear();
  dirs.clear();
  addDir("/");
  addDir(ROOT);
  for (const entry of entries) {
    const norm = normalize(entry.path);
    addDir(dirname(norm));
    files.set(norm, {
      data: new Uint8Array(entry.file.data),
      mtimeMs: entry.file.mtimeMs,
      birthtimeMs: entry.file.birthtimeMs,
      ino: nextIno++,
    });
  }
  return entries.length;
}

function loadedEntries(): LoadedFile[] {
  return [...files.entries()].map(([path, rec]) => ({ path, file: stored(rec) }));
}

function seedRecord(data: string | Uint8Array, meta = nextMeta()): FileRec {
  return { data: toBytes(data), mtimeMs: meta.mtimeMs, birthtimeMs: meta.birthtimeMs, ino: meta.ino };
}

/** Write every in-memory file to the backend (the first seed, or a reset). */
export async function persistAll(): Promise<void> {
  if (!backend) return;
  const entries = loadedEntries();
  await enqueue(() => backend!.writeAll(entries));
}

export function fileCount(): number {
  return files.size;
}

/** Populate memory without touching the backend (first seed; `persistAll` after). */
export function seedFiles(entries: Array<{ path: string; text: string }>): void {
  for (const entry of entries) {
    const norm = normalize(entry.path);
    addDir(dirname(norm));
    files.set(norm, seedRecord(entry.text));
  }
}

// ----------------------------------------------------------------- sync API

export function existsSync(path: string): boolean {
  const norm = normalize(path);
  return files.has(norm) || dirs.has(norm);
}

export function readFileSync(path: string, encoding?: string | { encoding?: string }): string | Buffer {
  const file = findFile(path);
  if (!file) throw enoent(path);
  return decode(file.data, encoding);
}

/**
 * Synchronous write: updates memory and schedules persistence (fire-and-forget).
 * No user data goes through here in the browser engine — `VaultStore` writes
 * pages, boards, bases, History and Trash through the awaited `node:fs/promises`
 * path above, so an API response follows the durable bytes. The server's only
 * sync writer is `instance-id.ts` (state, not a vault), and the browser boot
 * passes an explicit `instanceId`, so that module never writes.
 */
export function writeFileSync(path: string, data: string | Uint8Array, _options?: unknown): void {
  const norm = normalize(path);
  const existing = files.get(norm);
  const meta = existing ?? nextMeta();
  addDir(dirname(norm));
  const rec: FileRec = { data: toBytes(data), mtimeMs: Date.now() + nowOffset++, birthtimeMs: meta.birthtimeMs, ino: meta.ino };
  files.set(norm, rec);
  schedule(() => backend!.write(norm, stored(rec)));
}

export function mkdirSync(path: string, options?: { recursive?: boolean }): void {
  const norm = normalize(path);
  if (dirs.has(norm)) {
    if (!options?.recursive) throw eexist(path);
    return;
  }
  if (files.has(norm)) throw eexist(path);
  if (!options?.recursive && !dirs.has(dirname(norm))) throw enoent(dirname(norm));
  addDir(norm);
}

export function readdirSync(path: string, options?: { withFileTypes?: boolean }): unknown[] {
  const children = childrenOf(path);
  if (options?.withFileTypes) {
    return children.map((child) => ({
      name: child.name,
      parentPath: normalize(path),
      isDirectory: () => child.isDir,
      isFile: () => !child.isDir,
      isSymbolicLink: () => false,
    }));
  }
  return children.map((child) => child.name);
}

export function statSync(path: string): Record<string, unknown> {
  return statPath(path);
}

export function lstatSync(path: string): Record<string, unknown> {
  return statPath(path);
}

export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void {
  const norm = normalize(path);
  if (files.has(norm)) {
    files.delete(norm);
    schedule(() => backend!.remove([norm]));
    return;
  }
  if (dirs.has(norm)) {
    const prefix = `${norm}/`;
    const removable = [...dirs.keys()].filter((dir) => dir.startsWith(prefix));
    const innerFiles = [...files.keys()].filter((file) => file.startsWith(prefix));
    if (!options?.recursive && (removable.length > 0 || innerFiles.length > 0)) throw enoent(path);
    for (const file of innerFiles) files.delete(file);
    for (const dir of removable) dirs.delete(dir);
    dirs.delete(norm);
    if (innerFiles.length > 0) schedule(() => backend!.remove(innerFiles));
    return;
  }
  if (!options?.force) throw enoent(path);
}

interface Watcher {
  on(event: string, listener: (...args: unknown[]) => void): Watcher;
  close(): void;
  unref(): void;
}

export function watch(_path: string, _listener?: (...args: unknown[]) => void): Watcher {
  const watcher: Watcher = {
    on: () => watcher,
    close: () => undefined,
    unref: () => undefined,
  };
  return watcher;
}

export const constants = { W_OK: 2, R_OK: 4, COPYFILE_EXCL: 1, F_OK: 0 };

/**
 * `node:fs.createReadStream`, for `for await` consumers (`VaultStore` hashes a
 * file in chunks so a large one is not held whole). The bytes are already in
 * memory, so this yields them in 64 KiB Buffers.
 */
export function createReadStream(path: string): {
  [Symbol.asyncIterator](): AsyncIterator<Buffer>;
  close(): void;
  destroy(): void;
} {
  const file = findFile(path);
  if (!file) throw enoent(path);
  const data = file.data;
  const chunkSize = 64 * 1024;
  let offset = 0;
  return {
    async *[Symbol.asyncIterator]() {
      while (offset < data.length) {
        const end = Math.min(offset + chunkSize, data.length);
        yield Buffer.from(data.subarray(offset, end));
        offset = end;
      }
    },
    close: () => undefined,
    destroy: () => undefined,
  };
}

// --------------------------------------------------------------- async API

export async function readFile(path: string, encoding?: string | { encoding?: string }): Promise<string | Buffer> {
  return readFileSync(path, encoding);
}

export async function writeFile(path: string, data: string | Uint8Array, _options?: unknown): Promise<void> {
  const norm = normalize(path);
  const existing = files.get(norm);
  const meta = existing ?? nextMeta();
  addDir(dirname(norm));
  const rec: FileRec = { data: toBytes(data), mtimeMs: Date.now() + nowOffset++, birthtimeMs: meta.birthtimeMs, ino: meta.ino };
  files.set(norm, rec);
  if (backend) await enqueue(() => backend!.write(norm, stored(rec)));
}

export async function appendFile(path: string, data: string | Uint8Array): Promise<void> {
  const existing = findFile(path);
  const addition = toBytes(data);
  const buffer = new Uint8Array((existing?.data.length ?? 0) + addition.length);
  if (existing) buffer.set(existing.data);
  buffer.set(addition, existing?.data.length ?? 0);
  await writeFile(path, buffer);
}

export async function mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
  mkdirSync(path, options);
}

export async function readdir(path: string, options?: { withFileTypes?: boolean }): Promise<unknown[]> {
  return readdirSync(path, options);
}

export async function stat(path: string): Promise<Record<string, unknown>> {
  return statPath(path);
}

export async function lstat(path: string): Promise<Record<string, unknown>> {
  return statPath(path);
}

export async function rename(from: string, to: string): Promise<void> {
  const fromNorm = normalize(from);
  const toNorm = normalize(to);
  const file = files.get(fromNorm);
  if (file) {
    addDir(dirname(toNorm));
    files.delete(fromNorm);
    const meta = nextMeta();
    const rec: FileRec = { data: file.data, mtimeMs: meta.mtimeMs, birthtimeMs: file.birthtimeMs, ino: file.ino };
    files.set(toNorm, rec);
    if (backend) await enqueue(() => backend!.move(fromNorm, toNorm, stored(rec)));
    return;
  }
  if (dirs.has(fromNorm)) {
    const prefix = `${fromNorm}/`;
    const movedDirs = [...dirs.keys()].filter((dir) => dir === fromNorm || dir.startsWith(prefix));
    const movedFiles = [...files.keys()].filter((path) => path.startsWith(prefix));
    addDir(dirname(toNorm));
    for (const dir of movedDirs) {
      dirs.delete(dir);
      addDir(toNorm + dir.slice(fromNorm.length));
    }
    const moved: Array<{ from: string; to: string; rec: FileRec }> = [];
    for (const path of movedFiles) {
      const rec = files.get(path)!;
      files.delete(path);
      const next = toNorm + path.slice(fromNorm.length);
      files.set(next, rec);
      moved.push({ from: path, to: next, rec });
    }
    if (backend) {
      await enqueue(async () => {
        for (const item of moved) await backend!.move(item.from, item.to, stored(item.rec));
      });
    }
    return;
  }
  throw enoent(from);
}

export async function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
  const norm = normalize(path);
  const removed: string[] = [];
  if (files.has(norm)) {
    files.delete(norm);
    removed.push(norm);
  } else if (dirs.has(norm)) {
    const prefix = `${norm}/`;
    const innerFiles = [...files.keys()].filter((file) => file.startsWith(prefix));
    const innerDirs = [...dirs.keys()].filter((dir) => dir === norm || dir.startsWith(prefix));
    if (!options?.recursive && (innerFiles.length > 0 || innerDirs.length > 1)) throw enoent(path);
    for (const file of innerFiles) {
      files.delete(file);
      removed.push(file);
    }
    for (const dir of innerDirs) dirs.delete(dir);
  } else if (!options?.force) {
    throw enoent(path);
  }
  if (backend && removed.length > 0) await enqueue(() => backend!.remove(removed));
}

export async function rmdir(path: string): Promise<void> {
  const norm = normalize(path);
  if (!dirs.has(norm)) throw enoent(path);
  if (childrenOf(norm).length > 0) throw enoent(path);
  dirs.delete(norm);
}

export async function unlink(path: string): Promise<void> {
  const norm = normalize(path);
  if (!files.has(norm)) throw enoent(path);
  files.delete(norm);
  if (backend) await enqueue(() => backend!.remove([norm]));
}

export async function access(path: string, _mode?: number): Promise<void> {
  if (!existsSync(path)) throw enoent(path);
}

export async function realpath(path: string): Promise<string> {
  if (!existsSync(path)) throw enoent(path);
  return normalize(path);
}

export async function copyFile(from: string, to: string, flags?: number): Promise<void> {
  const source = findFile(from);
  if (!source) throw enoent(from);
  if (flags === constants.COPYFILE_EXCL && files.has(normalize(to))) throw eexist(to);
  await writeFile(to, source.data);
}

export async function link(from: string, to: string): Promise<void> {
  const source = findFile(from);
  if (!source) throw enoent(from);
  if (files.has(normalize(to))) throw eexist(to);
  await writeFile(to, source.data);
}

export async function utimes(path: string, _atime: number | Date, mtime: number | Date): Promise<void> {
  const norm = normalize(path);
  const file = files.get(norm);
  const dir = dirs.get(norm);
  const ms = mtime instanceof Date ? mtime.getTime() : mtime * 1000;
  if (file) file.mtimeMs = ms;
  else if (dir) dir.mtimeMs = ms;
  else throw enoent(path);
}

interface FileHandle {
  stat(): Promise<Record<string, unknown>>;
  readFile(encoding?: string): Promise<string | Buffer>;
  write(data: string | Uint8Array, position?: number | null): Promise<void>;
  close(): Promise<void>;
}

export async function open(path: string, flags?: string): Promise<FileHandle> {
  if (flags && flags.startsWith("w")) {
    if (!files.has(normalize(path))) await writeFile(path, "");
  }
  const norm = normalize(path);
  if (!files.has(norm)) throw enoent(path);
  let bytes = new Uint8Array(files.get(norm)!.data);
  return {
    stat: async () => statPath(norm),
    readFile: async (encoding?: string) => decode(bytes, encoding),
    write: async (data: string | Uint8Array) => {
      const addition = toBytes(data);
      const next = new Uint8Array(bytes.length + addition.length);
      next.set(bytes);
      next.set(addition, bytes.length);
      bytes = next;
      await writeFile(norm, next);
    },
    close: async () => undefined,
  };
}
