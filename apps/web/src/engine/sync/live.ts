/**
 * #rhvuk939: live editing in the browser. The Engine Worker joins the same rooms as the
 * desktop, over its one ticket socket, with the shared wiring (`startVaultLive`): the vault
 * keys stay non-extractable `CryptoKey`s here, and the page only ever sees the opaque
 * Yjs/awareness bytes of `kind:"live"` events, as the desktop renderer does.
 *
 * Tabs: each tab has its own Worker, all with this browser's one device id. A page is live in
 * one tab at a time (a Web Lock per page), so a room never has two senders with the same id and
 * counters. Every tab's rounds leave alone the pages live in any tab.
 */
import { loadIndex } from "@gumply/sync-engine/local-index";
import { isHeldBack } from "@gumply/sync-engine/loop";
import type { VaultKey } from "@gumply/sync-crypto";
import type { DeviceSocket } from "@gumply/sync-engine/live/device-socket";
import type { LiveBridge, LiveBridgeEvent } from "@gumply/sync-engine/live/live-bridge";
import { startVaultLive, type LiveMapRequest, type LiveVaultStore, type VaultLive } from "@gumply/sync-engine/live/vault-live";

/** The build's kill switch, as `GUMPLY_LIVE_EDITING=0` on the desktop. */
declare const __GUMPLY_LIVE_EDITING__: boolean | undefined;

export function liveEditingBuilt(): boolean {
  return typeof __GUMPLY_LIVE_EDITING__ === "undefined" ? true : __GUMPLY_LIVE_EDITING__;
}

const LOCK_PREFIX = "gumply:live:";

export function livePageLockName(vaultId: string, path: string): string {
  return `${LOCK_PREFIX}${vaultId}:${path}`;
}

/** The slice of the Web Locks API used here (a fake in tests). */
export interface LiveLocks {
  request(name: string, options: { ifAvailable: true }, callback: (lock: unknown) => Promise<void>): Promise<unknown>;
  query?(): Promise<{ held?: Array<{ name?: string }> }>;
}

export interface BrowserLiveDeps {
  socket: DeviceSocket;
  identity: { account: string; device: string; deviceName: string };
  vaultId: string;
  bindingDir: string;
  root: string;
  liveDir: string;
  vaultKeys: ReadonlyMap<number, VaultKey>;
  epoch: number;
  /** Read-only members never seed; unknown counts as read-only. */
  readOnly: () => boolean;
  store: LiveVaultStore;
  /** One round, waited for (never skipped because another tab holds the sync lock). */
  runRound: () => Promise<unknown>;
  post: (message: unknown) => void;
  locks: LiveLocks | null;
  log?: (code: string) => void;
}

type Answer = { mapped?: boolean; gone?: boolean } | undefined;

export class BrowserLive {
  private readonly bridge: LiveBridge;
  /** Pages this tab holds live: rounds leave them alone. */
  private readonly held = new Set<string>();
  /** The release of each page's Web Lock. */
  private readonly pageLocks = new Map<string, () => void>();
  /** Pages with a session in the bridge: still in the room, until `closed`. */
  private readonly inRoom = new Set<string>();
  private readonly asks = new Map<number, (answer: unknown) => void>();
  private nextAsk = 1;
  private closed = false;
  /** #2cfkvgw7: the rooms pages were left in here, as their editors reported them, for the round. */
  readonly liveRooms: VaultLive["liveRooms"];
  /** #kzkvfbg7: the round's `liveMove`. */
  readonly liveMove: VaultLive["liveMove"];

  constructor(private readonly deps: BrowserLiveDeps) {
    const live = startVaultLive({
      socket: deps.socket,
      identity: deps.identity,
      vaultId: deps.vaultId,
      bindingDir: deps.bindingDir,
      root: deps.root,
      liveDir: deps.liveDir,
      vaultKeys: deps.vaultKeys,
      epoch: deps.epoch,
      store: deps.store,
      round: {
        run: () => deps.runRound(),
        appliedSeq: async () => (await loadIndex(`${deps.bindingDir}/index.json`).catch(() => null))?.head?.seq ?? 0,
        hold: (path) => {
          this.held.add(path);
          // #kzkvfbg7: a page whose file moved is held by its new name in the other tabs too.
          if (!this.pageLocks.has(path)) void this.lockPage(path);
        },
        // The page is the rounds' again (its last save landed, or the end commit is about to take
        // it). The page stays this tab's until its session has left the room too.
        release: (path) => {
          this.held.delete(path);
          this.settle(path);
        },
        // Names come from the members' list on the desktop; here the device label stands.
        personNameFor: () => undefined,
      },
      page: {
        available: () => !this.closed,
        flush: async () => { await this.ask("flush"); },
        map: (request) => this.ask("map", request) as Promise<Answer>,
      },
      emit: (event) => this.emit(event),
      log: (code) => deps.log?.(code),
    });
    this.bridge = live.bridge;
    this.liveRooms = live.liveRooms;
    this.liveMove = (move, apply) => live.liveMove(move, apply);
  }

  /**
   * The paths rounds must leave alone: this tab's live pages and every other tab's. A page this
   * tab has let go of but is still ending (its lock kept until the session leaves) is not left
   * alone: its end commit must include it.
   */
  async excludedPaths(): Promise<Set<string>> {
    const paths = new Set(this.held);
    const prefix = `${LOCK_PREFIX}${this.deps.vaultId}:`;
    const state = await this.deps.locks?.query?.().catch(() => null);
    for (const lock of state?.held ?? []) {
      if (typeof lock.name !== "string" || !lock.name.startsWith(prefix)) continue;
      const path = lock.name.slice(prefix.length);
      if (this.pageLocks.has(path) && !this.held.has(path)) continue;
      paths.add(path);
    }
    return paths;
  }

  /** Paths this tab holds now (read during a round, as the desktop's set is). */
  heldPaths(): ReadonlySet<string> {
    return this.held;
  }

  async command(name: string, args: unknown): Promise<unknown> {
    if (this.closed) throw coded("not_ready");
    const path = String((args as { path?: unknown } | null)?.path ?? "");
    switch (name) {
      case "sync.live.open":
        return this.open(path);
      case "sync.live.update":
        this.bridge.update(path, String((args as { bytes?: unknown }).bytes ?? ""));
        return { ok: true };
      case "sync.live.awareness":
        this.bridge.awareness(path, String((args as { bytes?: unknown }).bytes ?? ""));
        return { ok: true };
      case "sync.live.close": {
        // #2cfkvgw7: the editor's report of its room doc; the engine reads only a well-formed one.
        this.bridge.close(path, (args as { left?: unknown }).left);
        return { ok: true };
      }
      case "sync.live.end":
        await this.bridge.end(path);
        return { ok: true };
      case "sync.live.log":
        // The page's own console has the code already (#n44wbb6y); only the desktop keeps a log file.
        return { ok: true };
      default:
        throw coded("unsupported_command");
    }
  }

  /** The page's answer to `live-ask` `id`. */
  answer(id: number, result: unknown): void {
    const resolve = this.asks.get(id);
    if (!resolve) return;
    this.asks.delete(id);
    resolve(result);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.bridge.closeAll().catch(() => undefined);
    for (const resolve of this.asks.values()) resolve(undefined);
    this.asks.clear();
    for (const release of this.pageLocks.values()) release();
    this.pageLocks.clear();
    this.held.clear();
    this.inRoom.clear();
  }

  private async open(path: string): Promise<unknown> {
    // Fail closed: an unknown role is read-only (never seeds).
    let readOnly = true;
    try {
      readOnly = this.deps.readOnly();
    } catch {
      readOnly = true;
    }
    const fileId = await this.fileIdFor(path, readOnly);
    if (!fileId) throw coded("not_live");
    if (!this.pageLocks.has(path) && !(await this.lockPage(path))) throw coded("live_elsewhere");
    try {
      const opened = await this.bridge.open({ path, fileId, readOnly });
      this.inRoom.add(path);
      return opened;
    } catch (error) {
      // Refused or offline. A session it replaced was stopped without a `closed`: none is left.
      this.inRoom.delete(path);
      throw error;
    } finally {
      this.settle(path);
    }
  }

  /**
   * Another tab may have the page live once this one is done with it: let go of the rounds and
   * out of the room (the last editor's end commit runs between the two). A reopen keeps it: the
   * page is in the room until the new session replaces the old. One device id in a room twice
   * would share counters.
   */
  private settle(path: string): void {
    if (this.held.has(path) || this.inRoom.has(path)) return;
    this.unlockPage(path);
  }

  /** As on the desktop: a page that sync knows, and not held back from a reader's time. */
  private async fileIdFor(path: string, readOnly: boolean): Promise<string | null> {
    const index = await loadIndex(`${this.deps.bindingDir}/index.json`).catch(() => null);
    const row = index?.rows.find((entry) => entry.kind === "page" && (entry.localPath === path || entry.path === path));
    if (!row) return null;
    if (!readOnly && (await isHeldBack(this.deps.bindingDir, row.localPath).catch(() => true))) return null;
    return row.fileId;
  }

  /** Hold the page's Web Lock until the session is over; false when another tab has it live. */
  private lockPage(path: string): Promise<boolean> {
    const locks = this.deps.locks;
    if (!locks) return Promise.resolve(true);
    return new Promise<boolean>((settle) => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((done) => { release = done; });
      void locks.request(livePageLockName(this.deps.vaultId, path), { ifAvailable: true }, async (lock) => {
        if (!lock) {
          settle(false);
          return;
        }
        this.pageLocks.set(path, release);
        settle(true);
        await held;
      }).catch(() => settle(false));
    });
  }

  private unlockPage(path: string): void {
    const release = this.pageLocks.get(path);
    this.pageLocks.delete(path);
    release?.();
  }

  private emit(event: LiveBridgeEvent): void {
    if (event.event === "closed") {
      this.inRoom.delete(event.path);
      this.settle(event.path);
    }
    this.deps.post({ type: "sync-state", state: event });
  }

  private ask(kind: "flush" | "map", request?: LiveMapRequest): Promise<unknown> {
    if (this.closed) return Promise.resolve(undefined);
    const id = this.nextAsk++;
    return new Promise((resolve) => {
      this.asks.set(id, resolve);
      this.deps.post({ type: "live-ask", id, kind, ...(request ? { request } : {}) });
    });
  }
}

function coded(code: string): Error {
  return Object.assign(new Error(code), { code });
}
