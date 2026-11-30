// The spike's in-memory vault: a POSIX file tree held in a Map, persisted to
// IndexedDB so a page reload keeps the edits (the task's "reload, still there").

import { Buffer } from "./browser-buffer.js";
import { basename as pathBasename, dirname, extname, normalize, relative, resolve, sep } from "./path.js";

export interface Meta {
  mtimeMs: number;
  birthtimeMs: number;
  ino: number;
}

interface FileRec extends Meta {
  data: Uint8Array;
}

export const ROOT = "/vault";

const files = new Map<string, FileRec>();
const dirs = new Map<string, Meta>();
let nextIno = 1;
let nowOffset = 0;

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

const DB_VERSION = 1;
let db: IDBDatabase | null = null;
const SCORE = "files";

function requestDone<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolveDone, reject) => {
    request.onsuccess = () => resolveDone(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolveDone, reject) => {
    tx.oncomplete = () => resolveDone();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function openDatabase(name: string): Promise<void> {
  const request = indexedDB.open(name, DB_VERSION);
  request.onupgradeneeded = () => {
    const database = request.result;
    if (!database.objectStoreNames.contains(SCORE)) database.createObjectStore(SCORE);
  };
  db = await requestDone(request);
}

interface StoredFile {
  data: Uint8Array;
  mtimeMs: number;
  birthtimeMs: number;
}

/** Load every file from IndexedDB into memory. Returns the number loaded. */
export async function loadAll(): Promise<number> {
  if (!db) return 0;
  const tx = db.transaction(SCORE, "readonly");
  const store = tx.objectStore(SCORE);
  const keys = (await requestDone(store.getAllKeys())) as string[];
  const values = (await requestDone(store.getAll())) as StoredFile[];
  files.clear();
  dirs.clear();
  addDir("/");
  addDir(ROOT);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const value = values[i]!;
    addDir(dirname(key));
    files.set(key, {
      data: new Uint8Array(value.data),
      mtimeMs: value.mtimeMs,
      birthtimeMs: value.birthtimeMs,
      ino: nextIno++,
    });
  }
  return keys.length;
}

let writeQueue: Promise<void> = Promise.resolve();

function enqueueWrite(tx: () => Promise<void>): Promise<void> {
  writeQueue = writeQueue.then(tx, tx);
  return writeQueue;
}

async function putFile(path: string, rec: FileRec): Promise<void> {
  if (!db) return;
  const norm = normalize(path);
  await enqueueWrite(async () => {
    const tx = db!.transaction(SCORE, "readwrite");
    tx.objectStore(SCORE).put({ data: rec.data, mtimeMs: rec.mtimeMs, birthtimeMs: rec.birthtimeMs }, norm);
    await txDone(tx);
  });
}

async function deletePaths(paths: string[]): Promise<void> {
  if (!db || paths.length === 0) return;
  await enqueueWrite(async () => {
    const tx = db!.transaction(SCORE, "readwrite");
    const store = tx.objectStore(SCORE);
    for (const path of paths) store.delete(normalize(path));
    await txDone(tx);
  });
}

/** Write every in-memory file to IndexedDB (first seed). */
export async function persistAll(): Promise<void> {
  if (!db) return;
  const entries = [...files.entries()];
  await enqueueWrite(async () => {
    const tx = db!.transaction(SCORE, "readwrite");
    const store = tx.objectStore(SCORE);
    store.clear();
    for (const [path, rec] of entries) {
      store.put({ data: rec.data, mtimeMs: rec.mtimeMs, birthtimeMs: rec.birthtimeMs }, path);
    }
    await txDone(tx);
  });
}

export function fileCount(): number {
  return files.size;
}

/** Populate memory without touching IndexedDB (first seed; `persistAll` after). */
export function seedFiles(entries: Array<{ path: string; text: string }>): void {
  for (const entry of entries) {
    const norm = normalize(entry.path);
    addDir(dirname(norm));
    const meta = nextMeta();
    files.set(norm, { data: toBytes(entry.text), mtimeMs: meta.mtimeMs, birthtimeMs: meta.birthtimeMs, ino: meta.ino });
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

export function writeFileSync(path: string, data: string | Uint8Array, _options?: unknown): void {
  const norm = normalize(path);
  const existing = files.get(norm);
  const meta = existing ?? nextMeta();
  addDir(dirname(norm));
  const rec: FileRec = { data: toBytes(data), mtimeMs: Date.now() + nowOffset++, birthtimeMs: meta.birthtimeMs, ino: meta.ino };
  files.set(norm, rec);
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
  await putFile(norm, rec);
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
    await enqueueWrite(async () => {
      if (!db) return;
      await deletePaths([fromNorm]);
      await putFile(toNorm, rec);
    });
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
    for (const path of movedFiles) {
      const rec = files.get(path)!;
      files.delete(path);
      files.set(toNorm + path.slice(fromNorm.length), rec);
    }
    await enqueueWrite(async () => {
      if (!db) return;
      await deletePaths(movedFiles.map((path) => path));
      for (const path of movedFiles) {
        await putFile(toNorm + path.slice(fromNorm.length), files.get(toNorm + path.slice(fromNorm.length))!);
      }
    });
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
  await deletePaths(removed);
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
  await deletePaths([norm]);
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

// Re-exported path helpers so the fs shims and the entry share one source.
export { basename as fsBasename, dirname as fsDirname, extname as fsExtname, join as fsJoin, normalize as fsNormalize, relative as fsRelative, resolve as fsResolve, sep as fsSep };
