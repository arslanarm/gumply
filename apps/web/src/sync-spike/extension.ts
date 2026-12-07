/**
 * Sync spike (park/sync-spike): bind the live TipTap editor to a Yjs document and
 * relay opaque, AES-256-GCM encrypted updates over a WebSocket.
 *
 * Roles: A opens first and seeds the session with its full state; B joins from
 * that seed (its own parsed document is replaced by the session document). A
 * device resuming after a crash already has a persisted state and binds at once.
 * The production session-start diff (§3.2.1) is modelled in the spike's session
 * tests, not here.
 */
import { Extension, type Editor } from "@tiptap/core";
import * as Y from "yjs";
import { prosemirrorToYDoc, ySyncPlugin } from "y-prosemirror";
import { decryptUpdate, encryptUpdate } from "./crypto.js";
import type { SyncSpikeConfig } from "./config.js";

const REMOTE = Symbol("sync-spike-remote");

function base64Bytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function createSyncSpikeExtension(config: SyncSpikeConfig): Extension {
  let doc: Y.Doc | null = null;
  let key: CryptoKey | null = null;
  let socket: WebSocket | null = null;

  /** Encrypted payload: [kind:1][body]. kind 0 = a Y update, kind 1 = a state-vector request. */
  const sendPayload = async (kind: number, body: Uint8Array) => {
    if (!key || !socket || socket.readyState !== WebSocket.OPEN) return;
    const payload = new Uint8Array(body.length + 1);
    payload[0] = kind;
    payload.set(body, 1);
    const frame = await encryptUpdate(key, config.epoch, config.vaultId, config.fileId, payload);
    socket.send(frame);
  };
  const send = (update: Uint8Array) => sendPayload(0, update);

  /** Ask every peer for what this device is missing (state vector, then the missing update). */
  const requestMissing = () => {
    if (doc) void sendPayload(1, Y.encodeStateVector(doc));
  };

  /** Create the session document, then bind the editor to it (plugin init renders Y into PM). */
  const bind = (editor: Editor, initial: Uint8Array) => {
    if (doc) return;
    doc = new Y.Doc();
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== REMOTE) void send(update);
    });
    Y.applyUpdate(doc, initial, REMOTE);
    editor.registerPlugin(ySyncPlugin(doc.getXmlFragment("prosemirror")));
    requestMissing();
  };

  const connect = (editor: Editor) => {
    void (async () => {
      key = await crypto.subtle.importKey("raw", base64Bytes(config.key) as BufferSource, "AES-GCM", false, [
        "encrypt",
        "decrypt",
      ]);
      socket = new WebSocket(config.relay);
      socket.binaryType = "arraybuffer";
      socket.onmessage = (event) => {
        void (async () => {
          try {
            const frame = new Uint8Array(event.data as ArrayBuffer);
            const payload = await decryptUpdate(key!, config.epoch, config.vaultId, config.fileId, frame);
            const kind = payload[0];
            const body = payload.subarray(1);
            if (kind === 1) {
              // A peer asked for what it lacks: send it the delta from its state vector.
              if (doc) {
                const missing = Y.encodeStateAsUpdate(doc, body);
                if (missing.length > 2) void send(missing);
              }
              return;
            }
            if (!doc) {
              if (config.role === "B") bind(editor, body);
              return;
            }
            Y.applyUpdate(doc, body, REMOTE);
          } catch {
            // A frame this device cannot decrypt is ignored (wrong key/epoch).
          }
        })();
      };
      socket.onopen = () => {
        // The opener seeds; a resumed device also pushes its state, then asks for what it missed.
        if ((config.role === "A" || config.resume) && doc) void send(Y.encodeStateAsUpdate(doc));
        requestMissing();
      };
    })();
  };

  return Extension.create({
    name: "syncSpike",
    onCreate() {
      const editor = this.editor;
      // Test bridge: persist `<userData>/sync/…/*.ydoc` without a preload in the window.
      (window as unknown as Record<string, unknown>).__syncSpike = {
        stateBase64: () => (doc ? bytesBase64(Y.encodeStateAsUpdate(doc)) : ""),
        connected: () => socket?.readyState === WebSocket.OPEN,
      };
      if (config.role === "A" || config.resume) {
        const base = prosemirrorToYDoc(editor.state.doc, "prosemirror");
        const initial = Y.encodeStateAsUpdate(base);
        base.destroy();
        bind(editor, config.resume ? base64Bytes(config.resume) : initial);
      }
      connect(editor);
    },
    onDestroy() {
      delete (window as unknown as Record<string, unknown>).__syncSpike;
      socket?.close();
      socket = null;
      doc?.destroy();
      doc = null;
    },
  });
}
