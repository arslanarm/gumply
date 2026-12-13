import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserAtomicWriter } from "../src/engine/atomic-writer.js";
import type { StoredFile } from "../src/engine/storage/backend.js";
import { MemoryBackend } from "../src/engine/storage/memory-backend.js";
import * as memfs from "../src/engine/storage/memfs.js";

/**
 * #q528r8s4: the server's whole-file replace in the browser Worker (memfs over a
 * `VaultStorageBackend`). One replace is one backend write of the temp and one move onto the file;
 * a failure at any step leaves the old file, in memory and in the backend, and no temp.
 */

const fault = vi.hoisted(() => ({ at: null as null | "write" | "rename" }));

vi.mock("../src/engine/storage/fs-promises.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/engine/storage/fs-promises.js")>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (fault.at === "write") throw Object.assign(new Error("EIO: write failed (test)"), { code: "EIO" });
      return actual.writeFile(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (fault.at === "rename") throw Object.assign(new Error("EIO: rename failed (test)"), { code: "EIO" });
      return actual.rename(...args);
    },
  };
});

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
const file = "/vault/Note.md";

async function persisted(): Promise<Map<string, string>> {
  return new Map((await backend.loadAll()).map((entry) => [entry.path, new TextDecoder().decode(entry.file.data)]));
}
const inMemory = async () => String(await memfs.readFile(file, "utf8"));
const tempsInMemory = async () => (await memfs.readdir("/vault")).filter((name) => String(name).endsWith(".tmp"));

beforeEach(async () => {
  fault.at = null;
  memfs.resetMemory();
  backend = new CountingBackend();
  memfs.useBackend(backend);
  await memfs.mkdir("/vault", { recursive: true });
  await memfs.writeFile(file, "old\n");
  backend.writes.length = 0;
  backend.moves.length = 0;
});
afterEach(() => {
  fault.at = null;
});

describe("the server's atomic replace in the browser (#q528r8s4)", () => {
  it("is one backend write of the temp and one move onto the file, with beforeRename in between", async () => {
    const order: string[] = [];
    await browserAtomicWriter.write(file, "new\n", {
      beforeRename: async (temp) => {
        order.push(`before ${String(await memfs.readFile(temp, "utf8"))}`);
      },
    });
    expect(order).toEqual(["before new\n"]);
    expect(backend.writes).toHaveLength(1);
    expect(backend.writes[0]).toMatch(/^\/vault\/\.~gumply-\d+-\d+-\d+\.tmp$/);
    expect(backend.moves).toEqual([`${backend.writes[0]} -> ${file}`]);
    expect(await inMemory()).toBe("new\n");
    expect((await persisted()).get(file)).toBe("new\n");
    expect([...(await persisted()).keys()].filter((path) => path.endsWith(".tmp"))).toEqual([]);
  });

  for (const at of ["write", "rename"] as const) {
    it(`a failure at ${at} leaves the old file, in memory and in the backend, and no temp`, async () => {
      fault.at = at;
      await expect(browserAtomicWriter.write(file, "new\n", {})).rejects.toMatchObject({ code: "EIO" });
      expect(await inMemory()).toBe("old\n");
      expect((await persisted()).get(file)).toBe("old\n");
      expect(await tempsInMemory()).toEqual([]);
      expect([...(await persisted()).keys()].filter((path) => path.endsWith(".tmp"))).toEqual([]);
    });
  }

  it("a throw in beforeRename cancels the write: the old file and no temp", async () => {
    await expect(browserAtomicWriter.write(file, "new\n", { beforeRename: async () => { throw new Error("no"); } })).rejects.toThrow("no");
    expect(await inMemory()).toBe("old\n");
    expect((await persisted()).get(file)).toBe("old\n");
    expect(await tempsInMemory()).toEqual([]);
    expect(backend.moves).toEqual([]);
  });
});
