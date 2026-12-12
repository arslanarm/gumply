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
  const write = Boolean(flags?.startsWith("w"));
  const read = flags === undefined || flags === "r" || flags === "r+";
  if (!write && !read) throw new Error(`sync-fs: unsupported open flags ${String(flags)}`);
  if (await isDirectory(path)) {
    if (!read) throw new Error("sync-fs: cannot open a directory for writing");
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
  if (!write) {
    buffer = toBytes((await fsPromises.readFile(path)) as unknown as Uint8Array);
  }
  let position = 0;
  let closed = false;
  // Persistence writes are slow in the Worker (OPFS/IndexedDB), so only write
  // when the buffer changed since the last flush. A write-open starts dirty, so
  // opening and closing it still creates the (empty) file, as on Node.
  let dirty = write;
  const flush = async () => {
    if (!dirty) return;
    const bytes = buffer;
    await fsPromises.writeFile(path, bytes);
    // Every write replaces `buffer`, so this is clean only if nothing came in
    // meanwhile; a failed write throws above and leaves the handle dirty.
    if (buffer === bytes) dirty = false;
  };
  return {
    stat: () => fsPromises.stat(path),
    read: async (target: Uint8Array, offset = 0, length = target.length, explicitPosition?: number) => {
      const at = explicitPosition ?? position;
      const count = Math.max(0, Math.min(length, buffer.length - at));
      target.set(buffer.subarray(at, at + count), offset);
      position = at + count;
      return { bytesRead: count, buffer: target };
    },
    write: async (data: string | Uint8Array, explicitPosition?: number) => {
      const addition = toBytes(data);
      const at = explicitPosition ?? buffer.length;
      const end = Math.max(buffer.length, at + addition.length);
      const next = new Uint8Array(end);
      next.set(buffer);
      next.set(addition, at);
      buffer = next;
      position = at + addition.length;
      dirty = true;
      return { bytesWritten: addition.length };
    },
    writeFile: async (data: string | Uint8Array) => {
      buffer = toBytes(data);
      position = buffer.length;
      dirty = true;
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
