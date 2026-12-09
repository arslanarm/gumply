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
});
