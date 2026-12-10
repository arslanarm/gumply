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
 * Temp data files are short (`w|<uuid>` while writing, `c|<uuid>` once
 * flushed); a sibling `<id>.meta` JSON file holds the relative target path.
 * That keeps temp names bounded even for deep, non-ASCII paths, where
 * percent-encoding would otherwise push the name past a file-name limit. On
 * `init`, a complete temp pair whose target is missing is moved back into
 * place (a crash after the flush but before the move); everything else is
 * cleared, so a crash neither loses a flushed write nor piles up temps.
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
/** Suffix of the small JSON file beside a temp that names its target path. */
const META_SUFFIX = ".meta";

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
   * On boot: move a complete temp pair back if its target is missing (a crash
   * after the flush but before the move), and drop every other temp (`w` = not
   * flushed, a `c` whose target already landed, or an orphan).
   */
  private async recoverTemps(): Promise<void> {
    const tempDir = await this.root!.getDirectoryHandle(TMP_DIR).catch(() => null);
    if (!tempDir) return;
    const names = new Set<string>();
    for await (const [name, handle] of entriesOf(tempDir)) {
      if (handle.kind === "file") names.add(name);
      else await tempDir.removeEntry(name, { recursive: true }).catch(() => undefined);
    }
    for (const metaName of [...names]) {
      if (!metaName.endsWith(META_SUFFIX)) continue;
      const dataName = metaName.slice(0, -META_SUFFIX.length); // `c|<uuid>`
      let target: string | null = null;
      if (dataName.startsWith("c|") && names.has(dataName)) {
        try {
          const meta = await (await tempDir.getFileHandle(metaName)).getFile();
          const parsed = JSON.parse(new TextDecoder().decode(await meta.arrayBuffer())) as { path?: unknown };
          if (typeof parsed.path === "string" && parsed.path) target = parsed.path;
        } catch {
          target = null;
        }
      }
      if (!target) {
        await tempDir.removeEntry(metaName).catch(() => undefined);
        await tempDir.removeEntry(dataName).catch(() => undefined);
        continue;
      }
      const parent = await this.directoryFor(dirname(target), true);
      const targetName = basename(target);
      const exists = await parent
        .getFileHandle(targetName)
        .then(() => true)
        .catch(() => false);
      if (!exists) {
        try {
          const handle = await tempDir.getFileHandle(dataName);
          const movable = handle as MoveCapableFileHandle;
          if (typeof movable.move === "function") {
            await movable.move(parent, targetName);
          } else {
            const file = await (handle as FileSystemFileHandle).getFile();
            const bytes = new Uint8Array((await file.arrayBuffer()) as ArrayBuffer);
            await this.writeSync(await parent.getFileHandle(targetName, { create: true }), bytes);
          }
        } catch {
          // Leave the target alone; drop this temp pair below.
        }
      }
      await tempDir.removeEntry(dataName).catch(() => undefined);
      await tempDir.removeEntry(metaName).catch(() => undefined);
    }
    // Anything left (incomplete `w` temps, orphans) is stale.
    for (const name of names) await tempDir.removeEntry(name).catch(() => undefined);
  }

  private async writeRelative(relative: string, data: Uint8Array): Promise<void> {
    const parent = await this.directoryFor(dirname(relative), true);
    const name = basename(relative);
    const tempDir = await this.root!.getDirectoryHandle(TMP_DIR, { create: true });
    const uuid = tempId();
    const writingName = `w|${uuid}`;
    const completeName = `c|${uuid}`;
    const writingMeta = `${writingName}${META_SUFFIX}`;
    const completeMeta = `${completeName}${META_SUFFIX}`;
    const cleanup = async () => {
      for (const entry of [writingName, completeName, writingMeta, completeMeta]) {
        await tempDir.removeEntry(entry).catch(() => undefined);
      }
    };

    const temp = await tempDir.getFileHandle(writingName, { create: true });
    try {
      await this.writeSync(temp, data);
      const metaHandle = await tempDir.getFileHandle(writingMeta, { create: true });
      await this.writeSync(metaHandle, new TextEncoder().encode(JSON.stringify({ path: relative })));
    } catch (error) {
      await cleanup();
      throw error;
    }

    const movable = temp as MoveCapableFileHandle;
    if (typeof movable.move !== "function") {
      // Best effort where the engine has no move(): replace in place.
      await this.writeSync(await parent.getFileHandle(name, { create: true }), data);
      await cleanup();
      return;
    }

    try {
      // Mark the pair complete, then move the data over the target. A crash in
      // between leaves a `c` pair that `recoverTemps` puts back on the next boot.
      await movable.move(tempDir, completeName);
      const metaHandle = await tempDir.getFileHandle(writingMeta);
      await (metaHandle as MoveCapableFileHandle).move!(tempDir, completeMeta);
      await movable.move(parent, name);
      await tempDir.removeEntry(completeMeta).catch(() => undefined);
    } catch (error) {
      await cleanup();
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
