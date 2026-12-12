import { installBrowserPlatform } from "@gumply/sync-engine/browser";
import { resetPlatformForTests } from "@gumply/sync-engine/core";
import { atomicWrite } from "@gumply/sync-engine/fs-retry";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserEngineFs } from "../src/engine/sync-fs.js";
import type { StoredFile } from "../src/engine/storage/backend.js";
import { MemoryBackend } from "../src/engine/storage/memory-backend.js";
import { readFile, resetMemory, useBackend } from "../src/engine/storage/memfs.js";

/** A memory backend that counts what reaches persistence (OPFS/IndexedDB in the app). */
class CountingBackend extends MemoryBackend {
  writes: string[] = [];
  moves: string[] = [];
  override async write(path: string, file: StoredFile): Promise<void> {
    this.writes.push(path);
    await super.write(path, file);
  }
  override async move(from: string, to: string, file: StoredFile): Promise<void> {
    this.moves.push(`${from} -> ${to}`);
    await super.move(from, to, file);
  }
}

let backend: CountingBackend;

async function persisted(path: string): Promise<string | undefined> {
  const entry = (await backend.loadAll()).find((loaded) => loaded.path === path);
  return entry && new TextDecoder().decode(entry.file.data);
}
const fs = createBrowserEngineFs();

beforeEach(() => {
  resetMemory();
  backend = new CountingBackend();
  useBackend(backend);
});

afterEach(() => {
  resetPlatformForTests();
});

/**
 * In the Worker, persistence writes are slow (65–940 ms each in Firefox), and the
 * live outbox goes through `atomicWrite` on every key. A handle that was flushed
 * by `sync()` must not write the same bytes again on `close()`.
 */
describe("browser engine fs handles", () => {
  it("one atomicWrite reaches persistence as exactly one write and one rename", async () => {
    resetPlatformForTests();
    installBrowserPlatform({ fs });
    await fs.mkdir("/app", { recursive: true });

    await atomicWrite("/app/outbox.json", '{"v":1}');

    expect(backend.writes).toHaveLength(1);
    expect(backend.writes[0]).toMatch(/\/app\/\.~gumply-[0-9a-f]{16}\.tmp$/);
    expect(backend.moves).toEqual([`${backend.writes[0]} -> /app/outbox.json`]);
    expect(new TextDecoder().decode((await readFile("/app/outbox.json")) as unknown as Uint8Array)).toBe('{"v":1}');
  });

  it("close still persists what was written after the last sync, and an empty write-open still creates the file", async () => {
    const handle = (await fs.open("/a.txt", "w")) as unknown as {
      writeFile(data: string): Promise<void>;
      sync(): Promise<void>;
      close(): Promise<void>;
    };
    await handle.writeFile("one");
    await handle.sync();
    await handle.writeFile("two");
    await handle.close();
    expect(backend.writes).toEqual(["/a.txt", "/a.txt"]);
    expect(new TextDecoder().decode((await readFile("/a.txt")) as unknown as Uint8Array)).toBe("two");

    const empty = (await fs.open("/b.txt", "w")) as unknown as { close(): Promise<void> };
    await empty.close();
    expect(backend.writes).toEqual(["/a.txt", "/a.txt", "/b.txt"]);
  });

  it("a flush that failed is tried again on close, and positional writes count as changes", async () => {
    let failNext = true;
    const realWrite = backend.write.bind(backend);
    backend.write = async (path, file) => {
      if (failNext) {
        failNext = false;
        throw new Error("quota");
      }
      await realWrite(path, file);
    };
    const handle = (await fs.open("/d.txt", "w")) as unknown as {
      write(data: string): Promise<unknown>;
      sync(): Promise<void>;
      close(): Promise<void>;
    };
    await handle.write("ab");
    await expect(handle.sync()).rejects.toThrow("quota");
    await handle.close();
    // memfs updates its memory tree even when persistence fails; check the backend.
    expect(await persisted("/d.txt")).toBe("ab");

    const again = (await fs.open("/e.txt", "w")) as unknown as {
      write(data: string): Promise<unknown>;
      sync(): Promise<void>;
      close(): Promise<void>;
    };
    await again.sync();
    await again.write("tail");
    await again.close();
    expect(new TextDecoder().decode((await readFile("/e.txt")) as unknown as Uint8Array)).toBe("tail");
  });

  it("a write that lands while a flush is in flight is persisted on close", async () => {
    const handle = (await fs.open("/f.txt", "w")) as unknown as {
      writeFile(data: string): Promise<void>;
      sync(): Promise<void>;
      close(): Promise<void>;
    };
    await handle.writeFile("old");
    const flushing = handle.sync();
    await handle.writeFile("new");
    await flushing;
    await handle.close();
    expect(await persisted("/f.txt")).toBe("new");
  });

  it("closing a handle opened for reading writes nothing", async () => {
    await fs.writeFile("/c.txt", "kept");
    backend.writes = [];
    const handle = (await fs.open("/c.txt", "r")) as unknown as { close(): Promise<void> };
    await handle.close();
    expect(backend.writes).toEqual([]);
  });
});
