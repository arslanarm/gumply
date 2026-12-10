/**
 * L-E2: the live page binding. The renderer never owns a socket or a key: it
 * exchanges opaque Yjs/awareness bytes through the main-process bridge.
 *
 * Bridge shape (agreed with L-W1):
 * - commands: sync.live.open {path} -> {sessionId, role:"seed"|"bind"},
 *   sync.live.update {path,bytes}, sync.live.awareness {path,bytes},
 *   sync.live.close {path}, sync.live.end {path};
 * - events (kind "live", filtered by sessionId): joined/seed, reset, update,
 *   awareness, peer, ended, closed, error.
 * Bytes are base64 strings; seed is renderer-driven, reset is main-driven.
 */
import { Extension, type Editor } from "@tiptap/core";
import * as Y from "yjs";
import { prosemirrorToYDoc, yCursorPlugin, ySyncPlugin } from "y-prosemirror";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { syncBridge, syncCommand, type SyncEvent } from "../../lib/sync-bridge.js";

const REMOTE = Symbol("live-remote");

export interface LiveOpenResult {
  sessionId: string;
  /** seed: this device builds the Y doc from its parsed file and sends it first.
   * bind: wait for `reset` with the server state. */
  role: "seed" | "bind";
}

export interface LiveBridge {
  open(input: { path: string }): Promise<LiveOpenResult | { error: string }>;
  update(path: string, update: string): void | Promise<void>;
  awareness(path: string, awareness: string): void | Promise<void>;
  close(path: string): void | Promise<void>;
  end?(path: string): void | Promise<void>;
  subscribe(sessionId: string, listener: (event: LiveEvent) => void): () => void;
}

export interface LiveEvent {
  event: "joined" | "reset" | "update" | "awareness" | "peer" | "ended" | "closed" | "error";
  seed?: boolean;
  update?: string;
  awareness?: string;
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
      const result = await syncCommand<unknown>("sync.live.open", input);
      if (!result || typeof result !== "object" || typeof (result as { sessionId?: unknown }).sessionId !== "string") {
        return { error: ((result as { error?: string } | null)?.error) ?? "live_unavailable" };
      }
      const row = result as { sessionId: string; role?: unknown };
      if (row.role !== "seed" && row.role !== "bind") return { error: "live_unavailable" };
      return { sessionId: row.sessionId, role: row.role };
    },
    update(path, update) { void syncCommand("sync.live.update", { path, bytes: update }); },
    awareness(path, awareness) { void syncCommand("sync.live.awareness", { path, bytes: awareness }); },
    close(path) { void syncCommand("sync.live.close", { path }); },
    end(path) { void syncCommand("sync.live.end", { path }); },
    subscribe(sessionId, listener) {
      return bridge.onState((next: SyncEvent) => {
        if (!next || typeof next !== "object") return;
        const event = next as { kind?: string; sessionId?: unknown; event?: unknown; seed?: unknown; update?: unknown; awareness?: unknown; device?: unknown; deviceName?: unknown; seq?: unknown; code?: unknown; reason?: unknown };
        if (event.kind !== "live" || event.sessionId !== sessionId || typeof event.event !== "string") return;
        listener({
          event: event.event as LiveEvent["event"],
          ...(event.seed === true ? { seed: true } : {}),
          ...(typeof event.update === "string" ? { update: event.update } : {}),
          ...(typeof event.awareness === "string" ? { awareness: event.awareness } : {}),
          ...(typeof event.device === "string" ? { device: event.device } : {}),
          ...(typeof event.deviceName === "string" ? { deviceName: event.deviceName } : {}),
          ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
          ...(typeof event.code === "string" ? { code: event.code } : {}),
          ...(typeof event.reason === "string" ? { reason: event.reason } : {}),
        });
      });
    },
  };
}

export interface LiveExtensionOptions {
  pageId: string;
  path: string;
  /** Kept for callers that know it; the main side resolves the file from the open vault. */
  root?: string;
  kind?: string;
  /** Read-only copies never open a session. */
  enabled?: boolean;
  /** Tests inject a double; production uses the window bridge. */
  bridge?: LiveBridge | null;
  user?: { name: string; color?: string };
  /** Tests can observe the current session. */
  onState?: (state: { sessionId: string | null; joined: boolean }) => void;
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
      let doc: Y.Doc | null = null;
      let awareness: Awareness | null = null;
      let sessionId: string | null = null;
      let joined = false;
      let unsubscribe: (() => void) | null = null;
      let disposed = false;
      const state = () => options.onState?.({ sessionId, joined });

      const bind = (seed: Uint8Array | null) => {
        if (doc) return;
        doc = new Y.Doc();
        doc.on("update", (update: Uint8Array, origin: unknown) => {
          if (origin !== REMOTE && joined && sessionId) void bridge.update(options.path, bytesBase64(update));
        });
        if (seed) Y.applyUpdate(doc, seed, REMOTE);
        awareness = new Awareness(doc);
        awareness.setLocalStateField("user", { name: options.user?.name ?? "Gumply", color: options.user?.color ?? "#5B8DEF" });
        awareness.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
          if (origin === REMOTE || !joined || !sessionId || !awareness) return;
          void bridge.awareness(options.path, bytesBase64(encodeAwarenessUpdate(awareness, [...added, ...updated, ...removed])));
        });
        editor.registerPlugin(ySyncPlugin(doc.getXmlFragment("prosemirror")));
        editor.registerPlugin(yCursorPlugin(awareness));
        state();
      };

      const onEvent = (event: LiveEvent) => {
        if (disposed) return;
        if (event.event === "reset" && event.update) {
          // A joiner replaces its file-derived state with the server's.
          const bytes = base64Bytes(event.update);
          if (doc) Y.applyUpdate(doc, bytes, REMOTE);
          else bind(bytes);
          return;
        }
        if (event.event === "joined") {
          joined = true;
          // Announce this device's cursor to everyone (it was set before joining).
          if (awareness && sessionId) {
            const ids = [...awareness.getStates().keys()];
            void bridge.awareness(options.path, bytesBase64(encodeAwarenessUpdate(awareness, ids)));
          }
          state();
          return;
        }
        if (event.event === "update" && event.update) {
          const bytes = base64Bytes(event.update);
          if (!doc) bind(bytes);
          else Y.applyUpdate(doc, bytes, REMOTE);
          return;
        }
        if (event.event === "awareness" && event.awareness && awareness) {
          applyAwarenessUpdate(awareness, base64Bytes(event.awareness), REMOTE);
        }
      };

      void (async () => {
        try {
          const opened = await bridge.open({ path: options.path });
          if ("error" in opened || disposed) return;
          sessionId = opened.sessionId;
          unsubscribe = bridge.subscribe(sessionId, onEvent);
          if (opened.role === "seed") {
            // Renderer-driven seed: build the Y doc from the parsed file and send it first.
            const base = prosemirrorToYDoc(editor.state.doc, "prosemirror");
            const full = Y.encodeStateAsUpdate(base);
            base.destroy();
            bind(full);
            void bridge.update(options.path, bytesBase64(full));
          }
          // role "bind" waits for `reset` (the server state) before binding.
          state();
        } catch {
          // Live editing is an enhancement; a failed open leaves the page as it was.
        }
      })();

      const cleanup = () => {
        disposed = true;
        unsubscribe?.();
        void bridge.close(options.path);
        awareness?.destroy();
        awareness = null;
        doc?.destroy();
        doc = null;
        sessionId = null;
        joined = false;
      };
      (editor as Editor & { __liveCleanup?: () => void }).__liveCleanup = cleanup;
    },
    onDestroy() {
      (this.editor as Editor & { __liveCleanup?: () => void }).__liveCleanup?.();
    },
  });
}
