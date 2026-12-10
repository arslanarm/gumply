/**
 * L-W2: a live session's own Yjs state, persisted so a crash can resume it.
 *
 * `<userData>/sync/<vault id>/live/<page key>.ydoc`, written atomically (temp file → fsync →
 * rename), kept at most 24 h, and deleted when the session ends. Writes are coalesced by the
 * caller (at most one per 250 ms, on local updates). It does **not** replace L-W1's outbox.
 */
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

export const LIVE_DOC_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface LiveDocStoreDeps {
  dir: string;
  pageKey: string;
  now?: () => Date;
  maxAgeMs?: number;
  /** Test seam: runs after the temp file is written and before the rename (throw = crash there). */
  beforeRename?: (temp: string, final: string) => Promise<void>;
}

function keyName(pageKey: string): string {
  return pageKey.replace(/[^A-Za-z0-9._-]/g, "_");
}

export class LiveDocStore {
  readonly path: string;
  private readonly maxAgeMs: number;
  private readonly now: () => Date;

  constructor(private readonly deps: LiveDocStoreDeps) {
    this.path = join(deps.dir, `${keyName(deps.pageKey)}.ydoc`);
    this.now = deps.now ?? (() => new Date());
    this.maxAgeMs = deps.maxAgeMs ?? LIVE_DOC_MAX_AGE_MS;
  }

  /** The stored state, or null when absent or older than 24 h (an old one is discarded). */
  async load(): Promise<Uint8Array | null> {
    try {
      const info = await stat(this.path);
      if (this.now().getTime() - info.mtimeMs > this.maxAgeMs) {
        await this.delete();
        return null;
      }
      return new Uint8Array(await readFile(this.path));
    } catch {
      return null;
    }
  }

  /** Write the full state atomically: temp file, fsync, rename. */
  async write(state: Uint8Array): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    const handle = await open(temp, "w", 0o600);
    try {
      await handle.writeFile(state);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await this.deps.beforeRename?.(temp, this.path);
      await rename(temp, this.path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  async delete(): Promise<void> {
    await unlink(this.path).catch(() => undefined);
  }
}
