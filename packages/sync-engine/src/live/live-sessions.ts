/**
 * L-W1: the live-session service in the desktop main process (`plan/sync-live` L-W1).
 *
 * It joins a page's room over the shared `DeviceSocket`, encrypts/decrypts L-C1 frames
 * with the vault key, seeds when the server asks, replays stored updates by index plus the
 * persisted outbox on rejoin, refuses replayed counters, and relays awareness. The editor
 * stays behind the `LivePage` port (L-E2 fills it in the renderer over the bridge); these
 * tests use a plain Yjs page.
 */
import * as Y from "yjs";
import {
  decodeLivePayload,
  decryptLiveFrame,
  encodeLivePayload,
  encryptLiveFrame,
  liveFrameHeader,
  LIVE_KIND_AWARENESS,
  LIVE_KIND_SNAPSHOT,
  LIVE_KIND_Y_UPDATE,
  type LiveFrameKind,
  type LiveSender,
} from "@gumply/sync-crypto";
import { decodeLiveMessage, encodeLiveMessage, LIVE_AWARENESS, LIVE_AWARENESS_OUT, LIVE_END, LIVE_SNAPSHOT, LIVE_ENDED, LIVE_ERROR, LIVE_JOIN, LIVE_JOINED, LIVE_LEAVE, LIVE_PEER, LIVE_UPDATE, LIVE_UPDATE_OUT } from "./live-wire.js";
import type { DeviceSocket } from "./device-socket.js";
import { pruneByCounter, type LiveOutbox, type LiveOutboxSent } from "./live-outbox.js";

/**
 * #ew4nn2je: every read and write of one page's outbox file, in the order asked, across all the
 * sessions this process opens on the page (a page opened again gets a new session while the old
 * one's saves may still be running). Each is a read-modify-write of the whole file: two at once
 * would lose one's entries, and a join reading it ahead of a save would miss a frame to resend.
 */
const outboxTurns = new Map<string, Promise<unknown>>();
export function inOutboxTurn<T>(path: string, run: () => Promise<T>): Promise<T> {
  const before = outboxTurns.get(path) ?? Promise.resolve();
  const turn = before.then(run, run);
  const tail = turn.catch(() => undefined);
  outboxTurns.set(path, tail);
  void tail.then(() => {
    if (outboxTurns.get(path) === tail) outboxTurns.delete(path);
  });
  return turn;
}

/** An error's name (`QuotaExceededError`, `NotFoundError`, …) for a log code; never its message. */
export const errorName = (error: unknown): string => (error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "Error");
import { pruneByStateVector, serverStateUpdate } from "./live-outbox-prune.js";
import { base64ToBytes } from "../encoding.js";
import { liveLagStats, systemClock, type LiveClock } from "./live-lag.js";
import { errorCode, logCode } from "../log-place.js";

export interface LivePage {
  /**
   * The full document as one Yjs update (the seed). Optional: a bridge page (L-E2) builds the
   * Y doc in the renderer and sends it as its first local update, so main need not ask.
   */
  encodeState?(): Uint8Array;
  /** Replace local state with a full server state (a joiner must not merge its own copy). */
  resetTo(state: Uint8Array): void;
  /** Apply an incremental remote Y update. */
  applyUpdate(update: Uint8Array): void;
  /** Local edits, already de-duplicated from `applyUpdate`/`resetTo`. */
  onLocalUpdate(listener: (update: Uint8Array) => void): () => void;
}

export interface LiveIdentity {
  account: string;
  device: string;
  deviceName: string;
}

export interface LiveKey {
  epoch: number;
  key: CryptoKey;
}

/** What a joiner's file is compared with before the room's text replaces it. */
export interface LiveJoinCompare {
  sessionId: string;
  rejoin: boolean;
  serverState: Uint8Array;
  /** The room's updates from its first one, the text it started from; null if compacted away. */
  history: Uint8Array[] | null;
}

export interface LiveSessionsDeps {
  socket: DeviceSocket;
  identity: LiveIdentity;
  vaultId: string;
  fileId: string;
  page: LivePage;
  outbox: LiveOutbox;
  /** The vault's current frame key and epoch. */
  frameKey: () => Promise<LiveKey>;
  /** A read-only member never seeds a new session (the server must already have one). */
  seedAllowed?: boolean;
  /** A read member is receive-only on this device: never send updates/awareness/snapshots. */
  readOnly?: boolean;
  /** §3.2.3: end after this long with no edit in the session (default 30 s). */
  endIdleMs?: number;
  /** Called when this device made the last edit and the session has been idle. */
  onIdleEnd?: () => void;
  /**
   * #tazsvybk: quiet never ends a room another device is in. One heard from this recently (an
   * update, or the awareness heartbeat it sends every 15 s) counts as in it (default 90 s): a
   * joiner is never told who was there before it.
   */
  presentMs?: number;
  /**
   * #tazsvybk: a room with no update this long ends even with others in it, so a page left open
   * on two devices is stored after at most this much quiet (default 10 min). Awareness doesn't count.
   */
  quietCapMs?: number;
  /** #ew4nn2je: past this many outbox entries, this session's are merged into one (default 64). */
  outboxCompactAt?: number;
  /** Time for presence, the idle end and the lag log (guidelines §2); the system clock when not given. */
  clock?: LiveClock;
  /**
   * #k45ep9f4: no idle end this long after another device left the room. Its connection may only
   * have dropped: it comes back with what it typed meanwhile, and the room must still be there to
   * take it (default 2 min).
   */
  awayGraceMs?: number;
  /**
   * L-E3b seam: consulted before a reset/merge replaces local state. `"mapped"` means L-E3's
   * diff3 mapping already carried the local file in, so L-W1's History+copy path is skipped;
   * `"unmapped"`/undefined keeps L-W1's safe start.
   */
  mapBeforeReset?: (info: LiveJoinCompare) =>
    | "mapped"
    | "unmapped"
    | undefined
    | Promise<"mapped" | "unmapped" | undefined>;
  /** L-E3b seam: main's watcher reports an outside edit during a session (bytes to map). */
  onOutsideWrite?: (info: { sessionId: string; bytes: Uint8Array }) => Promise<void> | void;
  /** L-W2: the session's `.ydoc` (crash-safe merged state; never the outbox). */
  doc?: {
    load(): Promise<{ state: Uint8Array; sessionId: string } | null>;
    write(state: Uint8Array, sessionId: string): Promise<void>;
    delete(): Promise<void>;
  };
  /** Run before the join: ensure the page's file equals the manifest version (commit if ahead). */
  prepare?: () => Promise<void>;
  /** Write the page through autosave before the end commit. */
  flush?: () => Promise<void>;
  /** Run one engine round for the page and return the commit's seq (the last editor's). */
  commit?: () => Promise<{ seq: number }>;
  /**
   * A fresh joiner whose local file differs from the session: snapshot its bytes to History
   * `before-sync` and keep a conflict copy, *before* the document is replaced. (Mapping the diff
   * into the Y doc is L-E3; this is the safe first-slice rule.)
   */
  onBeforeBind?: (serverState: Uint8Array) => Promise<string | null | void>;
  /**
   * #5tuxvscu: keep a room state's text as a conflict copy (its path back), for what this device
   * typed in an earlier room that the room never stored. Without it, or when it fails, those entries
   * stay in the outbox: they are never dropped unkept.
   */
  keepState?: (state: Uint8Array) => Promise<string | null | void>;
  /** The vault-relative path of the conflict copy holding this device's bytes (L-U2 `diverged`). */
  onDiverged?: (copyPath: string) => void;
  log?: (code: string) => void;
  /** The room id, available *before* the reset/replay is applied (for the bridge). */
  onSession?: (sessionId: string) => void;
  onJoined?: (info: { sessionId: string; seed: boolean }) => void;
  onPeer?: (info: { device: string; event: "joined" | "left" }) => void;
  onAwareness?: (info: { device: string; deviceName: string; update: Uint8Array }) => void;
  /** The room ended with a commit seq (another device, or after our own `end`). */
  /** `refused`: a rejoin was refused for good; the page can't be live now (#k45ep9f4). */
  onEnded?: (seq: number, reason?: "refused", code?: string) => void;
}

export interface LiveSession {
  start(): Promise<void>;
  stop(): void;
  /** Send `live.end` bound to the ending device's commit seq, then stop (no leave). */
  end(seq: number): void;
  /** The end sequence: flush autosave, run one engine round, then `live.end` with its seq. */
  finish(): Promise<void>;
  /** Relay one awareness/cursor update (not stored by the server). */
  awareness(update: Uint8Array): void;
  /** L-W2 "last close": did this device make the session's most recent edit? */
  madeLastEdit(): boolean;
  /** L-E3b: an outside edit from main's watcher, for the mapper (L-W2 leaves the seam). */
  outsideWrite(bytes: Uint8Array): Promise<void> | void;
  /** Compact the room up to `upTo` (absolute index) with a snapshot of the current state. */
  snapshot(upTo: number, state?: Uint8Array): Promise<void>;
  sessionId(): string | undefined;
  /**
   * #5tuxvscu: this device's page file is proven to hold the text of the editor's doc whose state
   * vector is `sv`. Of the entries this session had in the outbox when it stopped (never a later
   * one), those whose update that doc holds are marked `saved`. An entry of the same room the doc
   * never took in (an earlier visit's, a resent one) is not. Nothing before `stop()`.
   */
  markSaved(sv: Uint8Array): Promise<void>;
  /** The absolute index of the last stored update applied. */
  lastApplied(): number;
  /** #8f59xcxa: the other devices seen in this session (from decrypted frames), for History. */
  peers(): LivePeer[];
}

/** Another device in a live session, as its decrypted frames named it (never a self-reported name). */
export interface LivePeer {
  account: string;
  device: string;
  deviceName: string;
}

interface JoinedHeader {
  vault?: string;
  fileId?: string;
  sessionId: string;
  seed: boolean;
  baseIndex: number;
  updates: string[];
  snapshot: string | null;
}

/** Server-sent base64; the url-safe alphabet too, as `Buffer` decoded it on the desktop. */
function b64(value: string): Uint8Array {
  return base64ToBytes(value.replace(/-/g, "+").replace(/_/g, "/"));
}

export function startLiveSession(deps: LiveSessionsDeps): LiveSession {
  const { socket, identity, vaultId, fileId, page, outbox } = deps;
  let stopped = false;
  /** #5tuxvscu: the ids of this session's outbox entries when it stopped (see `markSaved`). */
  let stoppedEntries: Promise<string[]> | null = null;
  let session: string | undefined;
  let counter = 0;
  let applied = -1;
  let hasJoined = false;
  /** Joined a room whose first text hasn't reached the server yet: compare when it comes. */
  let awaitingFirst = false;
  const seen = new Map<string, number>();
  let sendChain: Promise<void> = Promise.resolve();
  let recvChain: Promise<void> = Promise.resolve();
  let joining = false;
  /**
   * #ew4nn2je: settles when the current join has resent the outbox. Keys typed meanwhile wait for
   * it: sent first, they'd carry newer counters than the resent frames, and the other devices drop
   * a frame whose counter they have already passed.
   */
  let joinDone: Promise<void> = Promise.resolve();
  let lastEditBy: string | null = null;
  /** #7d9z4jjh: presence and idle time (and the lag log's) on one clock, a fake one in tests (§2). */
  const clock = deps.clock ?? systemClock;
  let idleTimer: unknown = null;
  const idleMs = deps.endIdleMs ?? 30_000;
  const awayGraceMs = deps.awayGraceMs ?? 120_000;
  /** Other devices that left the room and haven't come back, with when they left. */
  const awayPeers = new Map<string, number>();
  const presentMs = deps.presentMs ?? 90_000;
  const quietCapMs = deps.quietCapMs ?? 600_000;
  /** When the session's last update (local or remote) was made. */
  let lastEditAt = clock.now();
  /** When each other device was last heard from in the room, or announced in it (#tazsvybk). */
  const heard = new Map<string, number>();
  const othersPresent = (): boolean => presentCount() > 0;
  /** #7d9z4jjh: how many other devices count as here now. */
  const presentCount = (): number => {
    const now = clock.now();
    let count = 0;
    for (const at of heard.values()) if (now - at < presentMs) count += 1;
    return count;
  };
  /** #7d9z4jjh: presence and idle codes carry counts only: no device, page or person (§1.3). */
  const presence = (event: string): void => deps.log?.(`live_presence:${event}:present=${presentCount()}:away=${awayPeers.size}`);
  /** The connection went since this device joined, and the room hasn't taken it back yet. */
  let away = false;
  /** The first join has answered (a later `live.error` for a join is a rejoin's). */
  let startSettled = false;
  let sessionDoc = new Y.Doc();
  let docTimer: ReturnType<typeof setTimeout> | null = null;
  let docDirty = false;
  let resumed = false;
  let resumeState: Uint8Array | null = null;
  let resumeSessionId: string | null = null;
  let resendFrames = 0;
  let resendBytes = 0;
  const queuedRecv: Array<{ kind: LiveFrameKind; frame: Uint8Array; index?: number; arrivedAt?: number }> = [];
  const unsubscribers: Array<() => void> = [];
  let resolveStart: (() => void) | null = null;
  let rejectStart: ((error: Error) => void) | null = null;
  const started = new Promise<void>((resolve, reject) => {
    resolveStart = resolve;
    rejectStart = reject;
  });
  // Stopped before `start` was awaited: no unhandled rejection.
  started.catch(() => undefined);
  /** #4qkzg8zp: a first join that can't reach the server ends at once, and the page stays a normal one. */
  const offline = (): Error => Object.assign(new Error("offline"), { code: "offline" });
  const joinId = `join-${identity.device}-${Math.random().toString(36).slice(2)}`;

  const sender: LiveSender = { account: identity.account, device: identity.device };
  const peers = new Map<string, LivePeer>();

  const nextCounter = (): number => {
    const value = counter;
    counter += 1;
    return value;
  };

  const clearIdle = (): void => {
    if (idleTimer) clock.clearTimeout(idleTimer);
    idleTimer = null;
  };
  const scheduleIdle = (): void => {
    clearIdle();
    if (!deps.onIdleEnd || stopped) return;
    armIdle(idleMs);
  };
  const armIdle = (ms: number): void => {
    idleTimer = clock.setTimeout(() => {
      idleTimer = null;
      if (stopped || !session || deps.readOnly) return;
      // #k45ep9f4: cut off, this device can't know what the others typed: the rejoin decides.
      if (away) return presence("idle_skip_away");
      // A device that left may only have lost its connection: keep its room until it can be back.
      const wait = Math.max(0, ...awayPeers.values()) + awayGraceMs - clock.now();
      if (awayPeers.size > 0 && wait > 0) {
        presence("idle_wait_left");
        return armIdle(wait);
      }
      // §3.2.3: only the device that made the session's last edit commits and ends.
      if (lastEditBy !== identity.device) return presence("idle_not_last_editor");
      // #tazsvybk: someone else is still here: the room goes on; look again after the next quiet.
      // (No commit meanwhile: the others' pages are held at their last agreed version, and a
      // second commit of the same text from another base would end as a conflict copy.) Only up
      // to the cap: after that much quiet the room ends and is stored, whoever is still here.
      if (othersPresent() && clock.now() - lastEditAt < quietCapMs) {
        presence("idle_wait_present");
        return armIdle(idleMs);
      }
      presence("idle_end");
      deps.onIdleEnd?.();
    }, ms);
  };
  /** Any edit in the session (local or remote) resets the idle clock and records who made it. */
  const noteEdit = (device: string): void => {
    lastEditBy = device;
    lastEditAt = clock.now();
    scheduleIdle();
  };

  const clearDocTimer = (): void => {
    if (docTimer) clearTimeout(docTimer);
    docTimer = null;
  };
  /** Coalesce `.ydoc` writes: at most one per 250 ms, never on a fixed timer alone. */
  const scheduleDocWrite = (): void => {
    if (!deps.doc || deps.readOnly) return;
    docDirty = true;
    if (docTimer) return;
    docTimer = setTimeout(() => {
      docTimer = null;
      // Pre-join seed updates have no session id yet; the timer re-arms when `joined` arrives.
      if (stopped || !session) return;
      docDirty = false;
      void deps.doc!.write(Y.encodeStateAsUpdate(sessionDoc), session).catch((error) =>
        deps.log?.(`live_ydoc_write_failed:${errorCode(error)}`),
      );
    }, 250);
    docTimer.unref?.();
  };

  const buildFrame = async (kind: LiveFrameKind, frameCounter: number, body: Uint8Array): Promise<Uint8Array> => {
    if (!session) throw new Error("live frame before the session started");
    const { epoch, key } = await deps.frameKey();
    return encryptLiveFrame({
      frameKey: key,
      epoch,
      sender,
      counter: frameCounter,
      vaultId,
      fileId,
      sessionId: session,
      kind,
      payload: encodeLivePayload(identity.deviceName, body),
    });
  };

  const decrypt = async (frame: Uint8Array, kind: LiveFrameKind) => {
    const { epoch, key } = await deps.frameKey();
    const result = await decryptLiveFrame({ frameKey: key, epoch, frame, vaultId, fileId, sessionId: session!, kind });
    const payload = decodeLivePayload(result.payload);
    // The device name is the decrypted one (the authoritative value), never a renderer-supplied
    // user name — a peer must not be able to pose as another device (§15.2.5).
    if (result.header.sender.device !== identity.device) {
      // #8f59xcxa: who this session was shared with, from decrypted (authenticated) frames only.
      peers.set(result.header.sender.device, { account: result.header.sender.account, device: result.header.sender.device, deviceName: payload.deviceName });
    }
    return { header: result.header, body: payload.body, deviceName: payload.deviceName };
  };

  const sendBinary = (data: Uint8Array): boolean => socket.sendBinary(data);

  /**
   * #ew4nn2je: local updates made while a send is in flight. The next step sends them as one
   * frame: one encryption, one outbox write and one message, however fast the keys come.
   */
  let pendingUpdates: Array<{ update: Uint8Array; full: boolean }> = [];
  /** When the oldest of `pendingUpdates` was made. */
  let pendingSince = 0;
  /** #ibh3fiyu: a local update came before `joined` (logged once). */
  let toldBeforeJoin = false;
  /** #ew4nn2je: per-end lags on this device's clock, logged every 10 s while frames flow. */
  const lag = liveLagStats({ log: (code) => deps.log?.(code), clock });
  /** How many entries the outbox holds, as this session last knew. */
  let outboxEntries = 0;
  const compactAt = deps.outboxCompactAt ?? 64;
  /**
   * #ew4nn2je: the outbox is only pruned on a rejoin (the server never acknowledges an update), so
   * a long session's entries are merged into one. It is sealed afresh (a new nonce) under the
   * newest counter: a rejoin resends it, or drops it once the server has that counter.
   * Only this device's own edits after the session's last resume entry are merged: a resume entry
   * is the whole session state, and merged with an edit the room hasn't got it would name, in one
   * update, deletions this device only learned from the others (#qbhjkdc5).
   */
  const compact = async (): Promise<void> => {
    const loaded = await outbox.load();
    const sessionEntries = loaded.entries.filter((entry) => entry.sessionId === session);
    const lastFull = sessionEntries.map((entry) => entry.full === true).lastIndexOf(true);
    const own = sessionEntries.slice(lastFull + 1);
    outboxEntries = loaded.entries.length + loaded.undecryptable;
    if (own.length < 2) return;
    const merged = Y.mergeUpdates(own.map((entry) => entry.update));
    const frame = await buildFrame(LIVE_KIND_Y_UPDATE, Math.max(...own.map((entry) => entry.counter)), merged);
    await outbox.replace(own.map((entry) => entry.id), frame, session!);
    outboxEntries -= own.length - 1;
    deps.log?.(`live_outbox_compacted:${own.length}`);
  };

  /**
   * #ew4nn2je: frames are saved to the outbox after they are sent, all those sent during one write
   * in the next. A write costs a disk round trip (hundreds of ms in Firefox's storage): the keys
   * mustn't wait for it. Until saved, a frame is in memory only, as a key not yet sent was before.
   */
  let unsaved: LiveOutboxSent[] = [];
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => inOutboxTurn(outbox.path(), run);
  const persist = (frame: Uint8Array, sessionId: string, full: boolean): void => {
    unsaved.push({ frame, sessionId, ...(full ? { full: true } : {}) });
    // Its turn is taken now, so a join asked for later reads the file after this frame is in it.
    void inTurn(async () => {
      // Everything sent until this write starts goes in it; a later one may find nothing left.
      const frames = unsaved;
      unsaved = [];
      if (frames.length === 0) return;
      await outbox.appendAll(frames);
      outboxEntries += frames.length;
      if (outboxEntries > compactAt) await compact();
    })
      // A code and the error's name only: a storage error's message can hold a path (§1.3).
      .catch((error) => deps.log?.(`live_outbox_write_failed:${errorName(error)}`));
  };

  /**
   * Send a local update, then save it in the outbox; frames leave in counter order. `full` marks a
   * resume's whole session state (see `compact`).
   */
  const sendLocalUpdate = (update: Uint8Array, full = false): void => {
    // #ibh3fiyu: before `joined` there is no room to send to, and the room's state is about to
    // replace the page's: the page keeps what was typed meanwhile and hands it over once joined
    // (the editor's `typedWhileWaiting`). Not silently, though: say it happened, once.
    if (!session && !stopped && !deps.readOnly && !toldBeforeJoin) {
      toldBeforeJoin = true;
      deps.log?.("live_update_before_join");
    }
    if (stopped || !session || deps.readOnly) return;
    noteEdit(identity.device);
    try {
      Y.applyUpdate(sessionDoc, update, "local");
    } catch (error) {
      deps.log?.(`live_ydoc_apply_failed:${errorCode(error)}`);
    }
    scheduleDocWrite();
    if (pendingUpdates.length === 0) pendingSince = clock.now();
    pendingUpdates.push({ update, full });
    sendChain = sendChain
      .then(async () => {
        await joinDone;
        // Everything typed until this step starts goes in it; a later step may find nothing left.
        // #ibh3fiyu: but a whole state (a resume's) always goes alone, and what was typed before it
        // goes first: merged, the keys would travel with every delete this device knows (the
        // #qbhjkdc5 order). Each update queued a step, so the later ones send what is left.
        const firstFull = pendingUpdates.findIndex((item) => item.full);
        const take = firstFull === 0 ? 1 : firstFull > 0 ? firstFull : pendingUpdates.length;
        const batch = pendingUpdates.slice(0, take);
        const typedAt = pendingSince;
        pendingUpdates = pendingUpdates.slice(take);
        if (pendingUpdates.length > 0) pendingSince = clock.now();
        if (stopped || !session || batch.length === 0) return;
        // A frame with a whole state in it is saved as one: compaction never merges it.
        const isFull = batch.some((item) => item.full);
        const body = batch.length === 1 ? batch[0]!.update : Y.mergeUpdates(batch.map((item) => item.update));
        const frame = await buildFrame(LIVE_KIND_Y_UPDATE, nextCounter(), body);
        sendBinary(encodeLiveMessage(LIVE_UPDATE, { vault: vaultId, sessionId: session!, id: joinId }, frame));
        lag.sent(clock.now() - typedAt);
        persist(frame, session!, isFull);
      })
      .catch((error) => deps.log?.(`live_send_failed:${errorCode(error)}`));
  };

  const sendAwareness = (update: Uint8Array): void => {
    if (stopped || !session || deps.readOnly) return;
    sendChain = sendChain
      .then(async () => {
        if (stopped || !session) return;
        const frame = await buildFrame(LIVE_KIND_AWARENESS, nextCounter(), update);
        sendBinary(encodeLiveMessage(LIVE_AWARENESS, { vault: vaultId, sessionId: session!, id: joinId }, frame));
      })
      .catch((error) => deps.log?.(`live_awareness_failed:${errorCode(error)}`));
  };

  const seed = (): void => {
    if (deps.seedAllowed === false) return;
    // A bridge page seeds itself (its first local update); a page with `encodeState` hands it over.
    const state = page.encodeState?.();
    if (state) sendLocalUpdate(state);
  };

  const keepCopy = async (state: Uint8Array): Promise<void> => {
    const copyPath = await deps.onBeforeBind?.(state);
    if (typeof copyPath === "string") deps.onDiverged?.(copyPath);
  };
  /** Before the room's text replaces the file's: map the file's own changes into it, or keep a copy. */
  const compareFile = async (info: LiveJoinCompare): Promise<void> => {
    const mapping = await deps.mapBeforeReset?.(info);
    // #n44wbb6y: the compare is done (a `compared` with no line after it is a compare that hung).
    deps.log?.(`live_join_mapped:${mapping ?? "none"}`);
    if (mapping !== "mapped" && !info.rejoin) await keepCopy(info.serverState);
  };

  /**
   * #5tuxvscu: what this device typed in earlier rooms, which they never stored: each room's state
   * (its `.ydoc` when it is that room's, then the entries) goes to `keepState` as a copy. Returns the
   * rooms kept: only their entries go; any other room's stay in the outbox for the next join.
   */
  const keepEarlier = async (entries: Array<{ sessionId: string; update: Uint8Array; saved?: true }>, staleRoom: string | null): Promise<Set<string>> => {
    const rooms = new Map<string, Uint8Array[]>();
    // A stale `.ydoc` is that room's state even with no entry left: it is kept with them, once.
    if (staleRoom) rooms.set(staleRoom, []);
    for (const entry of entries) rooms.set(entry.sessionId, [...(rooms.get(entry.sessionId) ?? []), entry.update]);
    const kept = new Set<string>();
    for (const [room, updates] of rooms) {
      // Every entry of the room is proven to be in the page file (`saved`): nothing to keep.
      if (room !== staleRoom && entries.every((entry) => entry.sessionId !== room || entry.saved === true)) {
        deps.log?.(`live_earlier_saved:${updates.length}`);
        kept.add(room);
        continue;
      }
      const doc = new Y.Doc();
      try {
        if (resumeState && resumeSessionId === room) Y.applyUpdate(doc, resumeState, "earlier");
        // An unreadable update throws: the room's entries stay in the outbox (held, with a code).
        for (const update of updates) Y.applyUpdate(doc, update, "earlier");
        // Updates that need a state this device no longer has (the `.ydoc` didn't land) stay
        // pending in Yjs: their text isn't in the doc, so a copy of it would be without it.
        if (doc.store.pendingStructs || doc.store.pendingDs) throw Object.assign(new Error("incomplete"), { code: "incomplete" });
        if (!deps.keepState) {
          deps.log?.(`live_earlier_held:${updates.length}:no_keeper`);
          continue;
        }
        const copyPath = await deps.keepState(Y.encodeStateAsUpdate(doc));
        if (typeof copyPath === "string") deps.onDiverged?.(copyPath);
        deps.log?.(`live_earlier_kept:${updates.length}`);
        kept.add(room);
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        deps.log?.(`live_earlier_held:${updates.length}:${logCode(code, "internal")}`);
      } finally {
        doc.destroy();
      }
    }
    return kept;
  };

  /** Apply the server's snapshot + updates, then prune and resend the outbox. */
  const applyServerState = async (header: JoinedHeader): Promise<void> => {
    // After every save asked for before it: a key sent into a dead socket is in the file by then.
    const loaded = await inTurn(() => outbox.load());
    deps.log?.(`live_outbox_size:${loaded.entries.length}:${loaded.entries.reduce((n, entry) => n + entry.frame.length, 0)}`);
    // A rejoin keeps the local Y document (it already has the server state from the first
    // join) and merges new updates; a fresh join replaces its own file-derived copy. A page left
    // and opened again is a fresh join: its editor holds the file, whatever the outbox has.
    // Resume only counts as a rejoin into the same room; a new/other session discards it.
    const sessionMatches = resumed && resumeState !== null && header.sessionId === resumeSessionId && header.seed === false;
    const staleResume = resumed && !sessionMatches;
    // Nor is the first text of a room that was still empty when this device joined.
    const rejoin = (hasJoined && !awaitingFirst) || sessionMatches;
    awaitingFirst = false;
    const snapshot = header.snapshot ? b64(header.snapshot) : null;
    const updateFrames = header.updates.map(b64);
    const updateBodies: Uint8Array[] = [];
    let snapshotBody: Uint8Array | null = null;
    if (snapshot && header.baseIndex > applied) {
      const decoded = await decrypt(snapshot, LIVE_KIND_SNAPSHOT);
      snapshotBody = decoded.body;
    }
    for (const frame of updateFrames) {
      const decoded = await decrypt(frame, LIVE_KIND_Y_UPDATE);
      updateBodies.push(decoded.body);
    }

    const serverState = serverStateUpdate(snapshotBody, updateBodies);

    // Prune acknowledged outbox entries (rejoin counter rule, then the shadow state vector).
    const byCounter = pruneByCounter(loaded.entries, header.sessionId, identity.device, updateFrames);
    let remaining = loaded.entries.filter((entry) => !byCounter.includes(entry.id));
    const byState = pruneByStateVector(
      remaining.map((entry) => ({ id: entry.id, update: entry.update })),
      serverState,
    );
    remaining = remaining.filter((entry) => !byState.includes(entry.id));
    // What this device typed here on an earlier visit and the server doesn't have yet. It's part
    // of the session, and in the file too: a mapping without it would put it in twice.
    const unsent: Uint8Array[] = [];
    let roomState = serverState;
    for (const entry of remaining) {
      if (entry.sessionId !== header.sessionId) continue;
      try {
        roomState = serverStateUpdate(roomState, [entry.update]);
        unsent.push(entry.update);
      } catch {
        // An unreadable entry is still resent below, but must not keep the page from opening.
      }
    }

    const empty = !snapshotBody && updateBodies.length === 0 && unsent.length === 0;
    // #n44wbb6y: what the join found, so a page that then waits says which wait it was (a code only).
    deps.log?.(`live_join_state:${staleResume ? "stale" : header.seed ? "seed" : empty && !rejoin ? "empty" : rejoin ? "rejoin" : "compared"}`);
    if (staleResume) {
      // A stale resume's unsent bytes are what must be preserved; a fresh joiner's file is. With a
      // host that keeps a state's own text (#5tuxvscu), they go with that room's entries below.
      if (resumeState && resumeState.length > 0 && !deps.keepState) await keepCopy(resumeState);
    } else if (header.seed) {
      // The room starts from this device's text: nothing replaces it.
    } else if (empty && !rejoin) {
      awaitingFirst = true;
    } else {
      const whole = !snapshotBody && header.baseIndex === 0;
      await compareFile({ sessionId: header.sessionId, rejoin, serverState: roomState, history: whole ? updateBodies : null });
    }
    if (sessionMatches && resumeState) {
      // True rejoin: merge the resumed local state, then replay the server's updates on top.
      page.applyUpdate(resumeState);
      Y.applyUpdate(sessionDoc, resumeState, "resume");
      noteEdit(identity.device);
    }

    if (snapshotBody) {
      if (rejoin) page.applyUpdate(snapshotBody);
      else page.resetTo(snapshotBody);
    }
    for (let i = 0; i < updateBodies.length; i += 1) {
      const index = header.baseIndex + i;
      if (index <= applied) continue;
      // On a fresh join with no snapshot the first stored update is the seed: reset, not merge,
      // so this device's own file copy cannot duplicate the text.
      if (!rejoin && applied < 0 && !snapshotBody && i === 0) page.resetTo(updateBodies[i]!);
      else page.applyUpdate(updateBodies[i]!);
      applied = index;
    }
    if (applied < header.baseIndex + updateBodies.length - 1) {
      applied = header.baseIndex + updateBodies.length - 1;
    }
    if (!rejoin) {
      unsent.forEach((update, i) => {
        if (i === 0 && !snapshotBody && updateBodies.length === 0) page.resetTo(update);
        else page.applyUpdate(update);
      });
    }

    // The `.ydoc` must hold the full session state, not just this device's deltas: a joiner's
    // resume would otherwise come back empty (L-W2 review M1). A fresh join replaces it.
    if (!rejoin) sessionDoc = new Y.Doc();
    if (roomState.length > 0) Y.applyUpdate(sessionDoc, roomState, "server");
    scheduleDocWrite();

    // Keep the per-session counter monotonic across a restart, a rejoin or a later visit: the
    // others drop a counter they have seen. The outbox forgets frames the server has, so those count too.
    const maxOwn = Math.max(
      -1,
      ...loaded.entries.filter((entry) => entry.sessionId === header.sessionId).map((entry) => entry.counter),
      ...updateFrames.map(liveFrameHeader).filter((frame) => frame.sender.device === identity.device).map((frame) => frame.counter),
    );
    if (maxOwn + 1 > counter) counter = maxOwn + 1;

    // #ew4nn2je: another session's entries are never resent: that room is gone. #5tuxvscu: their text
    // may be in no file (typed while the room was unreachable, then the app quit or the vault switched
    // before the autosave), so each earlier room's state is kept as a copy first. They go only once kept.
    const earlier = loaded.entries.filter((entry) => entry.sessionId !== header.sessionId);
    const staleRoom = staleResume && deps.keepState && resumeState && resumeState.length > 0 ? resumeSessionId : null;
    const keptRooms = earlier.length > 0 || staleRoom ? await keepEarlier(earlier, staleRoom) : new Set<string>();
    const otherSessions = earlier.filter((entry) => keptRooms.has(entry.sessionId)).map((entry) => entry.id);
    const drop = [...new Set([...byCounter, ...byState, ...otherSessions])];
    // #5tuxvscu: what each join takes out of the outbox, and why (counts only): stored by the room
    // (counter or state), or an earlier room's, kept as a copy.
    deps.log?.(`live_outbox_dropped:counter=${byCounter.length}:state=${byState.length}:other=${otherSessions.length}`);
    outboxEntries = loaded.entries.length + loaded.undecryptable - drop.length;

    // Resend what is still not on the server (idempotent Y updates). A read member sends nothing.
    // One edit at a time, and before the resumed whole state below (which goes through the send
    // chain, so after these): a whole state names every delete this device knows, also of another
    // device's typing that reached it only after it had deleted the element around it. Seen first,
    // that would read as deleted on purpose and not be put back there (#qbhjkdc5, #7igefiqq).
    // #wwhkyrpt: resend before the prune write: in Firefox that write took long enough to hold back
    // a device's offline typing (and the join's own settle) for seconds. The prune still takes its
    // place in the outbox queue before any later write, and reports its failure as a code.
    if (!deps.readOnly) {
      for (const entry of remaining) {
        if (entry.sessionId !== header.sessionId) continue;
        resendFrames += 1;
        resendBytes += entry.frame.length;
        sendBinary(encodeLiveMessage(LIVE_UPDATE, { vault: vaultId, sessionId: header.sessionId, id: joinId }, entry.frame));
      }
    }
    if (resendFrames > 0) deps.log?.(`live_outbox_resend:${resendFrames}:${resendBytes}`);
    if (drop.length > 0) {
      void inTurn(() => outbox.remove(drop)).catch((error) => deps.log?.(`live_outbox_prune_failed:${errorName(error)}`));
    }
    if (sessionMatches && !deps.readOnly) {
      // Push the resumed merged state so peers that never saw the unsaved edits converge.
      const full = Y.encodeStateAsUpdate(sessionDoc);
      if (full.length > 0) sendLocalUpdate(full, true);
    }
    resumed = false;
    resumeState = null;
    resumeSessionId = null;
    hasJoined = true;
  };

  const onJoined = (header: JoinedHeader): void => {
    const previous = session;
    session = header.sessionId;
    if (docDirty && !deps.readOnly) scheduleDocWrite();
    // A rejoin that comes back with a different session id means the room ended or expired:
    // stop cleanly so the next open starts fresh (do not seed or replay into it).
    if (previous && previous !== session) {
      deps.onEnded?.(0);
      return;
    }
    deps.onSession?.(header.sessionId);
    presence(header.seed ? "joined_seed" : previous ? "rejoined" : "joined");
    joining = true;
    let settleJoin: () => void = () => undefined;
    joinDone = new Promise<void>((resolve) => { settleJoin = resolve; });
    // Apply the server state (a joiner's `reset`) before telling the renderer it has joined, so
    // the bridge never starts sending local updates over a document it is about to replace.
    void applyServerState(header)
      .finally(() => settleJoin())
      .then(() => {
        joining = false;
        for (const item of queuedRecv.splice(0)) applyFrame(item.kind, item.frame, item.index, item.arrivedAt);
        deps.onJoined?.({ sessionId: header.sessionId, seed: header.seed });
        if (header.seed) seed();
        startSettled = true;
        resolveStart?.();
        // Back in the room with what everyone typed: the idle clock may run again.
        if (away) {
          away = false;
          if (lastEditBy) scheduleIdle();
        }
      })
      .catch((error) => {
        joining = false;
        startSettled = true;
        // #n44wbb6y: the join stops here; never silently (a code only, §1.3).
        const code = (error as { code?: unknown } | null)?.code;
        deps.log?.(`live_start_failed:${logCode(code, "internal")}`);
        rejectStart?.(error as Error);
      });
  };

  const applyFrame = (kind: LiveFrameKind, frame: Uint8Array, index?: number, arrivedAt = clock.now()): void => {
    recvChain = recvChain
      .then(async () => {
        const { header, body, deviceName } = await decrypt(frame, kind);
        // #82nmu3ma: a frame late from a device that left doesn't make it present again; only its
        // `peer joined` brings it back.
        if (header.sender.device !== identity.device && !awayPeers.has(header.sender.device)) heard.set(header.sender.device, clock.now());
        if (kind === LIVE_KIND_AWARENESS) {
          deps.onAwareness?.({ device: header.sender.device, deviceName, update: body });
          return;
        }
        const key = `${session}:${header.sender.device}`;
        const last = seen.get(key) ?? -1;
        if (header.counter <= last) return; // replayed
        seen.set(key, header.counter);
        if (awaitingFirst) {
          awaitingFirst = false;
          await compareFile({ sessionId: session!, rejoin: false, serverState: body, history: [body] });
          page.resetTo(body);
        } else {
          page.applyUpdate(body);
        }
        lag.received(clock.now() - arrivedAt, arrivedAt);
        try {
          Y.applyUpdate(sessionDoc, body, "remote");
        } catch (error) {
          deps.log?.(`live_ydoc_apply_failed:${errorCode(error)}`);
        }
        scheduleDocWrite();
        noteEdit(header.sender.device);
        if (Number.isInteger(index) && (index as number) > applied) applied = index as number;
      })
      .catch((error) => deps.log?.(`live_decrypt_failed:${errorCode(error)}`));
  };

  const onMessage = (data: Uint8Array): void => {
    if (stopped) return;
    let message;
    try {
      message = decodeLiveMessage(data);
    } catch {
      return;
    }
    // One socket carries every page's session: while this one ends, the next page's is joining.
    // Its `joined` would read as "my room is gone", and its `ended` would end this page.
    const about = message.header as { fileId?: unknown; sessionId?: unknown };
    const [named, own] = message.type === LIVE_JOINED ? [about.fileId, fileId] : [about.sessionId, session];
    if (typeof named === "string" && named !== own) return;
    switch (message.type) {
      case LIVE_JOINED:
        onJoined(message.header as unknown as JoinedHeader);
        return;
      case LIVE_UPDATE_OUT: {
        const frame = message.body;
        if (!frame) return;
        const index = Number((message.header as { index?: unknown }).index);
        const at = Number.isInteger(index) ? index : undefined;
        const arrivedAt = clock.now();
        if (joining) queuedRecv.push({ kind: LIVE_KIND_Y_UPDATE, frame, arrivedAt, ...(at !== undefined ? { index: at } : {}) });
        else applyFrame(LIVE_KIND_Y_UPDATE, frame, at, arrivedAt);
        return;
      }
      case LIVE_AWARENESS_OUT: {
        const frame = message.body;
        if (!frame) return;
        if (joining) queuedRecv.push({ kind: LIVE_KIND_AWARENESS, frame });
        else applyFrame(LIVE_KIND_AWARENESS, frame);
        return;
      }
      case LIVE_PEER: {
        const header = message.header as { device?: string; event?: "joined" | "left" };
        if (header.device && header.device !== identity.device) {
          if (header.event === "left") {
            awayPeers.set(header.device, clock.now());
            heard.delete(header.device);
          } else {
            awayPeers.delete(header.device);
            heard.set(header.device, clock.now());
          }
          if (header.event) presence(header.event === "left" ? "peer_left" : "peer_joined");
        }
        if (header.device && header.event) deps.onPeer?.({ device: header.device, event: header.event });
        return;
      }
      case LIVE_ENDED: {
        const header = message.header as { seq?: number };
        if (typeof header.seq === "number") {
          presence("room_ended");
          deps.onEnded?.(header.seq);
        }
        return;
      }
      case LIVE_ERROR: {
        const header = message.header as { id?: string; error?: string; type?: unknown; status?: unknown };
        // A join refused for good (4xx): the room is gone, or this device may no longer join it.
        const refused = header.type === LIVE_JOIN && typeof header.status === "number" && header.status < 500;
        const code = logCode(header.error, "unknown");
        // #vg7dsqx9: the room is full and refused this update. The frame is already in the outbox;
        // end the live session like a refused rejoin so the page saves and syncs normally, and
        // tell the page why (a code only).
        const sessionFull = header.id === joinId && header.type !== LIVE_JOIN && header.status === 409 && code === "live_session_full";
        if (header.id === joinId && !startSettled) {
          // #sy2rben6: a refused join keeps its code and refusal flag on the error, so the page
          // names it (`live_refused:<code>`) without a hard-coded list of server codes.
          rejectStart?.(Object.assign(new Error(`live join failed: ${header.error ?? "unknown"}`), { code, ...(refused ? { refused: true } : {}) }));
        } else if (header.id === joinId && refused) {
          // #k45ep9f4: the room is gone (back from a cut, it had ended meanwhile), or this device may
          // no longer join it. Staying "live" would send into nothing: end the page like any ended
          // room, which saves what is in it and syncs it. A server error (5xx) leaves it to the next try.
          deps.log?.(`live_refused:${code}`);
          deps.onEnded?.(0, "refused", code);
        } else if (sessionFull) {
          deps.log?.("live_session_full");
          deps.onEnded?.(0, "refused", code);
        } else {
          deps.log?.(`live_error:${logCode(header.error, "unknown")}`);
        }
        return;
      }
      default:
        return;
    }
  };

  const sendJoin = () =>
    sendBinary(
      encodeLiveMessage(LIVE_JOIN, {
        vault: vaultId,
        fileId,
        ...(session ? { sessionId: session } : {}),
        id: joinId,
      }),
    );

  unsubscribers.push(socket.onBinary(onMessage));
  // A reconnect re-joins the same room so stored updates replay (L-W1-5).
  unsubscribers.push(
    socket.onOpen((reconnected) => {
      if (reconnected && session && !stopped) sendJoin();
    }),
  );
  // #4qkzg8zp: the connection went before the room answered a first join. That join is lost, and a
  // reconnect only joins a room it knows again, so the open would never end.
  unsubscribers.push(
    socket.onDown(() => {
      if (!session && !stopped) rejectStart?.(offline());
      if (session) away = true;
    }),
  );
  const offLocal = page.onLocalUpdate(sendLocalUpdate);
  unsubscribers.push(offLocal);

  return {
    lastApplied: () => applied,
    peers: () => [...peers.values()],
    sessionId: () => session,
    async start() {
      await deps.prepare?.();
      if (!deps.readOnly) {
        const saved = await deps.doc?.load().catch(() => null);
        if (saved && saved.state.length > 0) {
          resumeState = saved.state;
          resumeSessionId = saved.sessionId;
          resumed = true;
        }
      }
      if (stopped) throw Object.assign(new Error("stopped"), { code: "stopped" });
      if (!sendJoin()) rejectStart?.(offline());
      await started;
    },
    end(seq: number) {
      if (stopped) return;
      clearIdle();
      clearDocTimer();
      void deps.doc?.delete().catch(() => undefined);
      if (session) sendBinary(encodeLiveMessage(LIVE_END, { vault: vaultId, sessionId: session, seq, id: joinId }));
      if (session) presence("end_sent");
      stopped = true;
      for (const off of unsubscribers) off();
    },
    async finish() {
      if (stopped) return;
      clearIdle();
      clearDocTimer();
      await deps.flush?.();
      // Stopped while saving (the page was opened again): no end commit, the room goes on.
      if (stopped) return;
      const seq = (await deps.commit?.())?.seq ?? 0;
      // #ew4nn2je: the end commit is stored, with this device's text: its entries are no longer needed.
      // (Only after the commit: an end that fails keeps them.)
      if (deps.commit && session) {
        // Every frame sent is saved first (the removal takes its turn after their saves): a save
        // landing after it would bring them back.
        await sendChain;
        const ending = session;
        await inTurn(() => outbox.removeSession(ending)).catch((error) => deps.log?.(`live_outbox_prune_failed:${errorName(error)}`));
      }
      this.end(seq);
    },
    awareness(update: Uint8Array) {
      sendAwareness(update);
    },
    madeLastEdit() {
      return lastEditBy === identity.device;
    },
    outsideWrite(bytes: Uint8Array) {
      if (!session || stopped) return;
      return deps.onOutsideWrite?.({ sessionId: session, bytes });
    },
    async snapshot(upTo: number, state?: Uint8Array) {
      if (stopped || !session || deps.readOnly) return;
      const body = state ?? page.encodeState?.();
      if (!body) return;
      const frame = await buildFrame(LIVE_KIND_SNAPSHOT, nextCounter(), body);
      sendBinary(encodeLiveMessage(LIVE_SNAPSHOT, { vault: vaultId, sessionId: session, upTo, id: joinId }, frame));
    },
    async markSaved(sv: Uint8Array) {
      const ids = await stoppedEntries;
      if (!ids) return;
      const have = Y.decodeStateVector(sv);
      const marked = await inTurn(async () => {
        const stopped = new Set(ids);
        const held = (await outbox.load()).entries.filter((entry) => {
          if (!stopped.has(entry.id)) return false;
          // Every item the update inserts is in the doc: per client, its structs end (`to`) at or
          // before the doc's clock. (`encodeStateVectorFromUpdate` leaves out a client whose structs
          // don't start at 0, which is every keystroke after a client's first.) A delete adds nothing
          // to a state vector: one the doc didn't take leaves its text in the file, so it is never
          // text that goes missing.
          for (const [client, clock] of Y.parseUpdateMeta(entry.update).to) {
            if ((have.get(client) ?? 0) < clock) return false;
          }
          return true;
        });
        return outbox.markSaved(held.map((entry) => entry.id));
      });
      deps.log?.(`live_outbox_saved:${marked}`);
    },
    stop() {
      if (!stopped && session) presence("left");
      // #5tuxvscu: the entries this session has now, its turn taken at once: every frame sent so
      // far is saved before it, and nothing written later (another visit to the room) is in it.
      if (!stopped && session) {
        const ending = session;
        stoppedEntries = inTurn(() => outbox.ids(ending)).catch((error) => {
          deps.log?.(`live_outbox_read_failed:${errorName(error)}`);
          return [];
        });
      }
      stopped = true;
      lag.stop();
      // An open still waiting for the room ends with it.
      rejectStart?.(Object.assign(new Error("stopped"), { code: "stopped" }));
      clearIdle();
      clearDocTimer();
      // Before the room's state was taken in, the stored state is still an earlier visit's: what
      // was typed then and never sent. The next open resumes it.
      if (hasJoined) void deps.doc?.delete().catch(() => undefined);
      for (const off of unsubscribers) off();
      if (session) sendBinary(encodeLiveMessage(LIVE_LEAVE, { vault: vaultId, sessionId: session, id: joinId }));
    },
  };
}
