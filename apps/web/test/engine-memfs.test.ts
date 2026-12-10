import { beforeEach, describe, expect, it } from "vitest";
import { MemoryBackend } from "../src/engine/storage/memory-backend.js";
import {
  existsSync,
  fileCount,
  loadFromBackend,
  persistAll,
  readFile,
  readFileSync,
  rename,
  resetMemory,
  rm,
  seedFiles,
  statSync,
  useBackend,
  writeFile,
  writeFileSync,
} from "../src/engine/storage/memfs.js";
import { ROOT } from "../src/engine/storage/paths.js";

/** The synchronous POSIX core `VaultStore` relies on, plus backend round-trips. */

let backend: MemoryBackend;

beforeEach(() => {
  resetMemory();
  backend = new MemoryBackend();
  useBackend(backend);
});

describe("memfs tree", () => {
  it("writes, reads, stats and lists files synchronously", () => {
    writeFileSync(`${ROOT}/Note.md`, "# Note\n");
    expect(readFileSync(`${ROOT}/Note.md`, "utf8")).toBe("# Note\n");
    expect(existsSync(`${ROOT}/Note.md`)).toBe(true);
    expect(statSync(`${ROOT}/Note.md`).size).toBe(7);
    expect((statSync(`${ROOT}`) as { isDirectory: () => boolean }).isDirectory()).toBe(true);
    expect((statSync(`${ROOT}/Note.md`) as { isFile: () => boolean }).isFile()).toBe(true);
  });

  it("moves a directory and all its files", async () => {
    await writeFile(`${ROOT}/Dir/a.md`, "a");
    await writeFile(`${ROOT}/Dir/Sub/b.md`, "b");
    await rename(`${ROOT}/Dir`, `${ROOT}/Moved`);
    expect(existsSync(`${ROOT}/Dir`)).toBe(false);
    expect(await readFile(`${ROOT}/Moved/a.md`, "utf8")).toBe("a");
    expect(await readFile(`${ROOT}/Moved/Sub/b.md`, "utf8")).toBe("b");
  });

  it("removes a file and a directory tree", async () => {
    await writeFile(`${ROOT}/Dir/a.md`, "a");
    await writeFile(`${ROOT}/Dir/Sub/b.md`, "b");
    await rm(`${ROOT}/Dir`, { recursive: true });
    expect(existsSync(`${ROOT}/Dir`)).toBe(false);
    expect(existsSync(`${ROOT}/Dir/Sub/b.md`)).toBe(false);
  });
});

describe("memfs persistence", () => {
  it("round-trips a seed through the backend and back", async () => {
    seedFiles([
      { path: `${ROOT}/A.md`, text: "alpha" },
      { path: `${ROOT}/Dir/B.md`, text: "beta" },
    ]);
    await persistAll();
    expect(fileCount()).toBe(2);

    resetMemory();
    expect(fileCount()).toBe(0);

    useBackend(backend);
    const loaded = await loadFromBackend();
    expect(loaded).toBe(2);
    expect(readFileSync(`${ROOT}/A.md`, "utf8")).toBe("alpha");
    expect(readFileSync(`${ROOT}/Dir/B.md`, "utf8")).toBe("beta");
  });

  it("resolves writeFile only after the backend has persisted the bytes", async () => {
    const memory = new MemoryBackend();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalWrite = memory.write.bind(memory);
    let started = false;
    memory.write = async (path, file) => {
      started = true;
      await gate; // hold the persistence the way a slow OPFS write would
      await originalWrite(path, file);
    };
    useBackend(memory);

    const pending = writeFile(`${ROOT}/Slow.md`, "durable");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toBe(true);

    let resolved = false;
    void pending.then(() => {
      resolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolved).toBe(false); // the API response waits for persistence

    release();
    await pending;
    const stored = await memory.loadAll();
    expect(stored.map((entry) => entry.path)).toContain(`${ROOT}/Slow.md`);
  });

  it("mirrors async writes, renames and removals into the backend", async () => {
    await writeFile(`${ROOT}/A.md`, "alpha");
    let stored = await backend.loadAll();
    expect(stored.map((entry) => entry.path)).toEqual([`${ROOT}/A.md`]);

    await rename(`${ROOT}/A.md`, `${ROOT}/B.md`);
    stored = await backend.loadAll();
    expect(stored.map((entry) => entry.path)).toEqual([`${ROOT}/B.md`]);

    await rm(`${ROOT}/B.md`);
    expect(await backend.loadAll()).toEqual([]);
  });
});
