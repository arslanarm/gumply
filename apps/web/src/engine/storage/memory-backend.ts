import type { LoadedFile, StoredFile, VaultStorageBackend } from "./backend.js";

/** An in-memory backend: no persistence. Used by unit tests and as a last resort. */
export class MemoryBackend implements VaultStorageBackend {
  readonly kind = "memory" as const;
  private readonly files = new Map<string, StoredFile>();

  async init(): Promise<void> {
    // Nothing to open.
  }

  async loadAll(): Promise<LoadedFile[]> {
    return [...this.files.entries()].map(([path, file]) => ({ path, file: clone(file) }));
  }

  async write(path: string, file: StoredFile): Promise<void> {
    this.files.set(path, clone(file));
  }

  async move(from: string, to: string, file: StoredFile): Promise<void> {
    this.files.delete(from);
    this.files.set(to, clone(file));
  }

  async remove(paths: readonly string[]): Promise<void> {
    for (const path of paths) this.files.delete(path);
  }

  async writeAll(entries: readonly LoadedFile[]): Promise<void> {
    this.files.clear();
    for (const { path, file } of entries) this.files.set(path, clone(file));
  }
}

function clone(file: StoredFile): StoredFile {
  return { data: new Uint8Array(file.data), mtimeMs: file.mtimeMs, birthtimeMs: file.birthtimeMs };
}
