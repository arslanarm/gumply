/**
 * The Origin Private File System backend (plan/web-app §2, B1).
 *
 * A write goes to a temp file first, is flushed, and is then `move()`d over the
 * target (an OPFS rename), so a tab killed mid-write leaves the previous
 * complete file, never a truncated one (B1-4). Where the engine has no
 * `move()` at all, this falls back to writing the target in place — best
 * effort, since an OS-level kill could split that.
 *
 * A vault is a directory under the OPFS root, `<opfsRoot>/<vaultId>/`, with the
 * desktop layout. Directories are created on demand; empty ones are harmless.
 * Temp files live in `<vault>/.gumply-tmp/`, are never loaded, and are cleared
 * on init so a crash cannot leave them to pile up.
 */

import type { LoadedFile, StoredFile, VaultStorageBackend } from "./backend.js";
import { dirname, basename } from "../shims/path.js";

/** DOM lib gap: async iteration over a directory's entries. */
interface IterableDirectoryHandle extends FileSystemDirectoryHandle {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
}

async function* entriesOf(dir: FileSystemDirectoryHandle): AsyncGenerator<[string, FileSystemHandle]> {
  for await (const entry of (dir as IterableDirectoryHandle).entries()) yield entry;
}

/** DOM lib gap: an OPFS file handle that can rename itself (Chromium). */
interface MoveCapableFileHandle extends FileSystemFileHandle {
  move?: (destination: FileSystemDirectoryHandle, newName: string) => Promise<void>;
}

const TMP_DIR = ".gumply-tmp";

/** Test hooks; the Worker enables `beforeMove` only for its e2e pause test. */
export interface OpfsWriteHooks {
  /** Called after the temp file is flushed, before it is moved over the target. */
  beforeMove?: (data: Uint8Array, path: string) => Promise<void>;
}

/** True when this Worker can write OPFS files synchronously. */
export function opfsSyncAccessSupported(): boolean {
  if (typeof navigator === "undefined" || typeof navigator.storage?.getDirectory !== "function") return false;
  const fileHandle = (globalThis as { FileSystemFileHandle?: { prototype?: object } }).FileSystemFileHandle;
  return Boolean(fileHandle?.prototype && "createSyncAccessHandle" in fileHandle.prototype);
}

export class OpfsBackend implements VaultStorageBackend {
  readonly kind = "opfs" as const;
  private root: FileSystemDirectoryHandle | null = null;
  private tempCounter = 0;

  constructor(
    private readonly mount: string,
    private readonly vaultId: string,
    private readonly hooks: OpfsWriteHooks = {},
  ) {}

  async init(): Promise<void> {
    const opfs = await navigator.storage.getDirectory();
    if (this.vaultId) {
      this.root = await opfs.getDirectoryHandle(this.vaultId, { create: true });
    } else {
      this.root = opfs;
    }
    // A killed Worker may leave a flushed temp behind; it was never moved, so
    // the target is intact. Drop the stale temp(s) rather than reuse names.
    await this.root.removeEntry(TMP_DIR, { recursive: true }).catch(() => undefined);
  }

  /** `/vault/Dir/Note.md` → `Dir/Note.md` (the store's mount prefix stripped). */
  private relative(path: string): string {
    if (path === this.mount || path === `${this.mount}/`) return "";
    if (path.startsWith(`${this.mount}/`)) return path.slice(this.mount.length + 1);
    return path.replace(/^\/+/, "");
  }

  private async directoryFor(relative: string, create: boolean): Promise<FileSystemDirectoryHandle> {
    let dir = this.root!;
    // `dirname("Note.md")` is "." — the root, not a directory named "." (OPFS
    // rejects that name).
    for (const segment of relative.split("/")) {
      if (!segment || segment === "." || segment === "..") continue;
      dir = await dir.getDirectoryHandle(segment, { create });
    }
    return dir;
  }

  /** `truncate → write → flush` on one handle, synchronously once acquired. */
  private async writeSync(handle: FileSystemFileHandle, data: Uint8Array): Promise<void> {
    const access = await handle.createSyncAccessHandle();
    try {
      access.truncate(0);
      access.write(data, { at: 0 });
      access.flush();
    } finally {
      access.close();
    }
  }

  private async writeRelative(relative: string, data: Uint8Array): Promise<void> {
    const parent = await this.directoryFor(dirname(relative), true);
    const name = basename(relative);

    // Write to a temp file, then rename it over the target: a reload between
    // the two leaves the old complete file, not a half-written one (B1-4).
    const tempDir = await this.root!.getDirectoryHandle(TMP_DIR, { create: true });
    const tempName = `${this.tempCounter++}.tmp`;
    const temp = await tempDir.getFileHandle(tempName, { create: true });
    await this.writeSync(temp, data);

    await this.hooks.beforeMove?.(data, relative);

    const movable = temp as MoveCapableFileHandle;
    if (!movable.move) {
      // Best effort where the engine has no move(): replace in place.
      await this.writeSync(await parent.getFileHandle(name, { create: true }), data);
      await tempDir.removeEntry(tempName).catch(() => undefined);
      return;
    }
    try {
      // Chromium and Firefox replace an existing file atomically here. On
      // failure the old target is untouched; drop the temp and surface it.
      await movable.move(parent, name);
    } catch (error) {
      await tempDir.removeEntry(tempName).catch(() => undefined);
      throw error;
    }
  }

  private async removeRelative(relative: string): Promise<void> {
    const parent = await this.directoryFor(dirname(relative), false).catch(() => null);
    if (!parent) return;
    await parent.removeEntry(basename(relative)).catch(() => undefined);
  }

  async loadAll(): Promise<LoadedFile[]> {
    const files: LoadedFile[] = [];
    const visit = async (dir: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
      for await (const [name, handle] of entriesOf(dir)) {
        if (name === TMP_DIR) continue;
        if (handle.kind === "directory") {
          await visit(handle as FileSystemDirectoryHandle, `${prefix}${name}/`);
          continue;
        }
        const fileHandle = handle as FileSystemFileHandle;
        const file = await fileHandle.getFile();
        const data = new Uint8Array(await file.arrayBuffer());
        // OPFS does not keep a birth time; the last modification is the closest
        // we have (the engine only needs a stable mtime for conflict checks).
        const mtimeMs = file.lastModified;
        files.push({ path: `${this.mount}/${prefix}${name}`, file: { data, mtimeMs, birthtimeMs: mtimeMs } });
      }
    };
    await visit(this.root!, "");
    return files;
  }

  async write(path: string, file: StoredFile): Promise<void> {
    await this.writeRelative(this.relative(path), file.data);
  }

  async move(from: string, to: string, file: StoredFile): Promise<void> {
    // The temp + move in `write` makes the new path complete before the old is
    // removed, so neither path is ever half-written (B1-4).
    await this.write(to, file);
    await this.removeRelative(this.relative(from));
  }

  async remove(paths: readonly string[]): Promise<void> {
    for (const path of paths) await this.removeRelative(this.relative(path));
  }

  async writeAll(entries: readonly LoadedFile[]): Promise<void> {
    for await (const [name] of entriesOf(this.root!)) {
      await this.root!.removeEntry(name, { recursive: true }).catch(() => undefined);
    }
    for (const { path, file } of entries) await this.write(path, file);
  }
}
