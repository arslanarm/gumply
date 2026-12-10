/**
 * The IndexedDB-backed store (the mobile spike's memfs persistence, lifted into
 * a backend). Used where OPFS sync access handles are missing (B1-5).
 *
 * Writes run through one serial queue: a readwrite transaction that awaits
 * another write would deadlock in some browsers (the spike hit exactly that on
 * a rename), so a mutator must never start a second transaction itself.
 */

import type { LoadedFile, StoredFile, VaultStorageBackend } from "./backend.js";

const STORE = "files";
const DB_VERSION = 1;

interface PersistedFile {
  data: Uint8Array;
  mtimeMs: number;
  birthtimeMs: number;
}

function requestDone<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function stored(file: StoredFile): PersistedFile {
  return { data: file.data, mtimeMs: file.mtimeMs, birthtimeMs: file.birthtimeMs };
}

export class IndexedDbBackend implements VaultStorageBackend {
  readonly kind = "indexeddb" as const;
  private db: IDBDatabase | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly dbName: string) {}

  async init(): Promise<void> {
    const request = indexedDB.open(this.dbName, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE)) database.createObjectStore(STORE);
    };
    this.db = await requestDone(request);
  }

  async loadAll(): Promise<LoadedFile[]> {
    if (!this.db) return [];
    const tx = this.db.transaction(STORE, "readonly");
    const store = tx.objectStore(STORE);
    const keys = (await requestDone(store.getAllKeys())) as string[];
    const values = (await requestDone(store.getAll())) as PersistedFile[];
    const files: LoadedFile[] = [];
    for (let i = 0; i < keys.length; i += 1) {
      const value = values[i]!;
      files.push({
        path: keys[i]!,
        file: { data: new Uint8Array(value.data), mtimeMs: value.mtimeMs, birthtimeMs: value.birthtimeMs },
      });
    }
    return files;
  }

  private enqueue(mutator: (store: IDBObjectStore) => void): Promise<void> {
    if (!this.db) return Promise.resolve();
    const run = async () => {
      const tx = this.db!.transaction(STORE, "readwrite");
      mutator(tx.objectStore(STORE));
      await txDone(tx);
    };
    this.writeQueue = this.writeQueue.then(run, run);
    return this.writeQueue;
  }

  async write(path: string, file: StoredFile): Promise<void> {
    await this.enqueue((store) => store.put(stored(file), path));
  }

  async move(from: string, to: string, file: StoredFile): Promise<void> {
    await this.enqueue((store) => {
      store.delete(from);
      store.put(stored(file), to);
    });
  }

  async remove(paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.enqueue((store) => {
      for (const path of paths) store.delete(path);
    });
  }

  async writeAll(entries: readonly LoadedFile[]): Promise<void> {
    await this.enqueue((store) => {
      store.clear();
      for (const { path, file } of entries) store.put(stored(file), path);
    });
  }
}
