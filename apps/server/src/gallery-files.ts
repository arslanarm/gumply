/**
 * Gallery file metadata (#6iqdzmnp): each image's dimensions and mtime, from
 * the file header, cached under the server's state dir and never in the vault.
 *
 * The gallery shows originals (no resize, @lead's ruling), so the only thing
 * worth caching is what lets the masonry lay out before an image loads: its
 * width and height. A cache entry is valid while the file's mtime and size are
 * unchanged, so an edited or replaced image is read again. Entries unused for
 * 30 days are pruned on save. Nothing here writes into the vault.
 */
import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { imageDimensions } from "@gumply/core";
import { serverStateDir } from "./instance-id.js";

/** Enough for a PNG/GIF/WebP/BMP header, an SVG's opening tag, and a JPEG's SOF after EXIF. */
const HEADER_BYTES = 256 * 1024;
const CACHE_VERSION = 1;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 5_000;
const READ_CONCURRENCY = 32;

interface Entry {
  mtimeMs: number;
  size: number;
  width: number | null;
  height: number | null;
  /** When this entry was last checked (for the age prune). */
  checkedAt: number;
}

interface CacheFile {
  version: number;
  vault: string;
  entries: Record<string, Entry>;
}

export interface GalleryFileInfo {
  width: number | null;
  height: number | null;
  /** ISO of the file's modification time. */
  fileModified: string;
}

/** Read the first bytes of a file without loading a large image into memory. */
async function readHead(file: string, size: number): Promise<Uint8Array | null> {
  const handle = await open(file, "r");
  try {
    const length = Math.min(size, HEADER_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export class GalleryFiles {
  private readonly vault: string;
  private readonly file: string;
  private entries = new Map<string, Entry>();
  private loaded = false;
  private dirty = false;
  /** Header reads so far; a second call for unchanged files adds none. */
  private headerReads = 0;

  constructor(
    private readonly root: string,
    private readonly stateDir: string = serverStateDir(),
  ) {
    this.vault = createHash("sha256").update(root).digest("hex");
    this.file = join(stateDir, "gallery", `${this.vault}.json`);
  }

  /** The cache file, for tests and cleanup. */
  get stateFile(): string {
    return this.file;
  }

  /** How many image headers this instance has read. */
  get reads(): number {
    return this.headerReads;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as Partial<CacheFile>;
      if (parsed.version !== CACHE_VERSION || parsed.vault !== this.vault || !parsed.entries) return;
      for (const [path, entry] of Object.entries(parsed.entries)) {
        if (
          entry &&
          typeof entry.mtimeMs === "number" &&
          typeof entry.size === "number" &&
          typeof entry.checkedAt === "number"
        ) {
          this.entries.set(path, entry);
        }
      }
    } catch {
      // Missing or unreadable: start empty.
    }
  }

  /**
   * Dimensions and mtime for the given vault paths. Files that no longer exist
   * are left out; unreadable headers give null dimensions but keep the mtime.
   */
  async metadata(paths: readonly string[]): Promise<Map<string, GalleryFileInfo>> {
    await this.load();
    const out = new Map<string, GalleryFileInfo>();
    const unique = [...new Set(paths)];
    const now = Date.now();
    const seen = new Set<string>();

    for (let index = 0; index < unique.length; index += READ_CONCURRENCY) {
      await Promise.all(
        unique.slice(index, index + READ_CONCURRENCY).map(async (path) => {
          const info = await stat(join(this.root, path)).catch(() => null);
          if (!info || !info.isFile()) return;
          seen.add(path);
          const cached = this.entries.get(path);
          let width = cached?.width ?? null;
          let height = cached?.height ?? null;
          if (!cached || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
            this.headerReads += 1;
            const head = await readHead(join(this.root, path), info.size).catch(() => null);
            const size = head ? imageDimensions(head) : null;
            width = size?.width ?? null;
            height = size?.height ?? null;
            this.dirty = true;
          } else if (now - cached.checkedAt > 24 * 60 * 60 * 1000) {
            this.dirty = true;
          }
          this.entries.set(path, { mtimeMs: info.mtimeMs, size: info.size, width, height, checkedAt: now });
          out.set(path, { width, height, fileModified: new Date(info.mtimeMs).toISOString() });
        }),
      );
    }

    // Keep the cache bounded: drop entries no longer used and older than 30 days,
    // and cap the rest by age if a vault has an unusual number of images.
    let removed = false;
    for (const [path, entry] of this.entries) {
      if (!seen.has(path) && now - entry.checkedAt > MAX_AGE_MS) {
        this.entries.delete(path);
        removed = true;
      }
    }
    if (this.entries.size > MAX_ENTRIES) {
      // Never evict a path this scan just saw: otherwise a vault with more
      // images than the cap evicts (and then re-reads) the seen ones on every
      // call, including every infinite-scroll page. Cap the unseen instead.
      const overflow = this.entries.size - MAX_ENTRIES;
      const unseen = [...this.entries.entries()]
        .filter(([path]) => !seen.has(path))
        .sort((a, b) => a[1].checkedAt - b[1].checkedAt);
      for (const [path] of unseen.slice(0, overflow)) {
        this.entries.delete(path);
        removed = true;
      }
    }
    if (this.dirty || removed) await this.save();
    return out;
  }

  private async save(): Promise<void> {
    const data: CacheFile = { version: CACHE_VERSION, vault: this.vault, entries: Object.fromEntries(this.entries) };
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    try {
      await mkdir(join(this.stateDir, "gallery"), { recursive: true });
      await writeFile(temp, JSON.stringify(data));
      await rename(temp, this.file);
      this.dirty = false;
    } catch {
      await unlink(temp).catch(() => {});
    }
  }
}
