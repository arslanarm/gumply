import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpfsBackend } from "../src/engine/storage/opfs-backend.js";

/**
 * B1-4: an OPFS write goes to a temp file and is `move()`d over the target, so
 * a failure before the move leaves the previous complete file. These fakes
 * mirror the slice of the File System Access API the backend uses; the second
 * test would fail a truncate-target-in-place implementation.
 */

interface FakeFile {
  data: Uint8Array;
  mtime: number;
  failWrite?: boolean;
  failMove?: boolean;
}

class FakeAccess {
  constructor(private readonly file: FakeFile) {}

  truncate(size: number): void {
    this.file.data = this.file.data.slice(0, size);
  }

  write(buffer: Uint8Array, options?: { at?: number }): number {
    const at = options?.at ?? this.file.data.length;
    const next = new Uint8Array(Math.max(this.file.data.length, at + buffer.length));
    next.set(this.file.data);
    next.set(buffer, at);
    this.file.data = next;
    return buffer.length;
  }

  flush(): void {}
  close(): void {}
}

class FakeFileHandle {
  readonly kind = "file" as const;
  name: string;

  constructor(
    private readonly file: FakeFile,
    private dir: FakeDir,
    name: string,
  ) {
    this.name = name;
  }

  async createSyncAccessHandle(): Promise<FakeAccess> {
    if (this.file.failWrite) throw new Error("simulated write failure");
    return new FakeAccess(this.file);
  }

  async getFile(): Promise<{ lastModified: number; arrayBuffer: () => Promise<ArrayBuffer> }> {
    const file = this.file;
    return {
      lastModified: file.mtime,
      arrayBuffer: async () => file.data.slice().buffer,
    };
  }

  async move(destination: FakeDir, name: string): Promise<void> {
    if (this.file.failMove) throw new Error("simulated move failure");
    destination.files.set(name, this.file);
    this.dir.files.delete(this.name);
    this.dir = destination;
    this.name = name;
  }
}

class FakeDir {
  readonly kind = "directory" as const;
  readonly files = new Map<string, FakeFile>();
  readonly dirs = new Map<string, FakeDir>();

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDir> {
    if (!name || name === "." || name === ".." || name.includes("/")) throw new TypeError("Name is not allowed.");
    let dir = this.dirs.get(name);
    if (!dir) {
      if (!options?.create) throw Object.assign(new Error("NotFound"), { name: "NotFoundError" });
      dir = new FakeDir();
      this.dirs.set(name, dir);
    }
    return dir;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeFileHandle> {
    if (!name || name === "." || name === ".." || name.includes("/")) throw new TypeError("Name is not allowed.");
    let file = this.files.get(name);
    if (!file) {
      if (!options?.create) throw Object.assign(new Error("NotFound"), { name: "NotFoundError" });
      file = { data: new Uint8Array(), mtime: 1 };
      this.files.set(name, file);
    }
    return new FakeFileHandle(file, this, name);
  }

  async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
    if (this.dirs.has(name)) {
      if (!options?.recursive) throw new Error("is a directory");
      this.dirs.delete(name);
      return;
    }
    if (!this.files.delete(name)) throw Object.assign(new Error("NotFound"), { name: "NotFoundError" });
  }

  async *entries(): AsyncGenerator<[string, FakeDir | FakeFileHandle]> {
    for (const [name, file] of this.files) yield [name, new FakeFileHandle(file, this, name)];
    for (const [name, dir] of this.dirs) yield [name, dir];
  }
}

let opfsRoot: FakeDir;

beforeEach(() => {
  opfsRoot = new FakeDir();
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => opfsRoot } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function vaultDir(): FakeDir {
  return opfsRoot.dirs.get("v1")!;
}

describe("OPFS backend atomic writes (B1-4)", () => {
  it("writes through a temp file, moves it into place and leaves no temp behind", async () => {
    const backend = new OpfsBackend("/vault", "v1");
    await backend.init();

    await backend.write("/vault/Dir/Note.md", {
      data: new TextEncoder().encode("hello"),
      mtimeMs: 1,
      birthtimeMs: 1,
    });

    const loaded = await backend.loadAll();
    expect(loaded.map((entry) => entry.path)).toEqual(["/vault/Dir/Note.md"]);
    expect(new TextDecoder().decode(loaded[0]!.file.data)).toBe("hello");
    expect(vaultDir().dirs.get(".gumply-tmp")!.files.size).toBe(0);
  });

  it("keeps the previous bytes when the write fails before the move", async () => {
    const backend = new OpfsBackend("/vault", "v1");
    await backend.init();

    // An existing complete file...
    await backend.write("/vault/Note.md", { data: new TextEncoder().encode("old"), mtimeMs: 1, birthtimeMs: 1 });

    // ...and a write that dies while filling the temp file.
    const tempDir = vaultDir().dirs.get(".gumply-tmp")!;
    const original = tempDir.getFileHandle.bind(tempDir);
    tempDir.getFileHandle = async (name: string, options?: { create?: boolean }) => {
      const handle = await original(name, options);
      handle.createSyncAccessHandle = async () => {
        throw new Error("simulated crash before the move");
      };
      return handle;
    };

    await expect(
      backend.write("/vault/Note.md", { data: new TextEncoder().encode("new-content"), mtimeMs: 2, birthtimeMs: 1 }),
    ).rejects.toThrow(/simulated crash/);

    // The target still holds the complete old file: a truncate-in-place
    // implementation would have destroyed it.
    const loaded = await backend.loadAll();
    expect(new TextDecoder().decode(loaded[0]!.file.data)).toBe("old");
  });

  it("keeps the old target when move() itself fails, and drops the temp", async () => {
    const backend = new OpfsBackend("/vault", "v1");
    await backend.init();
    await backend.write("/vault/Note.md", { data: new TextEncoder().encode("old"), mtimeMs: 1, birthtimeMs: 1 });

    const tempDir = vaultDir().dirs.get(".gumply-tmp")!;
    const original = tempDir.getFileHandle.bind(tempDir);
    tempDir.getFileHandle = async (name: string, options?: { create?: boolean }) => {
      const handle = await original(name, options);
      handle.move = async () => {
        throw new Error("simulated move failure");
      };
      return handle;
    };

    await expect(
      backend.write("/vault/Note.md", { data: new TextEncoder().encode("new-content"), mtimeMs: 2, birthtimeMs: 1 }),
    ).rejects.toThrow(/simulated move failure/);

    const loaded = await backend.loadAll();
    expect(new TextDecoder().decode(loaded[0]!.file.data)).toBe("old");
    expect(tempDir.files.size).toBe(0); // the failed temp is removed, not left behind
  });

  it("uses a unique temp name for every write", async () => {
    const backend = new OpfsBackend("/vault", "v1");
    await backend.init();
    await backend.write("/vault/A.md", { data: new TextEncoder().encode("a"), mtimeMs: 1, birthtimeMs: 1 });

    const tempDir = vaultDir().dirs.get(".gumply-tmp")!;
    const names: string[] = [];
    const original = tempDir.getFileHandle.bind(tempDir);
    tempDir.getFileHandle = async (name: string, options?: { create?: boolean }) => {
      if (name.startsWith("w|") && !name.endsWith(".meta")) names.push(name);
      return original(name, options);
    };

    await backend.write("/vault/B.md", { data: new TextEncoder().encode("b"), mtimeMs: 1, birthtimeMs: 1 });
    await backend.write("/vault/C.md", { data: new TextEncoder().encode("c"), mtimeMs: 1, birthtimeMs: 1 });
    expect(names).toHaveLength(2);
    expect(names[0]).not.toBe(names[1]);
  });

  it("recovers a complete temp whose target is missing on init", async () => {
    const backend = new OpfsBackend("/vault", "v1");
    await backend.init();
    const tempDir = await vaultDir().getDirectoryHandle(".gumply-tmp", { create: true });
    await tempDir.getFileHandle("c|recover-me", { create: true });
    tempDir.files.get("c|recover-me")!.data = new TextEncoder().encode("recovered");
    await tempDir.getFileHandle("c|recover-me.meta", { create: true });
    tempDir.files.get("c|recover-me.meta")!.data = new TextEncoder().encode(JSON.stringify({ path: "Dir/Note.md" }));

    const reopened = new OpfsBackend("/vault", "v1");
    await reopened.init();
    const loaded = await reopened.loadAll();
    const recovered = loaded.find((entry) => entry.path === "/vault/Dir/Note.md");
    expect(recovered).toBeDefined();
    expect(new TextDecoder().decode(recovered!.file.data)).toBe("recovered");
  });

  it("clears an incomplete temp and a complete temp whose target already exists", async () => {
    const backend = new OpfsBackend("/vault", "v1");
    await backend.init();
    await backend.write("/vault/Note.md", { data: new TextEncoder().encode("current"), mtimeMs: 1, birthtimeMs: 1 });
    const tempDir = await vaultDir().getDirectoryHandle(".gumply-tmp", { create: true });
    await tempDir.getFileHandle("w|partial", { create: true });
    await tempDir.getFileHandle("c|stale", { create: true });
    tempDir.files.get("c|stale")!.data = new TextEncoder().encode("stale");
    await tempDir.getFileHandle("c|stale.meta", { create: true });
    tempDir.files.get("c|stale.meta")!.data = new TextEncoder().encode(JSON.stringify({ path: "Note.md" }));

    const reopened = new OpfsBackend("/vault", "v1");
    await reopened.init();
    const loaded = await reopened.loadAll();
    expect(loaded).toHaveLength(1);
    expect(new TextDecoder().decode(loaded[0]!.file.data)).toBe("current");
    expect(vaultDir().dirs.get(".gumply-tmp")!.files.size).toBe(0);
  });

  it("keeps the temp name short for a deep Cyrillic path", async () => {
    const backend = new OpfsBackend("/vault", "v1");
    await backend.init();
    await backend.write("/vault/Seed.md", { data: new TextEncoder().encode("seed"), mtimeMs: 1, birthtimeMs: 1 });
    const tempDir = vaultDir().dirs.get(".gumply-tmp")!;
    const tempNames: string[] = [];
    const original = tempDir.getFileHandle.bind(tempDir);
    tempDir.getFileHandle = async (name: string, options?: { create?: boolean }) => {
      if (name.startsWith("w|")) tempNames.push(name);
      return original(name, options);
    };
    const deep = "Проекты/2026/Клиенты/Документы/Итоги года по клиенту номер двадцать два.md";
    await backend.write(`/vault/${deep}`, { data: new TextEncoder().encode("deep"), mtimeMs: 1, birthtimeMs: 1 });
    const dataName = tempNames.find((name) => !name.endsWith(".meta"));
    const metaName = tempNames.find((name) => name.endsWith(".meta"));
    expect(dataName?.startsWith("w|")).toBe(true);
    expect(metaName?.startsWith("w|")).toBe(true);
    expect(dataName!.length).toBeLessThan(64);
    expect(metaName!.length).toBeLessThan(64);
    expect((await backend.loadAll()).some((entry) => entry.path === `/vault/${deep}`)).toBe(true);
  });

  it("clears stale temp files on init", async () => {
    const backend = new OpfsBackend("/vault", "v1");
    await backend.init();
    const tempDir = await vaultDir().getDirectoryHandle(".gumply-tmp", { create: true });
    await tempDir.getFileHandle("stale.tmp", { create: true });

    const reopened = new OpfsBackend("/vault", "v1");
    await reopened.init();
    expect(vaultDir().dirs.get(".gumply-tmp")!.files.size).toBe(0);
  });
});
