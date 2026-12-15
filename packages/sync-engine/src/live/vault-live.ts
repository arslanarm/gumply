/**
 * L-W1 wiring of a bound vault's live bridge, shared by the desktop main process and the
 * browser Engine Worker (#rhvuk939). One socket, keys from the caller; every live data-loss
 * rule (held pages, the left note, outside edits mapped or copied, the joiner's snapshot,
 * "Live with" history) is here once, so the two never drift apart.
 *
 * The caller supplies what differs: the socket, the vault store, the sync round, and the
 * editor window(s) — `page.flush` (the autosave's pending writes) and `page.map` (the editor's
 * `__gumplyLiveMap`), which the desktop reaches with `executeJavaScript` and the Worker with a
 * message to its page.
 */
import { parseFrontmatter } from "@gumply/core";
import { frameKeyFor, type VaultKey } from "@gumply/sync-crypto";
import { loadIndex } from "../local-index.js";
import { readdir, readFile } from "../platform-fs.js";
import { join } from "../platform-path.js";
import { bytesToBase64, utf8Decode } from "../encoding.js";
import type { DeviceSocket } from "./device-socket.js";
import { createLiveBridge, type LiveBridge, type LiveBridgeEvent } from "./live-bridge.js";
import { createLiveOutbox } from "./live-outbox.js";
import { LiveDocStore } from "./live-doc.js";
import { createLiveLeft } from "./live-left.js";
import { createLiveOutside } from "./live-outside.js";
import { manifestBaseFor } from "./live-map-base.js";
import { keepEarlierText, snapshotDifferingJoiner } from "./live-bind-snapshot.js";
import { recordLiveSession } from "./live-history.js";
import { LeftRooms, pageTextHash, type LeftRoom } from "./live-stamp.js";

/** The slice of the server's `VaultStore` the live wiring uses. */
export interface LiveVaultStore {
  readWithOwnHash(relPath: string): Promise<{ bytes: Uint8Array; hash: string; ownHash: string | undefined } | null>;
  versionOfBytes(relPath: string, hash: string): Promise<string | null>;
  contentHash(bytes: Uint8Array): string;
  saveLiveVersion(input: { path: string; client: string }): Promise<boolean>;
  syncWrite(input: { path: string; bytes: Uint8Array; kind: "page"; history: "sync-before"; client: string }): Promise<void>;
  syncWriteConflictCopy(path: string, bytes: Uint8Array): Promise<void>;
}

/** What the editor's `__gumplyLiveMap` is asked (see the live extension). */
export type LiveMapRequest =
  | { mode: "join"; pageId: string; serverState: string; history?: string[]; base?: string; text: string; synced?: string }
  | { mode: "outside"; pageId: string; base: string; text: string; version: string | null; frontmatter: string }
  | { mode: "copied"; pageId: string; version: string; text?: string }
  /** #5tuxvscu: the page's text of a room state (base64), to keep as a copy. */
  | { mode: "kept"; pageId: string; state: string };

export interface VaultLiveDeps {
  socket: DeviceSocket;
  identity: { account: string; device: string; deviceName: string };
  vaultId: string;
  /** The binding's app-data folder (index.json, the manifest base cache). */
  bindingDir: string;
  /** The vault's folder. */
  root: string;
  /** Where the outbox and `.ydoc` files go. */
  liveDir: string;
  /** The vault keys by epoch, and the current epoch. */
  vaultKeys: ReadonlyMap<number, VaultKey>;
  epoch: number;
  store: LiveVaultStore;
  round: {
    /** One sync round for this vault, waited for. */
    run(): Promise<unknown>;
    appliedSeq(): Promise<number>;
    /** L-W1-6: the page a session holds is left alone by rounds. */
    hold(path: string): void;
    release(path: string): void;
    personNameFor(account: string): string | undefined;
  };
  page: {
    /** Whether an editor can be asked at all (no window: nothing is compared). */
    available(): boolean;
    /** The autosave's pending writes have landed. */
    flush(): Promise<void>;
    /** The editor's answer; `undefined` when it couldn't be asked. */
    map(request: LiveMapRequest): Promise<{ mapped?: boolean; gone?: boolean; text?: string } | undefined>;
  };
  emit: (event: LiveBridgeEvent) => void;
  log: (code: string) => void;
  /** Run after the round before a join (an e2e seam on the desktop). */
  afterPrepare?: () => Promise<void>;
}

export interface VaultLive {
  bridge: LiveBridge;
  /**
   * #kzkvfbg7: the round's `liveMove`. The live session takes the file's new name (its hold, its
   * outside watcher), then the file moves (`apply`), and the page's editor takes the new properties
   * as from an outside write that changed only them. Throws, with the session back at `from`, when
   * no session has the page or the move fails.
   */
  liveMove(move: { from: string; to: string }, apply: () => Promise<{ before: Uint8Array; after: Uint8Array } | null>): Promise<void>;
  /** An outside write to a vault-relative path (the store's file activity). */
  fileChanged(path: string): void;
  /** #2cfkvgw7: the room each page was left in here, as its editor reported it, for the round. */
  liveRooms: { get(path: string): LeftRoom | undefined; take(path: string): LeftRoom | undefined };
}

function frontmatterPrefix(text: string): string {
  const close = text.indexOf("\n---\n", 4);
  return close < 0 ? "" : text.slice(0, close + 5);
}

/** #ew4nn2je: each epoch's frame key is derived once, not for every frame sent or read. */
export function frameKeyCache(derive: (key: VaultKey) => Promise<CryptoKey>): (epoch: number, key: VaultKey) => Promise<CryptoKey> {
  const keys = new Map<number, Promise<CryptoKey>>();
  return (epoch, key) => {
    let derived = keys.get(epoch);
    if (!derived) {
      derived = derive(key);
      // A failed derivation is tried again next time.
      derived.catch(() => keys.delete(epoch));
      keys.set(epoch, derived);
    }
    return derived;
  };
}

export function startVaultLive(deps: VaultLiveDeps): VaultLive {
  const { store, vaultId, bindingDir, root, liveDir, identity } = deps;
  const vaultKey = deps.vaultKeys.get(deps.epoch);
  if (!vaultKey) throw new Error("no_vault_key");
  const indexFile = join(bindingDir, "index.json");
  // NOTE: frameKey/vaultKeys are captured for this open; a key rotation (R1) must re-derive
  // them, otherwise every frame is stale until the vault is reopened.
  let bridge: LiveBridge | null = null;
  const outside = createLiveOutside({
    read: (path) => store.readWithOwnHash(path),
    deliver: async (path, bytes) => { await bridge?.outsideWrite(path, bytes); },
    log: deps.log,
  });
  const left = createLiveLeft({
    dir: liveDir,
    read: (path) => store.readWithOwnHash(path),
    accounted: (path) => outside.base(path),
  });
  const leftRooms = new LeftRooms();
  /** Pages joined with a file that has changes the room doesn't, and that couldn't be mapped. */
  const ownChanges = new Set<string>();
  /** The index with this page marked as differing, so the shared snapshot path keeps its bytes. */
  const loadIndexDiffering = async (file: string, path: string, fileId: string) => {
    const index = await loadIndex(file).catch(() => null);
    if (!index) return null;
    return {
      rows: index.rows.map((entry) =>
        entry.fileId === fileId || entry.localPath === path || entry.path === path
          ? { ...entry, scanHash: `outside:${Date.now()}` }
          : entry,
      ),
    };
  };
  const rowFor = async (path: string, fileId: string) => {
    const index = await loadIndex(indexFile).catch(() => null);
    return index?.rows.find((entry) => entry.fileId === fileId || entry.localPath === path || entry.path === path);
  };
  const readBytes = async (absolute: string): Promise<Uint8Array | null> => {
    try {
      return new Uint8Array(await readFile(absolute));
    } catch {
      return null;
    }
  };
  const listTaken = async (folder: string): Promise<string[]> => {
    try {
      return (await readdir(folder ? join(root, folder) : root)).map(String);
    } catch {
      return [];
    }
  };
  const keyFor = frameKeyCache((key) => frameKeyFor(key, vaultId));
  bridge = createLiveBridge({
    socket: deps.socket,
    identity,
    vaultId,
    frameKey: async () => ({ epoch: deps.epoch, key: await keyFor(deps.epoch, vaultKey) }),
    outboxFor: (fileId) =>
      createLiveOutbox({
        dir: liveDir,
        vaultId,
        fileId,
        keyForEpoch: async (value) => {
          const key = deps.vaultKeys.get(value);
          return key ? keyFor(value, key) : null;
        },
      }),
    docFor: (pageKey) => new LiveDocStore({ dir: liveDir, pageKey }),
    emit: deps.emit,
    log: deps.log,
    prepare: async () => {
      await deps.round.run();
      await deps.afterPrepare?.();
    },
    // The idle and L-W2 last-close ends run after the editor flushes its autosave, so the
    // commit sees the typed text.
    flush: () => deps.page.flush(),
    commit: async () => {
      await deps.round.run();
      return { seq: await deps.round.appliedSeq() };
    },
    // #8f59xcxa: when this device is done with a session, History gets a "Live with <devices>"
    // version of the page's final bytes (after the autosave has landed them).
    onSessionEnd: async ({ path, peers }) => {
      const saved = await recordLiveSession({
        path,
        peers,
        ownAccount: identity.account,
        personNameFor: (account) => deps.round.personNameFor(account),
        flush: () => deps.page.flush(),
        save: (input) => store.saveLiveVersion(input),
      });
      if (saved) deps.log("live_history_saved");
    },
    onReleased: () => deps.round.run(),
    onPageOpen: (path) => { outside.open(path); deps.round.hold(path); },
    onPageClose: (path) => { outside.close(path); deps.round.release(path); },
    // The new name is held before the old one is let go: no round may touch the file in between.
    onPageMoved: (from, to) => { outside.moved(from, to); deps.round.hold(to); deps.round.release(from); },
    onLeft: (info) => left.save(info),
    onLeftRoom: (path, room) => leftRooms.set(path, room),
    fileTextHash: async (path) => {
      const file = await store.readWithOwnHash(path);
      return file ? pageTextHash(file.bytes) : null;
    },
    mapBeforeReset: async ({ path, key, fileId, sessionId, serverState, history, rejoin }) => {
      ownChanges.delete(path);
      if (rejoin) return undefined;
      const since = await left.compare({ path, fileId, sessionId });
      // The room has all that the file has: it only goes on from there.
      if (since && !since.changed) return "mapped" as const;
      const file = await store.readWithOwnHash(path);
      if (!file) return "mapped" as const;
      if (!deps.page.available()) return undefined;
      // Compared with the file as it was when this device left the room, else with the text the
      // room started from, if that is the version this device synced. Never with the synced
      // version alone: a round may have committed the file's own changes already, and then it
      // looks clean.
      const row = await rowFor(path, fileId);
      const synced = since ? null : await manifestBaseFor(bindingDir, row);
      const result = await deps.page.map({
        mode: "join",
        pageId: key,
        serverState: bytesToBase64(serverState),
        ...(history ? { history: history.map((update) => bytesToBase64(update)) } : {}),
        ...(since ? { base: utf8Decode(since.base) } : {}),
        text: utf8Decode(file.bytes),
        ...(synced ? { synced: utf8Decode(synced) } : {}),
      }).catch((): { mapped?: boolean; gone?: boolean } => ({ mapped: false }));
      deps.log(`live_join_map:${fileId}:mapped=${result?.mapped === true}:gone=${result?.gone === true}`);
      if (result?.mapped === true) return "mapped" as const;
      if (result?.gone === true) return "gone" as const;
      ownChanges.add(path);
      return "unmapped" as const;
    },
    onOutsideWrite: async ({ path, key, fileId, bytes }) => {
      const row = await rowFor(path, fileId);
      const baseBytes = outside.base(path) ?? await manifestBaseFor(bindingDir, row);
      const base = baseBytes && utf8Decode(baseBytes);
      const text = utf8Decode(bytes);
      const hash = store.contentHash(bytes);
      const version = await store.versionOfBytes(path, hash);
      const result = base === null || !deps.page.available()
        ? { mapped: false }
        : await deps.page.map({ mode: "outside", pageId: key, base, text, version, frontmatter: frontmatterPrefix(base) }).catch(() => ({ mapped: false }));
      // Mapped: the text change is in the session, or only the properties changed and the file has
      // them already. Anything else goes to History and a conflict copy.
      deps.log(`live_outside_map:${fileId}:mapped=${result?.mapped === true}:version=${version !== null}`);
      if (result?.mapped === true) return null;
      deps.log(`live_outside_copy:${fileId}:bytes=${bytes.length}:sha256=${hash}`);
      const copied: { hash?: string; text?: string } = {};
      const copyPath = await snapshotDifferingJoiner({
        bindingDir,
        root,
        path,
        fileId,
        deviceName: identity.deviceName,
        // The outside write has not reached the index's scan hash yet; mark this row as differing
        // so the shared snapshot path writes History + a uniquely named copy (not a hand-rolled one).
        loadIndexFile: (file) => loadIndexDiffering(file, path, fileId),
        readBytes,
        listTaken,
        writeHistory: (data) => store.syncWrite({ path, bytes: data, kind: "page", history: "sync-before", client: identity.deviceName }),
        writeCopy: async (name, data) => {
          await store.syncWriteConflictCopy(name, data);
          copied.hash = store.contentHash(data);
          copied.text = parseFrontmatter(utf8Decode(data)).content;
        },
        log: deps.log,
      });
      // The copy holds these bytes, so the editor saves on from their version. Null when the file
      // has changed again since: that write is handled next, and a save must still meet it.
      const copiedVersion = copied.hash === undefined ? null : await store.versionOfBytes(path, copied.hash);
      deps.log(`live_outside_copied:${fileId}:version=${copiedVersion !== null}`);
      if (copiedVersion !== null && deps.page.available()) {
        await deps.page.map({ mode: "copied", pageId: key, version: copiedVersion, ...(copied.text !== undefined ? { text: copied.text } : {}) }).catch(() => undefined);
      }
      return copyPath;
    },
    keepState: ({ path, key, fileId, state }) =>
      keepEarlierText({
        path,
        fileId,
        deviceName: identity.deviceName,
        // No editor (a closed page or window) answers nothing: the entries are kept for the next join.
        textOf: async (bytes) => {
          const answer = await deps.page.map({ mode: "kept", pageId: key, state: bytesToBase64(bytes) }).catch(() => undefined);
          return typeof answer?.text === "string" ? answer.text : null;
        },
        readFile: async () => (await store.readWithOwnHash(path))?.bytes ?? null,
        listTaken,
        writeCopy: (copyPath, bytes) => store.syncWriteConflictCopy(copyPath, bytes),
        log: deps.log,
      }, state),
    onBeforeBind: async ({ path, fileId }) =>
      snapshotDifferingJoiner({
        bindingDir,
        root,
        path,
        fileId,
        deviceName: identity.deviceName,
        // The file's own changes may be synced already, but the room hasn't got them.
        loadIndexFile: (file) => (ownChanges.has(path) ? loadIndexDiffering(file, path, fileId) : loadIndex(file).catch(() => null)),
        readBytes,
        listTaken,
        writeHistory: (bytes) => store.syncWrite({ path, bytes, kind: "page", history: "sync-before", client: identity.deviceName }),
        writeCopy: (copyPath, bytes) => store.syncWriteConflictCopy(copyPath, bytes),
        log: deps.log,
      }),
  });
  return {
    bridge,
    async liveMove({ from, to }, apply) {
      const keys = bridge!.moved(from, to);
      if (keys.length === 0) throw Object.assign(new Error("no_session"), { code: "no_session" });
      let moved: { before: Uint8Array; after: Uint8Array } | null;
      try {
        moved = await apply();
      } catch (error) {
        bridge!.moved(to, from);
        throw error;
      }
      if (!moved) return;
      // Only the properties differ: the editor takes them, and saves on from the file's version.
      const base = utf8Decode(moved.before);
      const version = await store.versionOfBytes(to, store.contentHash(moved.after));
      for (const key of keys) {
        const result = await deps.page.map({ mode: "outside", pageId: key, base, text: utf8Decode(moved.after), version, frontmatter: frontmatterPrefix(base) })
          .catch(() => ({ mapped: false }));
        deps.log(`live_move_props:mapped=${result?.mapped === true}:version=${version !== null}`);
      }
    },
    fileChanged: (path) => outside.changed(path),
    liveRooms: { get: (path) => leftRooms.get(path), take: (path) => leftRooms.take(path) },
  };
}
