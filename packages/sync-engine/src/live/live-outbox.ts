/**
 * L-W1: the persisted outbox of local live updates the server has not stored yet
 * (`plan/sync-live` L-W1, §15.7 item 10).
 *
 * It lives in app data per vault and page and stores the **exact L-C1 frame** that
 * was sent, so the frame (not a plaintext copy) is what sits encrypted at rest.
 * The cleartext header's `(sender, counter)` gives the rejoin pruning rule; the
 * decrypted Y update is available on load for the shadow-doc state-vector check.
 * An entry is written **before** its frame is sent and removed only when it is
 * acknowledged (rejoin counter rule or state-vector rule). A file that cannot be
 * decrypted (rotated key, corruption) is kept; the caller logs it and takes the
 * page's normal conflict path — never a silent drop.
 *
 * Rotation (R1) is not handled here yet: the frame is stored under the epoch it
 * was sent in, and `frameForSend`-style re-encryption belongs to R1.
 */
import { randomBytes } from "../platform-crypto.js";
import { mkdir, readFile, rename, unlink, writeFile } from "../platform-fs.js";
import { dirname } from "../platform-path.js";
import { base64ToBytes, bytesToBase64 } from "../encoding.js";
import {
  LIVE_KIND_Y_UPDATE,
  decodeLivePayload,
  decryptLiveFrame,
  liveFrameHeader,
  type LiveSender,
} from "@gumply/sync-crypto";

export interface LiveOutboxEntry {
  id: string;
  sessionId: string;
  counter: number;
  epoch: number;
}

export interface LiveOutboxLoaded extends LiveOutboxEntry {
  frame: Uint8Array;
  /** The Yjs update inside the frame's encrypted payload. */
  update: Uint8Array;
}

export interface LiveOutboxDeps {
  /** The per-vault/page app-data directory; the outbox file is `<dir>/<fileId>.outbox`. */
  dir: string;
  vaultId: string;
  fileId: string;
  /** The vault key for an epoch; null when this device no longer holds it. */
  keyForEpoch: (epoch: number) => Promise<CryptoKey | null>;
  randomId?: () => string;
  /** Test seam; defaults to `fileId.outbox` under `dir`. */
  path?: string;
}

export interface LiveOutboxLoad {
  entries: LiveOutboxLoaded[];
  /** Entries that could not be decrypted; the file is kept and the caller must not drop it. */
  undecryptable: number;
}

export interface LiveOutbox {
  load(): Promise<LiveOutboxLoad>;
  /** Persist the frame before it is sent. */
  append(frame: Uint8Array, sessionId: string): Promise<LiveOutboxEntry>;
  /** Remove acknowledged entries by id. */
  remove(ids: readonly string[]): Promise<void>;
  /** Drop the whole outbox (session ended). */
  clear(): Promise<void>;
  path(): string;
}

interface StoredEntry {
  id: string;
  sessionId: string;
  frame: string; // base64 of one L-C1 live frame
}

interface StoredFile {
  version: 1;
  entries: StoredEntry[];
}

async function readStored(path: string): Promise<StoredFile> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, entries: [] };
    throw error;
  }
  const parsed = JSON.parse(raw) as StoredFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) throw new Error("bad live outbox");
  return parsed;
}

/**
 * Rejoin pruning rule 1: seeing one of this device's own frames with counter `c`
 * in the replayed `updates[]` means every own entry for that session with counter
 * ≤ `c` was stored (a socket's updates are stored in send order). Returns the ids
 * to drop.
 */
export function pruneByCounter(
  entries: ReadonlyArray<Pick<LiveOutboxEntry, "id" | "sessionId" | "counter">>,
  sessionId: string,
  ownDevice: string,
  replayedFrames: readonly Uint8Array[],
): string[] {
  let max = -1;
  for (const frame of replayedFrames) {
    let header: { sender: LiveSender; counter: number };
    try {
      header = liveFrameHeader(frame);
    } catch {
      continue;
    }
    if (header.sender.device === ownDevice && header.counter > max) max = header.counter;
  }
  if (max < 0) return [];
  return entries
    .filter((entry) => entry.sessionId === sessionId && entry.counter <= max)
    .map((entry) => entry.id);
}

export function createLiveOutbox(deps: LiveOutboxDeps): LiveOutbox {
  const path = deps.path ?? `${deps.dir}/${deps.fileId.replace(/[^A-Za-z0-9._-]/g, "_")}.outbox`;
  const newId = deps.randomId ?? (() => randomBytes(9).toString("base64url"));

  const writeAtomic = async (file: StoredFile): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
    await writeFile(tmp, JSON.stringify(file), { mode: 0o600 });
    await rename(tmp, path);
  };

  const load = async (): Promise<LiveOutboxLoad> => {
    const file = await readStored(path);
    const entries: LiveOutboxLoaded[] = [];
    let undecryptable = 0;
    for (const stored of file.entries) {
      try {
        const frame = base64ToBytes(stored.frame);
        const { epoch, counter } = liveFrameHeader(frame);
        const key = await deps.keyForEpoch(epoch);
        if (!key) {
          undecryptable += 1;
          continue;
        }
        const { payload } = await decryptLiveFrame({
          frameKey: key,
          epoch,
          frame,
          vaultId: deps.vaultId,
          fileId: deps.fileId,
          sessionId: stored.sessionId,
          kind: LIVE_KIND_Y_UPDATE,
        });
        const { body } = decodeLivePayload(payload);
        entries.push({ id: stored.id, sessionId: stored.sessionId, counter, epoch, frame, update: body });
      } catch {
        undecryptable += 1;
      }
    }
    return { entries, undecryptable };
  };

  return {
    path: () => path,
    load,
    async append(frame: Uint8Array, sessionId: string) {
      if (!(frame instanceof Uint8Array)) throw new Error("outbox frame must be a Uint8Array");
      if (typeof sessionId !== "string" || sessionId.length === 0) throw new Error("outbox session id is required");
      const { epoch, counter } = liveFrameHeader(frame);
      const id = newId();
      const file = await readStored(path);
      file.entries.push({ id, sessionId, frame: bytesToBase64(frame) });
      await writeAtomic(file);
      return { id, sessionId, counter, epoch };
    },
    async remove(ids: readonly string[]) {
      if (ids.length === 0) return;
      const drop = new Set(ids);
      const file = await readStored(path);
      file.entries = file.entries.filter((entry) => !drop.has(entry.id));
      if (file.entries.length === 0) {
        await unlink(path).catch(() => undefined);
        return;
      }
      await writeAtomic(file);
    },
    async clear() {
      await unlink(path).catch(() => undefined);
    },
  };
}
