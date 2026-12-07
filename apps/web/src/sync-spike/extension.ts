/**
 * Sync spike (park/sync-spike): bind the live TipTap editor to a Yjs document and
 * relay opaque, AES-256-GCM encrypted updates over a WebSocket.
 *
 * Roles: A opens first and seeds the session with its full state; B joins from
 * that seed (its own parsed document is replaced by the session document). The
 * production session-start diff (§3.2.1) is modelled in the spike's session
 * tests, not here.
 */
import { Extension, type Editor } from "@tiptap/core";
import * as Y from "yjs";
import { ySyncPlugin } from "y-prosemirror";
import { decryptUpdate, encryptUpdate } from "./crypto.js";
import type { SyncSpikeConfig } from "./config.js";

const REMOTE = Symbol("sync-spike-remote");

function base64Bytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function createSyncSpikeExtension(config: SyncSpikeConfig): Extension {
  let doc: Y.Doc | null = null;
  let key: CryptoKey | null = null;
  let socket: WebSocket | null = null;

  const send = async (update: Uint8Array) => {
    if (!key || !socket || socket.readyState !== WebSocket.OPEN) return;
    const frame = await encryptUpdate(key, config.epoch, config.vaultId, config.fileId, update);
    socket.send(frame);
  };

  const bind = (editor: Editor, initial: Uint8Array) => {
    doc = new Y.Doc();
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== REMOTE) void send(update);
    });
    Y.applyUpdate(doc, initial, REMOTE);
    editor.registerPlugin(ySyncPlugin(doc.getXmlFragment("prosemirror")));
  };

  const connect = (editor: Editor) => {
    void (async () => {
      key = await crypto.subtle.importKey("raw", base64Bytes(config.key) as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
      socket = new WebSocket(config.relay);
      socket.onmessage = (event) => {
        void (async () => {
          try {
            const frame = new Uint8Array(event.data as ArrayBuffer);
            const update = await decryptUpdate(key!, config.epoch, config.vaultId, config.fileId, frame);
            if (!doc) {
              if (config.role === "B") bind(editor, update);
              return;
            }
            Y.applyUpdate(doc, update, REMOTE);
          } catch {
            // A frame this device cannot decrypt is ignored (wrong key/epoch).
          }
        })();
      };
      socket.onopen = () => {
        if (config.role === "A" && doc) void send(Y.encodeStateAsUpdate(doc));
      };
    })();
  };

  return Extension.create({
    name: "syncSpike",
    addProseMirrorPlugins() {
      if (config.role !== "A") return [];
      doc = new Y.Doc();
      doc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin !== REMOTE) void send(update);
      });
      return [ySyncPlugin(doc.getXmlFragment("prosemirror"))];
    },
    onCreate() {
      connect(this.editor);
    },
    onDestroy() {
      socket?.close();
      socket = null;
      doc?.destroy();
      doc = null;
    },
  });
}
