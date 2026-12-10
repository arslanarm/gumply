/**
 * B8 step 1: where the browser session lives.
 *
 * - `createIndexedDbTokenStore`: the normal browser profile (tokens persist).
 * - `createMemoryTokenStore`: "shared computer" mode — nothing after the tab
 *   closes, and no refresh token is written anywhere.
 */
import type { BrowserTokenStore, PersistedSession } from "./browser-auth.js";

export function createMemoryTokenStore(initial: PersistedSession | null = null): BrowserTokenStore {
  let session = initial;
  return {
    load: async () => (session ? structuredClone(session) : null),
    save: async (next) => {
      // Copy, so a caller cannot mutate the stored object.
      session = structuredClone(next);
    },
    clear: async () => {
      session = null;
    },
  };
}

const STORE = "session";
const KEY = "current";
const DB_VERSION = 1;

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

export function createIndexedDbTokenStore(dbName = "gumply-auth"): BrowserTokenStore {
  let db: IDBDatabase | null = null;
  const open = async (): Promise<IDBDatabase> => {
    if (db) return db;
    const request = indexedDB.open(dbName, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE)) database.createObjectStore(STORE);
    };
    db = await requestDone(request);
    return db;
  };
  return {
    async load() {
      const database = await open();
      const tx = database.transaction(STORE, "readonly");
      const value = await requestDone(tx.objectStore(STORE).get(KEY));
      return (value as PersistedSession | undefined) ?? null;
    },
    async save(session) {
      const database = await open();
      const tx = database.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(session, KEY);
      await txDone(tx);
    },
    async clear() {
      const database = await open();
      const tx = database.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(KEY);
      await txDone(tx);
    },
  };
}
