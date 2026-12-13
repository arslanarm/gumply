/**
 * L-W1: the persisted outbox of local live updates the server has not stored yet
 * (`plan/sync-live` L-W1, §15.7 item 10).
 *
 * It lives in app data per vault and page and stores the **exact L-C1 frame** that
 * was sent, so the frame (not a plaintext copy) is what sits encrypted at rest.
 * The cleartext header's `(sender, counter)` gives the rejoin pruning rule; the
 * decrypted Y update is available on load for the shadow-doc state-vector check.
 * An entry is written right after its frame is sent (#ew4nn2je: a disk write must not delay
 * the keys) and removed only when it is acknowledged (rejoin counter rule or state-vector
 * rule), or once the session's end commit is stored. A file that cannot be
 * decrypted (rotated key, corruption) is kept; the caller logs it and takes the
 * page's normal conflict path — never a silent drop.
 * #5tuxvscu: an entry may carry `saved: true`: this device's page file was proven, after the
 * entry's session stopped here, to hold the text of the room doc the entry came from (the file
 * hashes to the editor's left report, `live-stamp.ts`). Only entries that were in the outbox when
 * the session stopped are marked; a later one never is. A later join of another room drops a room
 * whose entries are all saved, and keeps any other earlier room as a copy. The field is optional:
 * an older reader ignores it and drops an earlier room's entries as it always did.
 *
 * Rotation (R1) is not handled here yet: the frame is stored under the epoch it
 * was sent in, and `frameForSend`-style re-encryption belongs to R1.
 */
import { randomBytes } from "../platform-crypto.js";
import { atomicWrite } from "../fs-retry.js";
import { readFile, unlink } from "../platform-fs.js";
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
  /** #ew4nn2je: a resume's whole session state, not this device's own edits; never merged by compaction. */
  full?: true;
  /** #5tuxvscu: the page file is proven to hold this entry's text (see the file comment). */
  saved?: true;
}

/** One sent frame to save. */
export interface LiveOutboxSent {
  frame: Uint8Array;
  sessionId: string;
  full?: boolean;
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
  /** Save one frame (a session saves the frames it sent with `appendAll`). */
  append(frame: Uint8Array, sessionId: string): Promise<LiveOutboxEntry>;
  /** #ew4nn2je: save several sent frames in one write, in order. */
  appendAll(frames: readonly LiveOutboxSent[]): Promise<LiveOutboxEntry[]>;
  /** Remove acknowledged entries by id. */
  remove(ids: readonly string[]): Promise<void>;
  /** #5tuxvscu: the ids of a session's entries, without decrypting them. */
  ids(sessionId: string): Promise<string[]>;
  /** #5tuxvscu: mark these entries `saved` (those still there); returns how many were marked. */
  markSaved(ids: readonly string[]): Promise<number>;
  /** #ew4nn2je: drop every entry of a session (its text is stored). */
  removeSession(sessionId: string): Promise<void>;
  /** #ew4nn2je: put one frame in place of the entries `ids` (compaction), in one write. */
  replace(ids: readonly string[], frame: Uint8Array, sessionId: string): Promise<LiveOutboxEntry>;
  /** How many entries the outbox holds. */
  size(): Promise<number>;
  /** Drop the whole outbox (session ended). */
  clear(): Promise<void>;
  path(): string;
}

interface StoredEntry {
  id: string;
  sessionId: string;
  frame: string; // base64 of one L-C1 live frame
  /** Optional, so a file stays readable both ways across versions. */
  full?: true;
  /** #5tuxvscu: optional too; an older reader ignores it. */
  saved?: true;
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
    await atomicWrite(path, JSON.stringify(file));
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
        entries.push({ id: stored.id, sessionId: stored.sessionId, counter, epoch, frame, update: body, ...(stored.full === true ? { full: true as const } : {}), ...(stored.saved === true ? { saved: true as const } : {}) });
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
    async appendAll(frames: readonly LiveOutboxSent[]) {
      const added: LiveOutboxEntry[] = [];
      for (const { frame, sessionId, full } of frames) {
        if (!(frame instanceof Uint8Array)) throw new Error("outbox frame must be a Uint8Array");
        if (typeof sessionId !== "string" || sessionId.length === 0) throw new Error("outbox session id is required");
        const { epoch, counter } = liveFrameHeader(frame);
        added.push({ id: newId(), sessionId, counter, epoch, ...(full ? { full: true as const } : {}) });
      }
      if (added.length === 0) return added;
      const file = await readStored(path);
      frames.forEach(({ frame }, i) => {
        const entry = added[i]!;
        file.entries.push({ id: entry.id, sessionId: entry.sessionId, frame: bytesToBase64(frame), ...(entry.full ? { full: true as const } : {}) });
      });
      await writeAtomic(file);
      return added;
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
    async ids(sessionId: string) {
      return (await readStored(path)).entries.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.id);
    },
    async markSaved(ids: readonly string[]) {
      const mark = new Set(ids);
      const file = await readStored(path);
      let marked = 0;
      for (const entry of file.entries) {
        if (!mark.has(entry.id) || entry.saved === true) continue;
        entry.saved = true;
        marked += 1;
      }
      if (marked > 0) await writeAtomic(file);
      return marked;
    },
    async removeSession(sessionId: string) {
      const file = await readStored(path);
      const kept = file.entries.filter((entry) => entry.sessionId !== sessionId);
      if (kept.length === file.entries.length) return;
      if (kept.length === 0) {
        await unlink(path).catch(() => undefined);
        return;
      }
      await writeAtomic({ ...file, entries: kept });
    },
    async replace(ids: readonly string[], frame: Uint8Array, sessionId: string) {
      const { epoch, counter } = liveFrameHeader(frame);
      const drop = new Set(ids);
      const file = await readStored(path);
      const id = newId();
      file.entries = [...file.entries.filter((entry) => !drop.has(entry.id)), { id, sessionId, frame: bytesToBase64(frame) }];
      await writeAtomic(file);
      return { id, sessionId, counter, epoch };
    },
    async size() {
      return (await readStored(path)).entries.length;
    },
    async clear() {
      await unlink(path).catch(() => undefined);
    },
  };
}
