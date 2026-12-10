/**
 * B6: a `VaultSink` writing a brand-new browser vault into OPFS.
 *
 * `abort()` removes the whole directory, so a failed import (quota, a bad
 * entry) leaves no half-made vault behind. Names are vault-relative; parent
 * directories are created on demand.
 */
import type { VaultSink, VaultWriter } from "./import-archive.js";

interface OpfsDirectory {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectory>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFile>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}
interface OpfsWritable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}
interface OpfsFile {
  createWritable(): Promise<OpfsWritable>;
}

export const TOO_LARGE_PATH = ".gumply/too-large.json";

async function opfsRoot(): Promise<OpfsDirectory> {
  const storage = typeof navigator === "undefined" ? undefined : navigator.storage;
  if (!storage || typeof storage.getDirectory !== "function") throw new Error("This browser has no OPFS storage");
  return (await storage.getDirectory()) as unknown as OpfsDirectory;
}

export function opfsImportSupported(): boolean {
  const storage = typeof navigator === "undefined" ? undefined : navigator.storage;
  return Boolean(storage && typeof storage.getDirectory === "function");
}

/** Remove a browser vault's storage: its OPFS directory and IndexedDB fallback. */
export async function deleteVaultStorage(vaultId: string): Promise<void> {
  if (opfsImportSupported()) {
    const root = await opfsRoot();
    try {
      await root.removeEntry(vaultId, { recursive: true });
    } catch (error) {
      if ((error as { name?: string } | null)?.name !== "NotFoundError") throw error;
    }
  }
  if (typeof indexedDB !== "undefined") {
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(`gumply-vault-${vaultId}`);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  }
}

export async function createOpfsVaultSink(vaultId: string): Promise<VaultSink> {
  const root = await opfsRoot();
  const vault = await root.getDirectoryHandle(vaultId, { create: true });
  const tooLarge = new Set<string>();
  // Writables still open: a quota failure must close/abort them before the
  // directory can be removed, or the half-made vault stays behind.
  const openWritables = new Set<OpfsWritable>();
  let aborting = false;

  const directoryFor = async (relative: string): Promise<OpfsDirectory> => {
    const parts = relative.split("/").filter(Boolean);
    parts.pop(); // file name
    let dir = vault;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    return dir;
  };

  const writeFile = async (relative: string, data: Uint8Array): Promise<void> => {
    const dir = await directoryFor(relative);
    const name = relative.slice(relative.lastIndexOf("/") + 1);
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(data);
    } finally {
      await writable.close();
    }
  };

  return {
    async open(relative: string): Promise<VaultWriter> {
      const dir = await directoryFor(relative);
      const name = relative.slice(relative.lastIndexOf("/") + 1);
      const handle = await dir.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      if (aborting) {
        await writable.abort?.().catch(() => undefined);
        throw new Error("Import aborted");
      }
      openWritables.add(writable);
      return {
        write: (chunk) => writable.write(chunk),
        close: async () => {
          openWritables.delete(writable);
          await writable.close();
        },
      };
    },
    async markTooLarge(relative: string): Promise<void> {
      tooLarge.add(relative);
      await writeFile(TOO_LARGE_PATH, new TextEncoder().encode(JSON.stringify({ files: [...tooLarge].sort() }, null, 2)));
    },
    async abort(): Promise<void> {
      aborting = true;
      for (const writable of [...openWritables]) {
        openWritables.delete(writable);
        await writable.abort?.().catch(() => undefined);
      }
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await root.removeEntry(vaultId, { recursive: true });
          return;
        } catch (error) {
          if ((error as { name?: string } | null)?.name === "NotFoundError") return;
          lastError = error;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      throw lastError;
    },
  };
}
