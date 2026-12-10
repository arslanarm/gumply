/**
 * The browser `EngineFs` adapter (plan/web-app §8 B9-2).
 *
 * B1's memfs implements the subset `VaultStore` needs, but the sync engine's
 * app-data writes use Node `FileHandle` semantics too (`open().writeFile`,
 * `.sync()`, positional `.read()`, and opening a directory to fsync). This
 * adapter layers those over the same in-memory tree, so the engine's round code
 * runs unchanged on browser ports.
 */
import type { EngineFs } from "@gumply/sync-engine/platform-fs";
import * as fsPromises from "./storage/fs-promises.js";
import * as fsSync from "./storage/fs-sync.js";

function toBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    const stats = (await fsPromises.stat(path)) as unknown as { isDirectory?: () => boolean };
    return typeof stats.isDirectory === "function" ? stats.isDirectory() : false;
  } catch {
    return false;
  }
}

async function openHandle(path: string, flags?: string): Promise<unknown> {
  if (await isDirectory(path)) {
    // A directory handle is only ever fsynced/closed by the engine.
    return {
      stat: () => fsPromises.stat(path),
      sync: async () => undefined,
      close: async () => undefined,
      write: async () => ({ bytesWritten: 0 }),
      writeFile: async () => undefined,
      read: async () => ({ bytesRead: 0 }),
    };
  }
  let buffer: Uint8Array = new Uint8Array(0);
  try {
    buffer = toBytes((await fsPromises.readFile(path)) as unknown as Uint8Array);
  } catch (error) {
    if (flags?.startsWith("w")) buffer = new Uint8Array(0);
    else throw error;
  }
  let closed = false;
  const flush = async () => {
    await fsPromises.writeFile(path, buffer);
  };
  return {
    stat: () => fsPromises.stat(path),
    read: async (target: Uint8Array, offset = 0, length = target.length, position = 0) => {
      const count = Math.max(0, Math.min(length, buffer.length - position));
      target.set(buffer.subarray(position, position + count), offset);
      return { bytesRead: count, buffer: target };
    },
    write: async (data: string | Uint8Array) => {
      const addition = toBytes(data);
      const next = new Uint8Array(buffer.length + addition.length);
      next.set(buffer);
      next.set(addition, buffer.length);
      buffer = next;
      return { bytesWritten: addition.length };
    },
    writeFile: async (data: string | Uint8Array) => {
      buffer = toBytes(data);
    },
    sync: flush,
    close: async () => {
      if (closed) return;
      closed = true;
      await flush();
    },
  };
}

/** An `EngineFs` over B1's memfs tree, with Node-`FileHandle`-compatible opens. */
export function createBrowserEngineFs(): EngineFs {
  return {
    mkdir: fsPromises.mkdir,
    open: openHandle,
    readdir: fsPromises.readdir,
    readFile: fsPromises.readFile,
    rename: fsPromises.rename,
    rm: fsPromises.rm,
    stat: fsPromises.stat,
    unlink: fsPromises.unlink,
    writeFile: fsPromises.writeFile,
    lstat: fsPromises.lstat,
    createReadStream: fsSync.createReadStream,
  } as unknown as EngineFs;
}
