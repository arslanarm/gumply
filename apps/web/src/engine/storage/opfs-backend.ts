/**
 * The Origin Private File System backend (plan/web-app §2, B1).
 *
 * A write goes to a temp file in `<vault>/.gumply-tmp/`, is flushed, renamed to
 * a "complete" temp, and only then `move()`d over the target (an OPFS rename).
 * A tab killed mid-write leaves the previous complete file, never a truncated
 * one (B1-4). Where the engine has no `move()` at all, this falls back to
 * writing the target in place — best effort, since an OS-level kill could split
 * that.
 *
 * Temp names carry a state letter, a unique id, and the encoded target path
 * (`w|<id>|<path>` while writing, `c|<id>|<path>` once flushed). On `init`,
 * complete temps whose target is missing are moved back into place (a crash
 * after the flush but before the move), and everything else is cleared. So a
 * crash can neither lose a flushed write nor leave stale temps to pile up.
 *
 * A vault is a directory under the OPFS root, `<opfsRoot>/<vaultId>/`, with the
 * desktop layout. Directories are created on demand; empty ones are harmless.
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

/** DOM lib gap: an OPFS file handle that can rename itself (Chromium/Firefox). */
interface MoveCapableFileHandle extends FileSystemFileHandle {
  move?: (destination: FileSystemDirectoryHandle, newName: string) => Promise<void>;
}

const TMP_DIR = ".gumply-tmp";
/** A separator `encodeURIComponent` never produces, so the parts split cleanly. */
const TMP_SEP = "|";

/** A name that cannot collide with a leftover temp from an earlier session. */
function tempId(): string {
  const webCrypto = globalThis.crypto;
  if (webCrypto && typeof webCrypto.randomUUID === "function") return webCrypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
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

  constructor(
    private readonly mount: string,
    private readonly vaultId: string,
  ) {}

  async init(): Promise<void> {
    const opfs = await navigator.storage.getDirectory();
    if (this.vaultId) {
      this.root = await opfs.getDirectoryHandle(this.vaultId, { create: true });
    } else {
      this.root = opfs;
    }
    await this.recoverTemps();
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

  /**
   * On boot: move a complete temp back if its target is missing (a crash after
   * the flush but before the move), and drop every other temp (`w` = not
   * flushed, or `c` whose target already landed).
   */
  private async recoverTemps(): Promise<void> {
    const tempDir = await this.root!.getDirectoryHandle(TMP_DIR).catch(() => null);
    if (!tempDir) return;
    for await (const [name, handle] of entriesOf(tempDir)) {
      if (handle.kind !== "file") {
        await tempDir.removeEntry(name, { recursive: true }).catch(() => undefined);
        continue;
      }
      const parts = name.split(TMP_SEP);
      const state = parts[0];
      const encoded = parts[2];
      let target: string | null = null;
      if (parts.length === 3 && state === "c" && encoded) {
        try {
          target = decodeURIComponent(encoded);
        } catch {
          target = null;
        }
      }
      if (!target) {
        await tempDir.removeEntry(name).catch(() => undefined);
        continue;
      }

      const parent = await this.directoryFor(dirname(target), true);
      const targetName = basename(target);
      const exists = await parent
        .getFileHandle(targetName)
        .then(() => true)
        .catch(() => false);
      if (exists) {
        await tempDir.removeEntry(name).catch(() => undefined);
        continue;
      }
      try {
        const movable = handle as MoveCapableFileHandle;
        if (typeof movable.move === "function") {
          await movable.move(parent, targetName);
        } else {
          const file = await (handle as FileSystemFileHandle).getFile();
          const bytes = new Uint8Array((await file.arrayBuffer()) as ArrayBuffer);
          await this.writeSync(await parent.getFileHandle(targetName, { create: true }), bytes);
          await tempDir.removeEntry(name).catch(() => undefined);
        }
      } catch {
        await tempDir.removeEntry(name).catch(() => undefined);
      }
    }
  }

  private async writeRelative(relative: string, data: Uint8Array): Promise<void> {
    const parent = await this.directoryFor(dirname(relative), true);
    const name = basename(relative);
    const tempDir = await this.root!.getDirectoryHandle(TMP_DIR, { create: true });
    const id = tempId();
    const encoded = encodeURIComponent(relative);

    // Write to a "w" temp (not recoverable: it may be a partial write).
    const writingName = `w${TMP_SEP}${id}${TMP_SEP}${encoded}`;
    const temp = await tempDir.getFileHandle(writingName, { create: true });
    try {
      await this.writeSync(temp, data);
    } catch (error) {
      await tempDir.removeEntry(writingName).catch(() => undefined);
      throw error;
    }

    const movable = temp as MoveCapableFileHandle;
    if (typeof movable.move !== "function") {
      // Best effort where the engine has no move(): replace in place.
      await this.writeSync(await parent.getFileHandle(name, { create: true }), data);
      await tempDir.removeEntry(writingName).catch(() => undefined);
      return;
    }

    // Mark the temp complete, then move it over the target. A crash in between
    // leaves a "c" temp that `recoverTemps` puts back on the next boot.
    const completeName = `c${TMP_SEP}${id}${TMP_SEP}${encoded}`;
    try {
      await movable.move(tempDir, completeName);
      await movable.move(parent, name);
    } catch (error) {
      await tempDir.removeEntry(writingName).catch(() => undefined);
      await tempDir.removeEntry(completeName).catch(() => undefined);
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
