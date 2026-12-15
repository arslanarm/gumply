/**
 * L-W1: the main-process bridge transport for live editing (`plan/sync-live` §15.3.2).
 *
 * The renderer speaks path-based `sync.live.*` commands and gets `kind:"live"` events that carry
 * both `path` and `sessionId` (so it can subscribe by path before `open` and filter by the
 * session id once known). It never holds a socket or a key. This maps the commands onto
 * `LiveSessions` (join/seed/replay/replay-refusal/outbox) with a `LivePage` backed by the
 * renderer: local updates arrive as commands, remote updates and resets leave as events.
 */
import { startLiveSession, type LiveJoinCompare, type LiveKey, type LivePage, type LivePeer, type LiveSession } from "./live-sessions.js";
import type { DeviceSocket } from "./device-socket.js";
import type { LiveOutbox } from "./live-outbox.js";
import { base64ToBytes, bytesToBase64 } from "../encoding.js";
import { parseLeftReport, type LeftRoom } from "./live-stamp.js";
import { errorCode } from "../log-place.js";

/**
 * #5tuxvscu: live editing can be opened now (the bridge is up and its socket open). For no page in
 * particular: a page whose open failed for want of a connection opens again on it.
 */
export type LiveReadyEvent = { kind: "live"; event: "ready" };

/** Every event carries `path` too: the renderer subscribes by path **before** it calls `open`. */
export type LiveBridgeEvent = LiveReadyEvent | LivePageEvent;

export type LivePageEvent = {
  kind: "live";
  path: string;
  sessionId: string;
  event:
    | "joined"
    | "reset"
    | "update"
    | "awareness"
    | "peer"
    | "offline"
    | "online"
    | "diverged"
    | "ended"
    | "closed";
  role?: "seed" | "bind";
  update?: string;
  awareness?: string;
  device?: string;
  deviceName?: string;
  peerEvent?: "joined" | "left";
  seq?: number;
  copyPath?: string;
  /** For `event:"ended"`: `refused` when this device's rejoin or update was refused, not a room that ended. */
  reason?: "refused";
  /** The server's error code for a refused join or rejoin (#sy2rben6). */
  code?: string;
};

export interface LiveBridgeDeps {
  socket: DeviceSocket;
  identity: { account: string; device: string; deviceName: string };
  vaultId: string;
  frameKey: () => Promise<LiveKey>;
  outboxFor: (fileId: string) => LiveOutbox;
  emit: (event: LiveBridgeEvent) => void;
  log?: (code: string) => void;
  /** Run before joining: ensure the page is synced (commit if ahead). */
  prepare?: () => Promise<void>;
  /** Write the page through autosave before the end commit. */
  flush?: () => Promise<void>;
  /** Run one engine round and return the commit seq (the last editor's). */
  commit?: () => Promise<{ seq: number }>;
  /** L-W1-6: mark/clear the page a live session holds so rounds leave it alone. */
  onPageOpen?: (path: string) => void;
  onPageClose?: (path: string) => void;
  /** #kzkvfbg7: a held page's file moved (`moved`): the page is held, and watched, under `to` now. */
  onPageMoved?: (from: string, to: string) => void;
  /**
   * This device left a room that may go on without it, with its last save written: note what the
   * file holds. Coming back, only a file that differs from that has changes of its own.
   */
  onLeft?: (info: { path: string; fileId: string; sessionId: string }) => Promise<void> | void;
  /**
   * #2cfkvgw7: the page's editor, closing it, reported its room doc's state vector and the hash of
   * the text it wrote from it (`live/live-stamp.ts`), here with the room's id; null when it reported
   * none that can be used. Given before the page is released, so the round that follows has it.
   */
  onLeftRoom?: (path: string, room: LeftRoom | null) => void;
  /**
   * #5tuxvscu: the hash of the page file's text, as the editor's left report hashes the text it
   * wrote (`pageTextHash`); null when there is no file. With it, a closed page whose file is that
   * text has its room's outbox entries marked saved: a later room then needs no copy of them.
   */
  fileTextHash?: (path: string) => Promise<string | null>;
  /** §3.2.3: end a session after this long with no local edit (default 30 s). */
  endIdleMs?: number;
  /**
   * L-E3b seam: before a reset, L-E3's mapper can claim it as "mapped" (skips the copy). "gone":
   * the page was closed meanwhile, so nothing was compared, and nothing will replace the file.
   */
  mapBeforeReset?: (info: LiveJoinCompare & { path: string; key: string; fileId: string }) =>
    | "mapped"
    | "unmapped"
    | "gone"
    | undefined
    | Promise<"mapped" | "unmapped" | "gone" | undefined>;
  /** L-E3b seam: forwards an outside edit from main's watcher to the session's mapper. */
  onOutsideWrite?: (info: { sessionId: string; bytes: Uint8Array; path: string; key: string; fileId: string }) => Promise<string | null | void> | string | null | void;
  /** L-W2: the crash-safe `.ydoc` store for a page key (the session's merged state). */
  docFor?: (pageKey: string) => {
    load(): Promise<{ state: Uint8Array; sessionId: string } | null>;
    write(state: Uint8Array, sessionId: string): Promise<void>;
    delete(): Promise<void>;
  };
  /**
   * #8f59xcxa: this device's part in a session is over (it ended it, the room ended, or it left).
   * `peers` are the other devices its decrypted frames named; main saves a "Live with" version.
   */
  onSessionEnd?: (info: { path: string; fileId: string; peers: LivePeer[] }) => Promise<void> | void;
  /**
   * This device left a page without an end commit of its own: run a round, so that what rounds
   * put off while the page was held is handled now, not at the next unrelated trigger.
   */
  onReleased?: () => Promise<unknown> | void;
  /** A fresh joiner's local file differs: History `before-sync` + a conflict copy, then bind. */
  onBeforeBind?: (info: { path: string; fileId: string; serverState: Uint8Array }) => Promise<string | null | void>;
  /** #5tuxvscu: keep a room state's own text as a conflict copy (the page's earlier, unstored typing). */
  keepState?: (info: { path: string; key: string; fileId: string; state: Uint8Array }) => Promise<string | null | void>;
}

export interface LiveBridge {
  /** #itkqkghg: the vault this bridge belongs to (the caller's vault must still be current). */
  readonly vaultId: string;
  /** Join a page's room; resolves with the room id and the seed/bind role. */
  open(input: { path: string; fileId: string; readOnly: boolean }): Promise<{ sessionId: string; role: "seed" | "bind" }>;
  /** A local Yjs update from the renderer (the seed for role `seed`). */
  update(path: string, update: string): void;
  /** A local awareness/cursor update. */
  awareness(path: string, awareness: string): void;
  /** Leave the room (page closed); `left`: the editor's `{ v, sv, hash }` report of its room doc. */
  close(path: string, left?: unknown): void;
  /** L-E3b seam: report an outside edit of a live page's file (its path now) to the session's mapper. */
  outsideWrite(path: string, bytes: Uint8Array): Promise<void>;
  /**
   * #kzkvfbg7: the file of a live page moved from `from` to `to`. The session goes on, still under
   * the path its editor opened it with (the editor isn't reloaded); what it reads, holds and
   * watches is the file at `to` now. Returns the editors' paths of the sessions that moved.
   */
  moved(from: string, to: string): string[];
  /** The last editor settles: flush, one engine round, then `live.end`. */
  end(path: string): Promise<void>;
  /** Resolves once every page it left is noted (`onLeft`). */
  closeAll(): Promise<void>;
}

const RELEASE_FLUSH_MS = 5_000;

const encode = bytesToBase64;
const decode = base64ToBytes;

class BridgePage implements LivePage {
  private readonly listeners = new Set<(update: Uint8Array) => void>();
  constructor(
    private readonly emit: (event: LiveBridgeEvent) => void,
    private readonly sessionId: () => string,
    private readonly path: string,
  ) {}
  // No `encodeState`: the renderer builds the Y doc and sends its first update as the seed.
  resetTo(state: Uint8Array): void {
    this.emit({ kind: "live", path: this.path, sessionId: this.sessionId(), event: "reset", update: encode(state) });
  }
  applyUpdate(update: Uint8Array): void {
    this.emit({ kind: "live", path: this.path, sessionId: this.sessionId(), event: "update", update: encode(update) });
  }
  onLocalUpdate(listener: (update: Uint8Array) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  deliver(update: Uint8Array): void {
    for (const listener of this.listeners) listener(update);
  }
}

/**
 * Where a session's file is. `path` (the map key, and every event's) is what the page's editor
 * opened it with; the file may have moved since (#kzkvfbg7).
 */
interface Where {
  file: string;
}

interface Entry {
  session: LiveSession;
  page: BridgePage;
  path: string;
  where: Where;
  fileId: string;
  readOnly: boolean;
  /** False while the file hasn't been compared with the room: it may hold changes of its own. */
  compared: () => boolean;
}

export function createLiveBridge(deps: LiveBridgeDeps): LiveBridge {
  const sessions = new Map<string, Entry>();
  /**
   * #5tuxvscu: a page whose room ended while it was open: its editor's report comes on close.
   * #78f6j9t9: `reported` tells the release waiting for that report that it came.
   */
  const endedSessions = new Map<string, { session: LiveSession; reported: () => void; where: Where }>();

  /**
   * #5tuxvscu: once the page's saves are in, if the file's text is what the editor serialized from
   * its doc (its left report), the stopped room's entries that doc holds are in the file: mark them.
   * Anything else (no report, another text, the file not there yet) marks nothing: a copy is kept.
   */
  const confirmSaved = (path: string, session: LiveSession, report: { sv: Uint8Array; hash: string }): void => {
    void Promise.resolve()
      .then(() => deps.flush?.())
      .then(() => deps.fileTextHash!(path))
      .then((now) => {
        if (now !== report.hash) return deps.log?.("live_saved_unproven");
        return session.markSaved(report.sv);
      })
      .catch((error) => deps.log?.(`live_saved_check_failed:${errorCode(error)}`));
  };
  let ending: (path: string) => Promise<void>; // key: path
  /** #4qkzg8zp: opens still waiting for the room; closing the page ends one. */
  const opening = new Map<string, LiveSession>();
  /** Pages being left: opening one again waits for its `onLeft` before comparing the file. */
  const leaving = new Map<string, Promise<void>>();

  /** Before the page is released: a round may then bring in changes the room doesn't have. */
  const left = (entry: Entry, saved?: Promise<unknown>): Promise<void> => {
    const sessionId = entry.session.sessionId();
    if (!deps.onLeft || !sessionId || !entry.compared()) return Promise.resolve();
    const note = async (): Promise<void> => deps.onLeft!({ path: entry.where.file, fileId: entry.fileId, sessionId });
    const done: Promise<void> = (saved ? saved.then(note) : note())
      .catch((error) => deps.log?.(`live_left_failed:${errorCode(error)}`))
      .then(() => { if (leaving.get(entry.path) === done) leaving.delete(entry.path); });
    leaving.set(entry.path, done);
    return done;
  };

  /** #8f59xcxa: record the session in History once this device is done with it (never throws). */
  const concluded = (entry: Entry): void => {
    if (!deps.onSessionEnd) return;
    const peers = entry.session.peers();
    if (peers.length === 0) return;
    void Promise.resolve()
      .then(() => deps.onSessionEnd!({ path: entry.where.file, fileId: entry.fileId, peers }))
      .catch((error) => deps.log?.(`live_history_failed:${errorCode(error)}`));
  };

  /**
   * Give a left page back to sync rounds. The editor's last save goes first: a round that read
   * the file before it would merge with a half-saved page.
   */
  const release = (entry: Entry, roomEnded?: Promise<void>): void => {
    const free = (): void => {
      // Opened again meanwhile: the new session holds the page.
      if (!sessions.has(entry.path)) deps.onPageClose?.(entry.where.file);
      void Promise.resolve()
        .then(() => deps.onReleased?.())
        .catch((error) => deps.log?.(`live_release_round_failed:${errorCode(error)}`));
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A window that never answers must not keep the page out of sync for good.
    const waited = new Promise<void>((resolve) => { timer = setTimeout(resolve, RELEASE_FLUSH_MS); });
    // #78f6j9t9: the room ended under the page: its editor's report of the room comes first, so
    // the round after the release has it (as when the editor closes the page).
    const steps = Promise.all([deps.flush?.().catch(() => undefined), roomEnded]);
    const saved = Promise.race([steps, waited]).then(() => clearTimeout(timer));
    void (roomEnded ? saved : left(entry, saved).then(() => saved)).then(free);
  };

  deps.socket.onDown(() => {
    for (const entry of sessions.values()) {
      deps.emit({ kind: "live", path: entry.path, sessionId: entry.session.sessionId() ?? "", event: "offline" });
    }
  });
  // #5tuxvscu: a page that couldn't open for want of a connection (or of this bridge) opens now.
  if (deps.socket.isOpen()) deps.emit({ kind: "live", event: "ready" });
  deps.socket.onOpen((reconnected) => {
    deps.emit({ kind: "live", event: "ready" });
    if (!reconnected) return;
    for (const entry of sessions.values()) {
      deps.emit({ kind: "live", path: entry.path, sessionId: entry.session.sessionId() ?? "", event: "online" });
    }
  });

  ending = async (path: string): Promise<void> => {
    const entry = sessions.get(path);
    if (!entry) return;
    try {
      await entry.session.finish();
    } catch (error) {
      // The session is still live; keep the page excluded and retry on the next idle/close.
      if (sessions.get(path) === entry) deps.onPageOpen?.(entry.where.file);
      throw error;
    }
    // Opened again meanwhile: the page is the new session's, and the room goes on in it.
    if (sessions.get(path) === entry) {
      sessions.delete(path);
      deps.emit({ kind: "live", path, sessionId: entry.session.sessionId() ?? "", event: "closed" });
    }
    concluded(entry);
  };

  return {
    vaultId: deps.vaultId,
    async open({ path, fileId, readOnly }) {
      // Replacing an existing session for this path must not leak it (or its exclusion).
      // #4qkzg8zp: with no connection the join can't be sent; the page stays a normal page, now.
      if (!deps.socket.isOpen()) throw Object.assign(new Error("offline"), { code: "offline" });
      const existing = sessions.get(path);
      // #kzkvfbg7: the session under this name is a moved page's, still open in its editor. Another
      // page opened here stays a normal page (its editor says so) rather than end that session.
      if (existing && existing.where.file !== path) throw Object.assign(new Error("page_moved"), { code: "page_moved" });
      opening.get(path)?.stop();
      if (existing) {
        existing.session.stop();
        deps.onPageClose?.(existing.where.file);
        sessions.delete(path);
      }
      const where: Where = { file: path };
      let sid = "";
      let seeded = false;
      let role: "seed" | "bind" = "bind";
      let compared = !deps.mapBeforeReset;
      const page = new BridgePage(deps.emit, () => sid, path);
      const session = startLiveSession({
        socket: deps.socket,
        identity: deps.identity,
        vaultId: deps.vaultId,
        fileId,
        page,
        outbox: deps.outboxFor(fileId),
        ...(deps.docFor ? { doc: deps.docFor(fileId) } : {}),
        ...(deps.mapBeforeReset
          ? { mapBeforeReset: async (info: LiveJoinCompare) => {
              await leaving.get(path);
              const result = await deps.mapBeforeReset!({ ...info, path: where.file, key: path, fileId });
              if (result === "gone") return "mapped" as const;
              compared = true;
              return result;
            } }
          : {}),
        ...(deps.onOutsideWrite
          ? { onOutsideWrite: async (info: { sessionId: string; bytes: Uint8Array }) => {
              const copyPath = await deps.onOutsideWrite!({ ...info, path: where.file, key: path, fileId });
              if (typeof copyPath === "string") deps.emit({ kind: "live", path, sessionId: sid, event: "diverged", copyPath });
            } }
          : {}),
        frameKey: deps.frameKey,
        log: deps.log,
        onSession: (id) => {
          sid = id;
        },
        ...(readOnly ? { seedAllowed: false, readOnly: true } : {}),
        ...(deps.endIdleMs !== undefined ? { endIdleMs: deps.endIdleMs } : {}),
        onIdleEnd: () => { void ending(path).catch(() => undefined); },
        onJoined: (info) => {
          seeded = info.seed;
          if (readOnly && info.seed) return;
          role = info.seed ? "seed" : "bind";
          deps.emit({ kind: "live", path, sessionId: info.sessionId, event: "joined", role });
        },
        onAwareness: (info) =>
          deps.emit({ kind: "live", path, sessionId: sid, event: "awareness", device: info.device, deviceName: info.deviceName, awareness: encode(info.update) }),
        onPeer: (info) => deps.emit({ kind: "live", path, sessionId: sid, event: "peer", device: info.device, peerEvent: info.event }),
        onEnded: (seq, reason, code) => {
          // The room ended (or changed): stop and release the live page so the next open is clean.
          // #78f6j9t9: stopped before the page hears it, so its report (sent on `ended`) finds it.
          const entry = sessions.get(path);
          let reported: Promise<void> | undefined;
          if (entry) {
            entry.session.stop();
            sessions.delete(path);
            reported = new Promise<void>((resolve) => endedSessions.set(path, { session: entry.session, reported: resolve, where }));
          }
          deps.emit({ kind: "live", path, sessionId: sid, event: "ended", seq, ...(reason ? { reason } : {}), ...(code ? { code } : {}) });
          if (!entry) return;
          deps.emit({ kind: "live", path, sessionId: sid, event: "closed" });
          release(entry, reported);
          concluded(entry);
        },
        ...(deps.prepare ? { prepare: deps.prepare } : {}),
        flush: async () => {
          await deps.flush?.();
          const entry = sessions.get(path);
          // The server may refuse the end (another device committed last): the room goes on then.
          if (entry?.session === session) await left(entry);
          // §3.2.3: the end commit must include the live page, so release the exclusion first.
          // Unless the page was opened again meanwhile: the new session holds it (and whatever
          // took this session out of the map released the page then).
          if (entry?.session === session) deps.onPageClose?.(where.file);
        },
        ...(deps.commit ? { commit: deps.commit } : {}),
        ...(deps.onBeforeBind ? { onBeforeBind: (serverState: Uint8Array) => deps.onBeforeBind!({ path: where.file, fileId, serverState }) } : {}),
        ...(deps.keepState ? { keepState: (state: Uint8Array) => deps.keepState!({ path: where.file, key: path, fileId, state }) } : {}),
        onDiverged: (copyPath) => deps.emit({ kind: "live", path, sessionId: sid, event: "diverged", copyPath }),
      });
      opening.set(path, session);
      try {
        await session.start();
      } catch (error) {
        // Offline, closed while waiting, or refused: nothing of it may stay subscribed.
        session.stop();
        throw error;
      } finally {
        if (opening.get(path) === session) opening.delete(path);
      }
      if (readOnly && seeded) {
        session.stop();
        throw Object.assign(new Error("no_session"), { code: "no_session" });
      }
      sid = session.sessionId() ?? sid;
      const entry: Entry = { session, page, path, where, fileId, readOnly, compared: () => compared || seeded };
      sessions.set(path, entry);
      // Only a started session excludes the page from sync rounds; a failed/refused open must
      // leave the page syncing normally.
      deps.onPageOpen?.(where.file);
      return { sessionId: sid, role };
    },
    update(path, update) {
      sessions.get(path)?.page.deliver(decode(update));
    },
    awareness(path, awareness) {
      sessions.get(path)?.session.awareness(decode(awareness));
    },
    async outsideWrite(path, bytes) {
      // L-E3b seam: main's watcher calls this when the file changes outside a live session.
      for (const entry of sessions.values()) if (entry.where.file === path) await entry.session.outsideWrite(bytes);
    },
    moved(from, to) {
      const keys: string[] = [];
      for (const entry of sessions.values()) {
        if (entry.where.file !== from) continue;
        entry.where.file = to;
        keys.push(entry.path);
      }
      // A page whose room ended under it: its editor's report is still to come, for the file.
      for (const ended of endedSessions.values()) if (ended.where.file === from) ended.where.file = to;
      if (keys.length > 0) deps.onPageMoved?.(from, to);
      return keys;
    },
    close(path, left) {
      const entry = sessions.get(path);
      const report = parseLeftReport(left);
      const ended = endedSessions.get(path);
      endedSessions.delete(path);
      const stopped = entry?.session ?? ended?.session;
      const file = entry?.where.file ?? ended?.where.file ?? path;
      // #78f6j9t9: a page whose room ended under it reports that room.
      const room = stopped?.sessionId();
      deps.onLeftRoom?.(file, report && room ? { room, ...report } : null);
      ended?.reported();
      if (report && stopped && deps.fileTextHash) confirmSaved(file, stopped, report);
      if (!entry) {
        // The page was closed, or gave up waiting, before the room answered.
        opening.get(path)?.stop();
        return;
      }
      // L-W2 "last close": the last editor ends at once (commit then live.end); others leave.
      if (!entry.readOnly && entry.session.madeLastEdit()) {
        // If the end commit fails, fall back to a plain close so the page is not left excluded.
        void ending(path).catch(() => {
          deps.log?.("live_close_end_failed");
          // Opened again meanwhile: the new session is not this one to close.
          if (sessions.get(path) !== entry) return;
          entry.session.stop();
          sessions.delete(path);
          deps.emit({ kind: "live", path, sessionId: entry.session.sessionId() ?? "", event: "closed" });
          release(entry);
          concluded(entry);
        });
        return;
      }
      entry.session.stop();
      sessions.delete(path);
      deps.emit({ kind: "live", path, sessionId: entry.session.sessionId() ?? "", event: "closed" });
      release(entry);
      concluded(entry);
    },
    async end(path) {
      await ending(path);
    },
    async closeAll() {
      const noted: Array<Promise<void>> = [];
      for (const entry of sessions.values()) {
        entry.session.stop();
        // No flush first: the window may be closing, and waiting for it could keep the app from
        // quitting. A save after the note makes the file look changed on coming back, but what was
        // typed is in the room or the outbox, so it's found there. At worst that's a needless copy.
        noted.push(left(entry));
        deps.onPageClose?.(entry.where.file);
        deps.emit({ kind: "live", path: entry.path, sessionId: entry.session.sessionId() ?? "", event: "closed" });
      }
      sessions.clear();
      await Promise.all(noted);
    },
  };
}
