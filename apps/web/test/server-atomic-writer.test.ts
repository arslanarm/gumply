import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeAtomicWriteMatrix } from "../../../test-support/atomic-write-matrix";
import { isGumplyTempName } from "../../server/src/temp-files.js";
import { browserAtomicWriter } from "../src/engine/atomic-writer.js";
import type { StoredFile } from "../src/engine/storage/backend.js";
import { MemoryBackend } from "../src/engine/storage/memory-backend.js";
import * as memfs from "../src/engine/storage/memfs.js";

/**
 * #q528r8s4: the server's whole-file replace in the browser Worker (memfs over a
 * `VaultStorageBackend`). One replace is one backend write of the temp and one move onto the file;
 * a failure at any step leaves the old file, in memory and in the backend, and no temp (the shared
 * matrix, `test-support/atomic-write-matrix.ts`).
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
});

describeAtomicWriteMatrix("the server's writeAtomic, browser Worker (memfs over the backend)", { steps: ["write", "rename"], retriesLockedRename: false }, () => {
  fault.at = null;
  let folders = 0;
  return {
    write: (target, data, options) => browserAtomicWriter.write(target, data, options ?? {}),
    folder: async () => {
      const made = `/vault/matrix-${(folders += 1)}`;
      await memfs.mkdir(made, { recursive: true });
      return made;
    },
    seed: (target, text) => memfs.writeFile(target, text),
    // What the page sees (memory) must be what a reload sees (the backend).
    read: async (target) => {
      const shown = String(await memfs.readFile(target, "utf8"));
      expect((await persisted()).get(target)).toBe(shown);
      return shown;
    },
    temps: async (at) => {
      const inMemoryTemps = (await memfs.readdir(at)).map(String).filter((name) => isGumplyTempName(name));
      const stored = [...(await persisted()).keys()].filter((path) => path.startsWith(`${at}/`) && isGumplyTempName(path));
      return [...inMemoryTemps, ...stored];
    },
    failAt: (step) => {
      fault.at = step === "write" || step === "rename" ? step : null;
    },
  };
});
