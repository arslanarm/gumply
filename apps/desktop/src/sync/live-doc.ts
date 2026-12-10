/**
 * L-W2: a live session's own Yjs state, persisted so a crash can resume it.
 *
 * `<userData>/sync/<vault id>/live/<page key>.ydoc`, written atomically (temp file → fsync →
 * rename), kept at most 24 h, and deleted when the session ends. The file carries the session
 * id it belongs to (a JSON header line) so a stale state is never resumed into a new session.
 * Writes are coalesced by the caller (≤1 per 250 ms) and serialised here; a delete waits for an
 * in-flight write and blocks later ones. It does **not** replace L-W1's outbox.
 */
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

export const LIVE_DOC_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface LiveDocState {
  state: Uint8Array;
  sessionId: string;
}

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

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class LiveDocStore {
  readonly path: string;
  private readonly maxAgeMs: number;
  private readonly now: () => Date;
  private chain: Promise<unknown> = Promise.resolve();
  private done = false;

  constructor(private readonly deps: LiveDocStoreDeps) {
    this.path = join(deps.dir, `${keyName(deps.pageKey)}.ydoc`);
    this.now = deps.now ?? (() => new Date());
    this.maxAgeMs = deps.maxAgeMs ?? LIVE_DOC_MAX_AGE_MS;
  }

  /** The stored state + session id, or null when absent, older than 24 h, or unreadable. */
  load(): Promise<LiveDocState | null> {
    return this.chain.then(() => this.readNow()) as Promise<LiveDocState | null>;
  }

  /** Write the full state with its session id, atomically: temp file, fsync, rename. */
  write(state: Uint8Array, sessionId: string): Promise<void> {
    const run = this.chain.then(async () => {
      if (this.done) return;
      await this.writeNow(state, sessionId);
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Wait for any in-flight write, delete, and refuse later writes. */
  delete(): Promise<void> {
    const run = this.chain.then(async () => {
      this.done = true;
      await unlink(this.path).catch(() => undefined);
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async readNow(): Promise<LiveDocState | null> {
    try {
      const info = await stat(this.path);
      if (this.now().getTime() - info.mtimeMs > this.maxAgeMs) {
        await unlink(this.path).catch(() => undefined);
        return null;
      }
      const bytes = new Uint8Array(await readFile(this.path));
      const newline = bytes.indexOf(0x0a);
      if (newline <= 0) return null;
      const header = JSON.parse(decoder.decode(bytes.subarray(0, newline))) as { sessionId?: unknown };
      if (typeof header.sessionId !== "string") return null;
      return { state: bytes.subarray(newline + 1), sessionId: header.sessionId };
    } catch {
      return null;
    }
  }

  private async writeNow(state: Uint8Array, sessionId: string): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const header = encoder.encode(`${JSON.stringify({ v: 1, sessionId })}\n`);
    const body = new Uint8Array(header.length + state.length);
    body.set(header, 0);
    body.set(state, header.length);
    const temp = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    const handle = await open(temp, "w", 0o600);
    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await this.deps.beforeRename?.(temp, this.path);
      if (this.done) {
        await unlink(temp).catch(() => undefined);
        return;
      }
      await rename(temp, this.path);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }
}
