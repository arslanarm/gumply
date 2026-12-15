/**
 * L-E2: the live page binding. The renderer never owns a socket or a key: it
 * exchanges opaque Yjs/awareness bytes through the main-process bridge.
 *
 * Bridge shape (agreed with L-W1):
 * - commands: sync.live.open {path} -> {sessionId, role:"seed"|"bind"},
 *   sync.live.update {path,bytes}, sync.live.awareness {path,bytes},
 *   sync.live.close {path}, sync.live.end {path};
 * - events (kind "live", matched by sessionId/filePath): joined/seed, reset,
 *   update, awareness {device,deviceName}, peer, ended, closed, error.
 * Bytes are base64 strings; seed is renderer-driven, reset is main-driven.
 * `sync.live.open` is attempted for every page editor; main refuses it when the
 * vault is not synced or the file is not a page, and the page stays as it was.
 */
import { Extension, type Editor } from "@tiptap/core";
import * as Y from "yjs";
import { parseFrontmatter } from "@gumply/core";
import { liveStoredMarks, liveStoredMarksKey } from "./live-stored-marks.js";
import { defaultCursorBuilder, prosemirrorToYDoc, yDocToProsemirrorJSON, yCursorPlugin, ySyncPlugin, yUndoPlugin, ySyncPluginKey, yCursorPluginKey, yUndoPluginKey } from "y-prosemirror";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { DOMParser as PMDOMParser, type Node as PMNode } from "@tiptap/pm/model";
import { TextSelection, type Selection } from "@tiptap/pm/state";
import { syncBridge, syncCommand, type SyncEvent } from "../../lib/sync-bridge.js";
import { learnAwarenessPeers, rememberLivePageState, rememberPeers, type LivePeer } from "./live-presence-core.js";
import { liveMapOptions, mapJoin, mapLiveEdit, outsideDocs } from "./live-map.js";
import { normalizeEditorMarkdown } from "../../lib/markdown.js";
import { restoreSliceEscapes } from "../raw-markdown/block-source.js";
import { createRescuer, type Rescuer } from "./live-rescue.js";
import { leftReportOf, type LeftReport } from "./left-report.js";
import { flushAllSaves } from "../../lib/pending-saves.js";

const REMOTE = Symbol("live-remote");

/** Undo/redo through the live session's Yjs undo manager (own edits only). */
export function liveUndo(editor: Editor): boolean {
  const manager = yUndoPluginKey.getState(editor.state)?.undoManager;
  if (!manager || !manager.canUndo()) return false;
  manager.undo();
  return true;
}

export function liveRedo(editor: Editor): boolean {
  const manager = yUndoPluginKey.getState(editor.state)?.undoManager;
  if (!manager || !manager.canRedo()) return false;
  manager.redo();
  return true;
}

export interface LiveOpenResult {
  sessionId: string;
  /** seed: this device builds the Y doc from its parsed file and sends it first.
   * bind: wait for `reset` with the server state. */
  role: "seed" | "bind";
}

export interface LiveBridge {
  open(input: { path: string }): Promise<LiveOpenResult | { error: string; refused?: boolean }>;
  update(path: string, update: string): void | Promise<void>;
  awareness(path: string, awareness: string): void | Promise<void>;
  /** `left`: #2cfkvgw7, the editor's report of its room doc, for the sync round. */
  close(path: string, left?: LeftReport): void | Promise<void>;
  end?(path: string): void | Promise<void>;
  subscribe(sessionId: string, path: string, listener: (event: LiveEvent) => void): () => void;
  /** #5tuxvscu: main says live editing can open now (its bridge is up, its socket open). */
  onReady?(listener: () => void): () => void;
}

export interface LiveEvent {
  /** The room id when known; `""` for main's pre-session emits. */
  sessionId?: string;
  event: "joined" | "reset" | "update" | "awareness" | "peer" | "offline" | "online" | "diverged" | "ended" | "closed" | "error";
  /** L-W1/L-E3: the conflict copy holding the other bytes (vault-relative). */
  copyPath?: string;
  update?: string;
  awareness?: string;
  /** For `event:"peer"`: whether that device joined or left. */
  peer?: "joined" | "left";
  device?: string;
  deviceName?: string;
  seq?: number;
  code?: string;
  reason?: string;
}

function base64Bytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** The production adapter over the existing preload bridge (no socket/key here). */
export function windowLiveBridge(): LiveBridge | null {
  const bridge = syncBridge();
  if (!bridge) return null;
  return {
    async open(input) {
      let result: unknown;
      try {
        result = await syncCommand<unknown>("sync.live.open", input);
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        const refused = (error as { refused?: unknown } | null)?.refused === true;
        return { error: typeof code === "string" ? code : "live_unavailable", ...(refused ? { refused: true } : {}) };
      }
      if (!result || typeof result !== "object" || typeof (result as { sessionId?: unknown }).sessionId !== "string") {
        return { error: ((result as { error?: string } | null)?.error) ?? "live_unavailable" };
      }
      const row = result as { sessionId: string; role?: unknown };
      if (row.role !== "seed" && row.role !== "bind") return { error: "live_unavailable" };
      return { sessionId: row.sessionId, role: row.role };
    },
    update(path, update) { void syncCommand("sync.live.update", { path, bytes: update }); },
    awareness(path, awareness) { void syncCommand("sync.live.awareness", { path, bytes: awareness }); },
    close(path, left) { void syncCommand("sync.live.close", left ? { path, left } : { path }); },
    end(path) { void syncCommand("sync.live.end", { path }); },
    onReady(listener) {
      return bridge.onState((next: SyncEvent) => {
        const event = next as { kind?: unknown; event?: unknown } | null;
        if (event && event.kind === "live" && event.event === "ready") listener();
      });
    },
    subscribe(sessionId, path, listener) {
      return bridge.onState((next: SyncEvent) => {
        if (!next || typeof next !== "object") return;
        const event = next as { kind?: string; sessionId?: unknown; filePath?: unknown; path?: unknown; event?: unknown; peer?: unknown; peerEvent?: unknown; subevent?: unknown; state?: unknown; update?: unknown; awareness?: unknown; device?: unknown; deviceName?: unknown; seq?: unknown; code?: unknown; reason?: unknown; copyPath?: unknown };
        if (event.kind !== "live" || typeof event.event !== "string") return;
        // #zcd4ejnt: an empty id is "no session yet", the same for every page, so it never
        // matches by itself; such an event goes only to the page its path names.
        const sameSession = sessionId !== "" && event.sessionId === sessionId;
        const samePath = event.filePath === path || event.path === path;
        if (!sameSession && !samePath) return;
        let name = event.event;
        let peer: "joined" | "left" | undefined;
        if (name === "peer.joined" || name === "peer.left") {
          peer = name === "peer.joined" ? "joined" : "left";
          name = "peer";
        } else if (name === "peer") {
          const sub = event.peerEvent ?? event.peer ?? event.subevent ?? event.state;
          peer = sub === "joined" || sub === "left" ? sub : undefined;
        }
        listener({
          sessionId: typeof event.sessionId === "string" ? event.sessionId : "",
          event: name as LiveEvent["event"],
          ...(peer ? { peer } : {}),
          ...(typeof event.update === "string" ? { update: event.update } : {}),
          ...(typeof event.awareness === "string" ? { awareness: event.awareness } : {}),
          ...(typeof event.device === "string" ? { device: event.device } : {}),
          ...(typeof event.deviceName === "string" ? { deviceName: event.deviceName } : {}),
          ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
          ...(typeof event.code === "string" ? { code: event.code } : {}),
          ...(typeof event.reason === "string" ? { reason: event.reason } : {}),
          ...(typeof event.copyPath === "string" ? { copyPath: event.copyPath } : {}),
        });
      });
    },
  };
}

export interface LiveExtensionOptions {
  pageId: string;
  path: string;
  kind?: string;
  /** Read-only copies never open a session. */
  enabled?: boolean;
  /** Tests inject a double; production uses the window bridge. */
  bridge?: LiveBridge | null;
  user?: { name: string; color?: string };
  /** Tests can observe the current session. */
  onState?: (state: { sessionId: string | null; joined: boolean }) => void;
  /**
   * L-E3b: an outside write is accounted for: mapped into the document, or kept in a conflict
   * copy. `version` is the file's version for exactly those bytes, so the next save starts from
   * it. For a mapped one it's called in the same step as the edit: no save can go out between.
   * `fileText` (a copied one, or one that changed only the properties): the page text the file
   * holds now, which the session's replaces if it differs.
   */
  onOutsideAccounted?: (version: string, fileText?: string) => void;
  /**
   * #4qkzg8zp: true while the page waits for the room's state. The page can be typed in meanwhile,
   * but its saves wait: the join compares the file as it was opened with the room, and what was
   * typed is merged in once the room's state comes. False once it has, or the page stays a normal one.
   */
  onWaiting?: (waiting: boolean) => void;
  /**
   * #kzkvfbg7: the page's id now. A renamed page keeps its editor and its session; its live state
   * is told under the id it has now (`pageId` is the one it opened with).
   */
  currentPageId?: () => string;
  /**
   * #5vjgzpbb: the page belongs to a read member. Its editor shows the room but never saves the
   * file: a save would stamp the reader's `updated:`, and every later edit by the owner would then
   * meet a "changed" file and become a conflict copy.
   */
  onReadOnly?: (readOnly: boolean) => void;
  /** #5tuxvscu: lands the pending saves before a page opens again; false when one failed. */
  flushSaves?: () => Promise<boolean>;
  /**
   * #89eck9ze: after a room ended, ask the host for the latest saved page before reopening.
   * True when the page now holds the latest saved state; false when a reload/refresh is pending
   * or failed (do not reopen from the stale live doc).
   */
  refreshBeforeReopen?: () => Promise<boolean>;
}

/** The role sync last reported: a read member's page is locked from the start, not after asking. */
let knownRole: unknown;
/** How long a page waits for the room's state before it goes on as a normal page. */
export const LIVE_WAIT_MS = 15_000;
/**
 * #m4xra6w8: how long a page waits for `bridge.open` before giving up when the bridge itself
 * never answers. A live bridge built during start-up waits up to 30 s for it (the desktop and
 * browser startup gates), so the room wait above must not run during that time; keep a small
 * margin so the bridge's own timeout code is the one reported.
 */
export const LIVE_OPEN_WAIT_MS = 35_000;
/** #icrzufn7: at least this long between open attempts, and at most this many attempts per page. */
export const RETRY_BACKOFF_MS = 5_000;
export const RETRY_MAX_ATTEMPTS = 5;

/**
 * #n44wbb6y: a live code (counts only, never text, §1.3) in the page's console and, on the desktop,
 * in main's log, so a report says why a page stopped being live.
 */
function liveLog(code: string): void {
  console.warn(`[live] ${code}`);
  void syncCommand("sync.live.log", { code }).catch(() => undefined);
}

export function createLiveExtension(options: LiveExtensionOptions): Extension {
  return Extension.create({
    name: "gumplyLive",
    onCreate() {
      const editor = this.editor;
      if (options.enabled === false) return;
      if (options.kind && options.kind !== "page") return; // boards/bases/attachments never go live
      const bridge = options.bridge ?? windowLiveBridge();
      if (!bridge) return;
      const wasEditable = editor.isEditable;
      const storage = editor.storage as unknown as { markdown?: { parser?: { parse(md: string): import("@tiptap/pm/model").Node }; serializer?: { serialize(doc: unknown): string } } };
      const mapOptions = storage.markdown?.parser && storage.markdown.serializer
        ? liveMapOptions(
            editor.schema,
            (markdown: string) => {
              const html = storage.markdown!.parser!.parse(markdown) as unknown as string;
              const element = document.createElement("div");
              element.innerHTML = html;
              return PMDOMParser.fromSchema(editor.schema).parse(element);
            },
            (doc) => restoreSliceEscapes(normalizeEditorMarkdown(storage.markdown!.serializer!.serialize(doc))),
          )
        : null;
      const editorText = () => {
        if (!storage.markdown?.serializer) return "";
        return restoreSliceEscapes(normalizeEditorMarkdown(storage.markdown.serializer.serialize(editor.state.doc)));
      };
      const yText = (target: Y.Doc) => mapOptions ? mapOptions.serializeYDoc(target) : "";
      /** #2cfkvgw7: the room doc's state and text, for the round, leaving. */
      const leftReport = (): LeftReport | undefined =>
        doc && mapOptions ? leftReportOf(doc, (target) => mapOptions.serializeYDoc(target), bytesBase64) : undefined;
      type LiveMapFn = (request: unknown) => Promise<{ mapped: boolean; gone?: boolean; text?: string }>;
      const liveMaps = ((window as unknown as { __gumplyLiveMaps?: Map<string, Set<LiveMapFn>> }).__gumplyLiveMaps ??= new Map());
      const liveMap = async (request: { mode: "join" | "outside" | "copied" | "kept"; state?: string; pageId?: string; serverState?: string; base?: string; text?: string; frontmatter?: string; version?: string | null; history?: string[]; synced?: string }) => {
        // Main keys map requests by the vault-relative path (the same key as sync.live.*).
        if (request.pageId !== options.path) return { mapped: false };
        if (request.mode === "copied") {
          // Main has the outside bytes in a conflict copy: the page goes on with the session's text.
          // Never "mapped", so every editor open on this path hears it.
          if (doc && typeof request.version === "string") options.onOutsideAccounted?.(request.version, typeof request.text === "string" ? request.text : undefined);
          return { mapped: false };
        }
        if (!mapOptions) return { mapped: false };
        if (request.mode === "kept" && typeof request.state === "string") {
          // #5tuxvscu: an earlier room's state, as this page's text, for main to keep as a copy.
          const earlier = new Y.Doc();
          try {
            Y.applyUpdate(earlier, base64Bytes(request.state), "map-request");
            return { mapped: true, text: mapOptions.serializeYDoc(earlier) };
          } finally {
            earlier.destroy();
          }
        }
        if (request.mode === "join" && typeof request.serverState === "string" && typeof request.text === "string") {
          const server = new Y.Doc();
          Y.applyUpdate(server, base64Bytes(request.serverState), "map-request");
          const result = mapJoin(server, {
            text: request.text,
            ...(typeof request.base === "string" ? { base: request.base } : {}),
            ...(request.history ? { history: request.history.map(base64Bytes) } : {}),
            ...(typeof request.synced === "string" ? { synced: request.synced } : {}),
          }, mapOptions);
          if (result === "merged") pendingMapped = Y.encodeStateAsUpdate(server);
          server.destroy();
          return { mapped: result !== "differs" };
        }
        if (request.mode === "outside" && typeof request.text === "string" && typeof request.base === "string" && doc) {
          const prefix = typeof request.frontmatter === "string" ? request.frontmatter : "";
          const current = prefix + mapOptions.serializeYDoc(doc);
          const result = mapLiveEdit(doc, request.base, current, request.text, mapOptions, outsideDocs(request.base, request.text, mapOptions));
          if (result.mapped && typeof request.version === "string") {
            // Only the properties changed: they are in the file already, and the session holds none,
            // so there is nothing to write unless the page's text is newer than the file's.
            if (result.frontmatter !== undefined) options.onOutsideAccounted?.(request.version, parseFrontmatter(request.text).content);
            else options.onOutsideAccounted?.(request.version);
          }
          return { mapped: result.mapped };
        }
        return { mapped: false };
      };
      let instances = liveMaps.get(options.path);
      if (!instances) { instances = new Set(); liveMaps.set(options.path, instances); }
      instances.add(liveMap);
      // Two editors on one path (a split view) each keep their own mapper; the global asks
      // every instance for the path and takes the first that maps.
      (window as unknown as { __gumplyLiveMap?: LiveMapFn }).__gumplyLiveMap = async (request) => {
        const candidates = liveMaps.get((request as { pageId?: string }).pageId ?? options.path);
        // The page was closed while main was asking.
        if (!candidates) return { mapped: false, gone: true };
        for (const candidate of candidates) {
          const result = await candidate(request);
          if (result.mapped) return result;
        }
        return { mapped: false };
      };
      let doc: Y.Doc | null = null;
      let rescuer: Rescuer | null = null;
      let awareness: Awareness | null = null;
      let sessionId: string | null = null;
      let opened = false;
      let joined = false;
      let disposed = false;
      let unsubscribe: (() => void) | null = null;
      let openTimer: ReturnType<typeof setTimeout> | null = null;
      let bindTimer: ReturnType<typeof setTimeout> | null = null;
      let sessionEnded = false;
      let expectedSession: string | null = null;
      let sentSv: Uint8Array = Y.encodeStateVector(new Y.Doc());
      const peerNames = new Map<number, string>();
      const peerColors = new Map<number, string>();
      const peers = new Map<string, LivePeer>();
      let offline = false;
      let readOnly = false;
      /** Told the editor it is read-only from the last known role, until this page's answer comes. */
      let markedReadOnly = false;
      let waiting = false;
      let boundKnown = false;
      let active = false;
      let outside: { copyPath: string } | null = null;
      let pendingMapped: Uint8Array | null = null;
      let pendingSeedSend: Uint8Array | null = null;
      // Set below, where the wait for the room begins.
      let roomCame: () => void = () => undefined;
      // Set below: #5tuxvscu retries a failed open or a room that ended on ready/edit/focus.
      let armRetry: (allowTouch?: boolean) => void = () => undefined;
      let refreshAfterEnded: () => void = () => undefined;
      let readyOff: (() => void) | null = null;
      let readyPending = false;
      /** The last unavailable reason shown for this page; a retry failing the same way stays quiet. */
      let shownUnavailable: string | null = null;
      /**
       * What was typed while waiting: the page's text then and now, and the editor's document then
       * and now.
       */
      type Typed = { base: string; own: string; baseDoc: PMNode; ownDoc: PMNode };
      let typedWhileWaiting: () => Typed | null = () => null;
      let giveUp: () => void = () => undefined;
      const page = (text: string) => `---\nlive: true\n---\n${text}`;
      /** Each textblock's text, whitespace included: what the person sees and types into. */
      const textblocks = (node: PMNode): string[] => {
        const out: string[] = [];
        node.descendants((child) => {
          if (!child.isTextblock) return true;
          out.push(child.textContent);
          return false;
        });
        return out;
      };
      /**
       * Every block the person changed while waiting is in `merged` as they typed it. Markdown read
       * back can lose whitespace from a block's text while the block's kept source still shows it,
       * so the page's markdown alone can't tell (#3x9jnvwb).
       */
      const keepsTyped = (typed: Typed, merged: PMNode): boolean => {
        const counts = (texts: string[]) => {
          const map = new Map<string, number>();
          for (const text of texts) map.set(text, (map.get(text) ?? 0) + 1);
          return map;
        };
        const before = counts(textblocks(typed.baseDoc));
        const have = counts(textblocks(merged));
        // The blocks the person has now that the page didn't have: the ones they changed.
        for (const text of textblocks(typed.ownDoc)) {
          const unchanged = before.get(text) ?? 0;
          if (unchanged > 0) { before.set(text, unchanged - 1); continue; }
          const found = have.get(text) ?? 0;
          if (found === 0) return false;
          have.set(text, found - 1);
        }
        return true;
      };
      /**
       * Whether what was typed while waiting merges into the room's state `bytes` (tried on a copy),
       * exactly as typed: the editor's own document goes in, not its markdown read back, and every
       * block the person changed must come out as they typed it (#3x9jnvwb).
       */
      const typedMerges = (bytes: Uint8Array, typed: Typed): boolean => {
        if (!mapOptions) return false;
        const trial = new Y.Doc();
        try {
          Y.applyUpdate(trial, bytes, REMOTE);
          if (!mapLiveEdit(trial, page(typed.base), page(yText(trial)), page(typed.own), mapOptions, { other: typed.ownDoc, base: typed.baseDoc }).mapped) return false;
          return keepsTyped(typed, editor.schema.nodeFromJSON(yDocToProsemirrorJSON(trial, "prosemirror")));
        } catch {
          return false;
        } finally {
          trial.destroy();
        }
      };
      /**
       * Typing that doesn't merge with the room exactly: the page goes on as a normal one with the
       * person's text, and the app says live editing is unavailable for it (`giveUp`). A code only,
       * never text (§1.3).
       */
      const typedUnmerged = () => {
        liveLog("live_typed_unmerged");
        giveUp();
      };
      /**
       * #4qkzg8zp: put what was typed while waiting on top of the room's state, now bound, as this
       * device's own edit: `joined` (or the update handler) sends it. The caret stays where it was.
       */
      const mergeTyped = (typed: Typed, before: PMNode, selection: Selection) => {
        if (!doc || !mapOptions) return;
        mapLiveEdit(doc, page(typed.base), page(yText(doc)), page(typed.own), mapOptions, { other: typed.ownDoc, base: typed.baseDoc });
        // A caret before the first difference from what the person saw stays; one after it moves by
        // what the page grew. (With changes on both sides of it, by both: rare, and it stays close.)
        const after = editor.state.doc;
        const start = before.content.findDiffStart(after.content);
        const place = (pos: number) => start === null || pos <= start ? pos : pos + after.content.size - before.content.size;
        const at = (pos: number) => Math.max(0, Math.min(place(pos), after.content.size));
        try {
          editor.view.dispatch(editor.state.tr.setSelection(TextSelection.between(after.resolve(at(selection.anchor)), after.resolve(at(selection.head)))));
        } catch {
          // A caret that doesn't fit the merged page stays where binding put it.
        }
      };
      const pageIdNow = () => options.currentPageId?.() ?? options.pageId;
      const emitPageState = () => {
        const snapshot = { active, offline, readOnly, connecting: waiting && !offline, outside };
        rememberLivePageState(pageIdNow(), snapshot);
        window.dispatchEvent(new CustomEvent("gumply:live-page-state", {
          detail: { pageId: pageIdNow(), ...snapshot },
        }));
      };
      const showUnavailable = (code: string, detailCode?: string) => {
        const shown = `${code}:${detailCode ?? ""}`;
        if (code === "not_live" || shownUnavailable === shown) return;
        shownUnavailable = shown;
        window.dispatchEvent(new CustomEvent("gumply:live-unavailable", {
          detail: { pageId: pageIdNow(), ...(detailCode ? { code: detailCode } : {}) },
        }));
      };
      const clearUnavailable = () => { shownUnavailable = null; };
      const emitPresence = () => {
        const list = [...peers.values()];
        rememberPeers(pageIdNow(), list);
        window.dispatchEvent(new CustomEvent("gumply:live-peers", {
          detail: { pageId: pageIdNow(), peers: list },
        }));
      };
      const state = () => options.onState?.({ sessionId, joined });

      const markSent = () => { if (doc) sentSv = Y.encodeStateVector(doc); };
      const send = (bytes: Uint8Array) => { if (sessionId) void bridge.update(options.path, bytesBase64(bytes)); };

      /** Reconfigure once with all three: adding them one by one makes
       * ProseMirror destroy the freshly created undo manager's view. */
      const setLivePlugins = (plugins: import("@tiptap/pm/state").Plugin[]) => {
        editor.unregisterPlugin([ySyncPluginKey, yCursorPluginKey, yUndoPluginKey, liveStoredMarksKey]);
        if (plugins.length === 0) return;
        editor.view.updateState(editor.state.reconfigure({ plugins: [...editor.state.plugins, ...plugins] }));
      };

      const unbind = () => {
        setLivePlugins([]);
        awareness?.destroy();
        awareness = null;
        rescuer?.dispose();
        rescuer = null;
        doc?.destroy();
        doc = null;
        // peerNames/peerColors survive a reset: carets keep their label/colour.
      };

      const bind = (seed: Uint8Array | null) => {
        if (doc) return;
        doc = new Y.Doc();
        // #7igefiqq: puts back what of this device's own a remote structure change took.
        rescuer = createRescuer(doc, () => (disposed ? null : editor.view), { origin: REMOTE });
        doc.on("update", (update: Uint8Array, origin: unknown) => {
          if (origin !== REMOTE && joined && sessionId) {
            send(update);
            markSent();
          }
          // Before `joined`, local structs stay in the doc; `joined` sends the
          // delta from `sentSv`, so nothing typed in the gap is lost.
        });
        if (seed) Y.applyUpdate(doc, seed, REMOTE);
        markSent();
        awareness = new Awareness(doc);
        awareness.setLocalStateField("user", { name: options.user?.name ?? "Gumply", color: options.user?.color ?? "#5B8DEF" });
        awareness.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
          if (origin === REMOTE || !joined || !awareness) return;
          void bridge.awareness(options.path, bytesBase64(encodeAwarenessUpdate(awareness, [...added, ...updated, ...removed])));
        });
        const cursorBuilder = (user: { name: string; color: string }, clientId: number) =>
          defaultCursorBuilder({
            ...user,
            name: peerNames.get(clientId) ?? user?.name ?? "Gumply",
            color: peerColors.get(clientId) ?? user?.color ?? "#5B8DEF",
          });
        const undoManager = new Y.UndoManager(doc.getXmlFragment("prosemirror"), {
          trackedOrigins: new Set([ySyncPluginKey]),
        });
        setLivePlugins([
          ySyncPlugin(doc.getXmlFragment("prosemirror")),
          yCursorPlugin(awareness, { cursorBuilder }),
          yUndoPlugin({ undoManager }),
          liveStoredMarks(),
        ]);
        if (!options.user) {
          void syncCommand<{ deviceName?: unknown }>("sync.state").then((current) => {
            const name = current && typeof current.deviceName === "string" ? current.deviceName.trim() : "";
            if (name && awareness && !disposed) awareness.setLocalStateField("user", { name, color: "#5B8DEF" });
          }, () => undefined);
        }
        state();
      };

      /**
       * #9rmus68w: a remote change redraws the page with the selection ProseMirror holds. A caret the
       * browser has just moved (End, an arrow, a click) is read only on its next selectionchange: a
       * remote update in between would put the old selection back, and the next key would type over
       * it (a word, or a whole line, after a double or triple click). Read the DOM first; not while an
       * input method composes, where ProseMirror reads it when the composition ends.
       */
      const readDomFirst = () => {
        if (editor.view.composing) return;
        (editor.view as unknown as { domObserver?: { forceFlush?: (always?: boolean) => void } }).domObserver?.forceFlush?.(true);
      };
      const onEvent = (event: LiveEvent) => {
        if (disposed || sessionEnded) return;
        if (event.event === "reset" && event.update) {
          // `reset` is authoritative and replaces local state, never merges: a
          // rejoin must not keep a second history (duplicated text).
          // #y5vqbz24: the whole page is redrawn; the caret the browser moved is read first, as for an update.
          readDomFirst();
          const mapped = pendingMapped;
          const bytes = mapped ?? base64Bytes(event.update);
          const typed = typedWhileWaiting();
          if (typed && !typedMerges(bytes, typed)) return typedUnmerged();
          const { selection, doc: before } = editor.state;
          pendingMapped = null;
          if (mapped) pendingSeedSend = mapped;
          if (doc) unbind();
          bind(mapped ? null : bytes);
          if (mapped && doc) Y.applyUpdate(doc, mapped, REMOTE);
          if (typed) mergeTyped(typed, before, selection);
          roomCame();
          if (!readOnly && wasEditable) editor.setEditable(true);
          // Already joined: the room's first text came late, so no `joined` follows to send this.
          if (joined && pendingSeedSend) {
            send(pendingSeedSend);
            pendingSeedSend = null;
            markSent();
          }
          return;
        }
        if (event.event === "joined") {
          joined = true;
          if (offline) {
            offline = false;
            emitPageState();
          }
          if (doc) {
            const missing = Y.encodeStateAsUpdate(doc, sentSv);
            if (missing.length > 2) send(missing);
            if (pendingSeedSend) {
              send(pendingSeedSend);
              pendingSeedSend = null;
            }
            markSent();
          }
          if (awareness) {
            const ids = [...awareness.getStates().keys()];
            void bridge.awareness(options.path, bytesBase64(encodeAwarenessUpdate(awareness, ids)));
          }
          state();
          return;
        }
        if (event.event === "update" && event.update) {
          const bytes = base64Bytes(event.update);
          if (doc) readDomFirst();
          if (doc && rescuer) rescuer.apply(bytes);
          else if (doc) Y.applyUpdate(doc, bytes, REMOTE);
          else {
            // The page's first state, as in `reset`: main replays a room this device comes back
            // to as updates, and a joiner can be there before the seeding device's first one.
            const typed = typedWhileWaiting();
            if (typed && !typedMerges(bytes, typed)) return typedUnmerged();
            const { selection, doc: before } = editor.state;
            bind(bytes);
            if (typed) mergeTyped(typed, before, selection);
            roomCame();
            if (!readOnly && wasEditable) editor.setEditable(true);
          }
          // Do not markSent here: only what this device sent may advance the
          // vector, or the joined delta would skip our unsent local structs.
          return;
        }
        if (event.event === "awareness") {
          // The decrypted deviceName is the authoritative presence label.
          if (event.device && event.deviceName && peers.has(event.device)) {
            const current = peers.get(event.device)!;
            if (current.name !== event.deviceName) {
              peers.set(event.device, { id: event.device, name: event.deviceName });
              emitPresence();
            }
          }
          if (!event.awareness) return;
          const bytes = base64Bytes(event.awareness);
          if (!awareness) {
            // No binding yet: there is nothing to apply this to.
            return;
          }
          const before = new Set(awareness.getStates().keys());
          applyAwarenessUpdate(awareness, bytes, REMOTE);
          // A late joiner never gets a `peer joined` for devices already in the room, so a
          // named awareness that *adds* a client establishes membership. A removal (a
          // departing client) adds nothing and must not resurrect it.
          const after = awareness.getStates();
          const gained = [...after.keys()].some((client) => !before.has(client));
          if (gained && event.device && event.deviceName && !peers.has(event.device)) {
            peers.set(event.device, { id: event.device, name: event.deviceName });
            emitPresence();
          }
          if (event.deviceName) {
            learnAwarenessPeers(before, awareness.getStates().keys(), event.deviceName, event.device ?? event.deviceName, peerNames, peerColors);
          }
          return;
        }
        if (event.event === "peer") {
          if (event.peer !== "joined" && event.peer !== "left") return;
          const id = event.device ?? event.deviceName ?? "peer";
          if (event.peer === "left") peers.delete(id);
          else peers.set(id, { id, name: event.deviceName ?? "" });
          emitPresence();
          // #82nmu3ma: the newcomer gets no `peer joined` for who is already here, and what this
          // device said on its own join went by before it came: say it again, only this device's
          // own state, once per arrival (a remote awareness is never answered, so no echo).
          if (event.peer === "joined" && joined && awareness) {
            void bridge.awareness(options.path, bytesBase64(encodeAwarenessUpdate(awareness, [awareness.clientID])));
          }
          return;
        }
        if (event.event === "offline") {
          offline = true;
          emitPageState();
          return;
        }
        if (event.event === "online") {
          if (offline) {
            offline = false;
            emitPageState();
          }
          return;
        }
        if (event.event === "diverged") {
          outside = typeof event.copyPath === "string" ? { copyPath: event.copyPath } : null;
          emitPageState();
          return;
        }
        // #78f6j9t9: the room ended under the page (another device left last, or a rejoin was
        // refused): main releases the page itself and waits for this report of the room doc first,
        // so the round that follows has it, as on a close. Sent once: the page has no room after.
        const ended = event.event === "ended";
        if (ended && opened) {
          opened = false;
          void bridge.close(options.path, leftReport());
        }
        if (event.event === "closed" || event.event === "error" || event.event === "ended") {
          active = false;
          if (offline) offline = false;
          outside = null;
          if (ended) {
            // The room is gone; the page is a normal saved page now. Stop the old room wait/timers
            // first so an old 15 s give-up cannot kill the retry's open. A retry on the next edit,
            // focus or ready opens a new session with what it holds (beginWait resets its base).
            stopWaiting();
            if (retryTimer) clearTimeout(retryTimer);
            retryTimer = null;
            if (doc || awareness) unbind();
            sessionId = null;
            expectedSession = null;
            joined = false;
            needsRefresh = true;
            state();
            emitPageState();
          } else {
            emitPageState();
          }
          // Never leave the page frozen or say "Live with …" after it ended.
          if (!readOnly && wasEditable && !editor.isEditable) editor.setEditable(true, false);
          if (peers.size > 0) {
            peers.clear();
            emitPresence();
          }
          // #k45ep9f4: the rejoin after a lost connection was refused: a normal page that says so.
          if (event.reason === "refused") {
            const code = typeof event.code === "string" ? event.code : undefined;
            showUnavailable(code ?? "refused", code);
          }
          // #vg7dsqx9 / #icrzufn7: a full room refuses the join again; never loop reopen on it.
          const roomFull = event.reason === "refused" && event.code === "live_session_full";
          if (ended && !sessionEnded && !roomFull) refreshAfterEnded();
        }
      };

      // A read member must never be briefly editable while the role/session is fetched. Anyone else
      // types on while the page waits for the room (#4qkzg8zp): that is merged in once it comes.
      // The editor also needs to know it is read-only now, so a room update arriving before a fresh
      // role answer cannot make its page save (#5vjgzpbb, #vk3am832).
      if (knownRole === "read") {
        markedReadOnly = true;
        options.onReadOnly?.(true);
        if (wasEditable) editor.setEditable(false);
      }
      /** The page's text when it was opened, while it waits for the room; null after. */
      let waitBase: string | null = null;
      /** The page's document then: what the person changed is told from it (#3x9jnvwb). */
      let waitDoc = editor.state.doc;
      /** `open` was sent and hasn't answered: closing the page must end it. */
      let opening = false;
      const stopWaiting = () => {
        waitBase = null;
        readyOff?.();
        readyOff = null;
        readyPending = false;
        if (openTimer) clearTimeout(openTimer);
        openTimer = null;
        if (bindTimer) clearTimeout(bindTimer);
        bindTimer = null;
        if (!waiting) return;
        waiting = false;
        options.onWaiting?.(false);
        emitPageState();
      };
      /** The room's state is in the page. */
      roomCame = stopWaiting;
      typedWhileWaiting = () => {
        if (waitBase === null || readOnly) return null;
        const own = editorText();
        return own === waitBase ? null : { base: waitBase, own, baseDoc: waitDoc, ownDoc: editor.state.doc };
      };
      /** The page goes on as a normal one: what it holds now is what is saved, never the room's. */
      giveUp = () => {
        if (disposed || sessionEnded) return;
        sessionEnded = true;
        stopWaiting();
        if (wasEditable && !readOnly) editor.setEditable(true);
        unsubscribe?.();
        unsubscribe = null;
        if (opened || opening) void bridge.close(options.path, leftReport());
        opened = false;
        emitPresence();
        showUnavailable("wait_timeout");
      };
      // Any wait for the room ends here: a lost join, a slow round, no answer at all. #n44wbb6y: the
      // code says which stage it stopped at (the open still pending, or joined with no room state).
      const waitCode = () => `live_wait_gave_up:open=${opened ? "done" : opening ? "pending" : "none"}:joined=${joined ? 1 : 0}`;
      /** The page waits for the room from here, with what it holds now as the text it was opened with. */
      const beginWait = () => {
        // A read member must never be briefly editable while the role/session is fetched. Anyone else
        // types on while the page waits for the room (#4qkzg8zp): that is merged in once it comes.
        if (wasEditable && knownRole === "read" && !readOnly) editor.setEditable(false);
        waitBase = editorText();
        waitDoc = editor.state.doc;
        waiting = true;
        shownUnavailable = null;
        options.onWaiting?.(true);
        // #icrzufn7 review: connecting starts at once (when this page is known bound), so the
        // previous "unavailable" note goes as the retry starts; a failed retry brings it back.
        if (boundKnown) emitPageState();
        // #m4xra6w8: `open` may legitimately wait for start-up (up to 30 s in the bridge), so its
        // fallback is longer; the 15 s room wait starts only after open answers.
        openTimer = setTimeout(() => {
          liveLog(waitCode());
          giveUp();
        }, LIVE_OPEN_WAIT_MS);
      };

      /**
       * #5tuxvscu / #icrzufn7: an open that failed for want of a connection, or of main's live
       * editing (not up yet, or a vault switch), is tried again when main says it is ready, or on
       * the next edit or focus. A refusal a connection won't change (another tab, held-back page)
       * is not retried. A room that ended arms the same retry, so the page joins again on the next
       * edit, focus or ready.
       */
      const REOPEN_ON_READY = new Set(["offline", "not_ready", "not_live"]);
      let editorUpdateOff: ((props: { transaction?: { docChanged?: boolean } }) => void) | null = null;
      let editorFocusOff: (() => void) | null = null;
      let retryArmed = false;
      let retrying = false;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      /** Set when a room ends: the next reopen must load the latest saved state first. */
      let needsRefresh = false;
      let openAttempts = 0;
      let lastAttemptAt = -Infinity;
      type StartOutcome = "live" | "retry" | "retry-ready" | "done";
      const disarmRetry = () => {
        retryArmed = false;
        if (editorUpdateOff) editor.off("update", editorUpdateOff);
        if (editorFocusOff) editor.off("focus", editorFocusOff);
        editorUpdateOff = null;
        editorFocusOff = null;
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = null;
      };
      /** One coalesced retry: at least 5 s between open attempts; at most 5 attempts per page. */
      const requestRetry = () => {
        if (disposed || sessionEnded || retrying || retryTimer !== null) return;
        if (openAttempts >= RETRY_MAX_ATTEMPTS) return;
        const now = Date.now();
        const wait = Math.max(0, lastAttemptAt + RETRY_BACKOFF_MS - now);
        if (wait > 0) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            requestRetry();
          }, wait);
          return;
        }
        void reopen();
      };
      const reopen = async () => {
        if (disposed || retrying || sessionEnded) return;
        if (openAttempts >= RETRY_MAX_ATTEMPTS) return;
        openAttempts += 1;
        lastAttemptAt = Date.now();
        retrying = true;
        disarmRetry();
        let outcome: StartOutcome = "done";
        try {
          // An edit-triggered retry fires inside TipTap's update event: let the Editor's own
          // onUpdate queue its read first, so the flush below includes the key just typed.
          await Promise.resolve();
          // #89eck9ze: after a room ended, never reopen from the stale live doc; the host first
          // brings in the latest saved state (disk/round), BEFORE we flush B's typing. A pending
          // reload destroys this editor; a failed refresh waits for main's ready.
          let fresh = true;
          if (needsRefresh) {
            fresh = await (options.refreshBeforeReopen?.() ?? Promise.resolve(true)).catch(() => false);
            if (disposed || sessionEnded) {
              fresh = false;
              outcome = "done";
            } else if (!fresh) {
              liveLog("live_reopen_wait_refresh");
              outcome = "retry-ready";
            } else {
              needsRefresh = false;
            }
          }
          if (fresh) {
            // The page is a normal one now: what was typed meanwhile goes to the file first, so the
            // room's first state (compared with the file) never replaces text the file hasn't got.
            const saved = await (options.flushSaves ?? (() => flushAllSaves()))().catch(() => false);
            // Closed while the saves landed: it must not wait for a room again.
            if (disposed) outcome = "done";
            else if (!saved) {
              liveLog("live_reopen_unsaved");
              outcome = "retry-ready";
            } else {
              liveLog("live_reopen");
              opened = false;
              joined = false;
              sessionId = null;
              expectedSession = null;
              active = false;
              if (doc || awareness) unbind();
              if (!readOnly && wasEditable) editor.setEditable(true);
              beginWait();
              outcome = await startLive();
            }
          }
        } finally {
          retrying = false;
        }
        // A failed retry waits for main's ready; only the first failure after opening/ending
        // allows an edit/focus retry (armed by the initial start/ended paths below).
        if (!disposed && (outcome === "retry" || outcome === "retry-ready")) {
          if (openAttempts < RETRY_MAX_ATTEMPTS) {
            armRetry(false);
            if (readyPending) { readyPending = false; requestRetry(); }
          } else {
            readyOff?.();
            readyOff = null;
            readyPending = false;
          }
        } else if (outcome === "live") {
          openAttempts = 0;
          lastAttemptAt = -Infinity;
          readyOff?.();
          readyOff = null;
          readyPending = false;
        } else {
          // Non-retriable outcome (e.g. live_elsewhere): nothing should keep listening for ready.
          readyOff?.();
          readyOff = null;
          readyPending = false;
        }
      };
      const listenReady = () => {
        if (readyOff || !bridge.onReady || disposed) return;
        readyOff = bridge.onReady(() => {
          if (disposed) return;
          if (retrying) { readyPending = true; return; }
          if (retryArmed) requestRetry();
        }) ?? null;
      };
      armRetry = (allowTouch = true) => {
        if (disposed || sessionEnded || retryArmed || retrying) return;
        retryArmed = true;
        const fire = () => {
          if (!retryArmed) return;
          requestRetry();
        };
        // Main's ready event stays listened to across an in-flight retry (so a reconnect is not
        // lost); edit/focus retries are allowed only once per arming and never for not_live.
        listenReady();
        if (allowTouch) {
          // Only real edits retry: TipTap also emits update for transactions that don't change the
          // document (e.g. setEditable in the closed event after ended), which must not reopen.
          editorUpdateOff = ({ transaction }) => { if (transaction?.docChanged) fire(); };
          editor.on("update", editorUpdateOff);
          editorFocusOff = fire;
          editor.on("focus", fire);
        }
      };

      refreshAfterEnded = () => {
        if (disposed || sessionEnded) return;
        // Hold autosave while the host loads the latest saved page, so a key typed in this short
        // window cannot save over A's end commit and conflict.
        options.onWaiting?.(true);
        void (async () => {
          let fresh = true;
          try {
            fresh = await (options.refreshBeforeReopen?.() ?? Promise.resolve(true)).catch(() => false);
          } finally {
            if (!disposed) options.onWaiting?.(false);
          }
          if (disposed || sessionEnded) return;
          liveLog(`live_ended_refresh:${fresh ? "ok" : "wait"}`);
          if (fresh) {
            // Keep needsRefresh: before any later reopen, check disk again (A's end commit may
            // still be on its way when this first check ran).
            armRetry(true);
          } else {
            // A reload/remount is pending (this editor goes away), or the refresh failed; if this
            // editor stays, only ready may retry (the next reopen re-checks the disk first).
            armRetry(false);
          }
        })();
      };

      const startLive = async (): Promise<StartOutcome> => {
        const isRetry = retrying;
        try {
          // Only a bound (synced) vault can be live. Unsynchronized pages stay
          // editable at once; a read member is gated before open/seed.
          let current: { role?: unknown; vaultId?: unknown } | null = null;
          let known = false;
          try {
            current = await syncCommand<{ role?: unknown; vaultId?: unknown }>("sync.state");
            known = true;
            knownRole = current?.role;
          } catch {
            known = false;
          }
          if (disposed) return "done";
          if (known && typeof current?.vaultId !== "string") {
            // Not synced (unbound or signed out): no session; return the page to a quiet normal one.
            stopWaiting();
            if (wasEditable) editor.setEditable(true);
            return "done";
          }
          if (known && typeof current?.vaultId === "string") boundKnown = true;
          if (current?.role === "read") {
            readOnly = true;
            markedReadOnly = true;
            options.onReadOnly?.(true);
            // A read member cannot seed, but it still waits for the room's first state so it can
            // follow a writer's seed; the 15 s wait gives up on the synced file if none comes
            // (#vk3am832).
            editor.setEditable(false);
            editor.view.setProps({ editable: () => false });
            emitPageState();
          } else if (known && markedReadOnly) {
            if (typeof current?.role === "string") {
              // The earlier known role was read, but this page's answer is a real other role: the
              // page may be saved as usual again (e.g. a reader promoted to editor).
              markedReadOnly = false;
              readOnly = false;
              options.onReadOnly?.(false);
              if (wasEditable) editor.setEditable(true);
            } else {
              // No role answered: fail closed on the read-only page.
              readOnly = true;
            }
          }
          // #m4xra6w8: a bound page waiting for its live open says it is connecting.
          if (waiting) emitPageState();
          // Subscribe before `open`: main emits `reset`/`update`/`joined`/`diverged` while
          // `open` is still resolving. Buffer by path, then flush in order once the session id
          // is known.
          const buffered: LiveEvent[] = [];
          let buffering = true;
          const accept = (event: LiveEvent) =>
            !(expectedSession !== null && typeof event.sessionId === "string" && event.sessionId !== "" && event.sessionId !== expectedSession);
          unsubscribe?.();
          unsubscribe = bridge.subscribe("", options.path, (event) => {
            if (buffering) buffered.push(event);
            else if (accept(event)) onEvent(event);
          });

          if (sessionEnded) return "done";
          opening = true;
          const result = await bridge.open({ path: options.path }).finally(() => { opening = false; });
          if ("error" in result) {
            // #n44wbb6y: a code only (§1.3), so a report says why the page isn't live.
            // #sy2rben6: the session says whether the server refused the join for good (4xx);
            // any code it returns is then named `live_refused:<code>`, not a fixed name list.
            liveLog(`${result.refused === true ? "live_refused" : "live_open_failed"}:${result.error}`);
            if (isRetry) liveLog(`live_reopen_failed:${result.error}`);
            buffering = false;
            buffered.length = 0;
            unsubscribe?.();
            unsubscribe = null;
            stopWaiting();
            if (!readOnly && wasEditable) editor.setEditable(true);
            // No connection (or any other failure to open): the page is a normal one and says
            // live editing is unavailable. Only `not_live` (live editing off / page not synced)
            // stays a quiet normal page.
            if (!disposed && !sessionEnded) showUnavailable(result.error);
            if (!REOPEN_ON_READY.has(result.error) || disposed || sessionEnded) return "done";
            return result.error === "not_live" ? "retry-ready" : "retry";
          }
          if (disposed || sessionEnded) {
            // The editor closed, or gave up waiting, while open was in flight: release the session.
            void bridge.close(options.path);
            return "done";
          }
          opened = true;
          sessionId = result.sessionId;
          expectedSession = result.sessionId;
          if (openTimer) clearTimeout(openTimer);
          openTimer = null;
          if (result.role === "seed") {
            const base = prosemirrorToYDoc(editor.state.doc, "prosemirror");
            const full = Y.encodeStateAsUpdate(base);
            base.destroy();
            bind(full);
            if (!readOnly) send(full);
            markSent();
            // What was typed while waiting is in the page's text, so in the room's first state.
            stopWaiting();
            // The seeding device is editable from the start (unless it is a read member).
            if (!readOnly && wasEditable) editor.setEditable(true);
          }
          // Bind role: the page waits for the room's state (`reset`/`update`), at most LIVE_WAIT_MS.
          if (result.role !== "seed") {
            bindTimer = setTimeout(() => {
              liveLog(waitCode());
              giveUp();
            }, LIVE_WAIT_MS);
          }
          buffering = false;
          for (const event of buffered.splice(0)) {
            // Drop events from another session on the same path (a stale close/ended/offline).
            if (typeof event.sessionId === "string" && event.sessionId !== "" && event.sessionId !== expectedSession) continue;
            onEvent(event);
          }
          state();
          active = true;
          needsRefresh = false;
          openAttempts = 0;
          lastAttemptAt = -Infinity;
          clearUnavailable();
          emitPageState();
          if (isRetry) liveLog("live_reopen_ok");
          return "live";
        } catch {
          stopWaiting();
          if (!readOnly && wasEditable) editor.setEditable(true);
          // Live editing is an enhancement; a failed open leaves the page as it was.
          if (isRetry) liveLog("live_reopen_failed:error");
          return "done";
        }
      };
      beginWait();
      openAttempts = 1;
      lastAttemptAt = Date.now();
      void startLive().then((outcome) => {
        if (outcome === "retry") armRetry(true);
        else if (outcome === "retry-ready") armRetry(false);
      });

      const cleanup = () => {
        disposed = true;
        disarmRetry();
        readyOff?.();
        readyOff = null;
        const instances = liveMaps.get(options.path);
        instances?.delete(liveMap);
        if (instances && instances.size === 0) liveMaps.delete(options.path);
        if (liveMaps.size === 0) delete (window as unknown as { __gumplyLiveMap?: unknown }).__gumplyLiveMap;
        stopWaiting();
        unsubscribe?.();
        if (opened || opening) void bridge.close(options.path, leftReport());
        if (doc || awareness) unbind();
        peers.clear();
        peerNames.clear();
        peerColors.clear();
        emitPresence();
        sessionId = null;
        opened = false;
        joined = false;
        offline = false;
        active = false;
        outside = null;
        emitPageState();
        if (!readOnly && wasEditable) editor.setEditable(true);
      };
      (editor as Editor & { __liveCleanup?: () => void }).__liveCleanup = cleanup;
    },
    onDestroy() {
      (this.editor as Editor & { __liveCleanup?: () => void }).__liveCleanup?.();
    },
  });
}
