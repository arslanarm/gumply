/**
 * The persistence seam for the browser engine's file system (plan/web-app §2).
 *
 * The engine's `node:fs` shim keeps a POSIX tree in memory (authoritative for
 * the current Worker session, so the synchronous `writeFileSync` path is
 * possible), and mirrors every change into one of these backends:
 *
 * - `OpfsBackend`  — the Origin Private File System, written with synchronous
 *                    access handles inside the Worker (fast, no structured
 *                    clone). Preferred (B1).
 * - `IndexedDbBackend` — the mobile spike's store, for browsers without OPFS
 *                    sync access handles (B1-5).
 * - `MemoryBackend` — tests and a last-resort no-persistence mode.
 *
 * A backend stores file records by vault-absolute path. Directories are implied
 * by the paths; there is nothing to create or delete for an empty directory.
 */

export interface StoredFile {
  data: Uint8Array;
  mtimeMs: number;
  birthtimeMs: number;
}

export interface LoadedFile {
  path: string;
  file: StoredFile;
}

export type BackendKind = "opfs" | "indexeddb" | "memory";

export interface VaultStorageBackend {
  readonly kind: BackendKind;
  /** Open the store (an IndexedDB database, an OPFS directory) and get ready. */
  init(): Promise<void>;
  /** Every file in the store, at its vault-absolute path. */
  loadAll(): Promise<LoadedFile[]>;
  /** Persist one file, creating or replacing it. */
  write(path: string, file: StoredFile): Promise<void>;
  /** Persist a rename/move: the record now lives at `to`, not at `from`. */
  move(from: string, to: string, file: StoredFile): Promise<void>;
  /** Delete these file paths (missing ones are ignored). */
  remove(paths: readonly string[]): Promise<void>;
  /** Replace the whole store with this tree (the first-run seed). */
  writeAll(entries: readonly LoadedFile[]): Promise<void>;
}
