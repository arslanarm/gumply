/**
 * The browser engine Worker (plan/web-app §2, B1).
 *
 * Built by `apps/web/scripts/build-engine-worker.mjs` into
 * `apps/web/public/engine-worker.js`. It runs the **unmodified** Hono app and
 * `VaultStore`, with `node:*` aliased to the shims under `src/engine/shims`,
 * and a vault on OPFS (IndexedDB where OPFS sync handles are missing).
 *
 * Messages:
 *   in  { type: "init", vaultId, seedNotes?, opfs? }
 *   in  { type: "request", id, url, method, headers, body? }
 *   out { type: "ready", backend, timings, files }
 *   out { type: "response", id, status, statusText, headers, body } | { id, error }
 */

import { bootEngine, type EngineHandle } from "./bootstrap.js";
import type { VaultStorageBackend } from "./storage/backend.js";
import { IndexedDbBackend } from "./storage/idb-backend.js";
import { MemoryBackend } from "./storage/memory-backend.js";
import { OpfsBackend, opfsSyncAccessSupported } from "./storage/opfs-backend.js";
import { ROOT } from "./storage/paths.js";

interface InitMessage {
  type: "init";
  vaultId: string;
  seedNotes?: number;
  /** `false` forces the IndexedDB fallback (B1-5). */
  opfs?: boolean;
  /**
   * Test-only (B1-4): when set, an OPFS write whose bytes contain this marker
   * posts "test-write-paused" after flushing the temp and before the move.
   * Set only through `?engine-test-pause-write=...`; a normal build never
   * passes it.
   */
  testPauseWrite?: string;
}

interface RequestMessage {
  type: "request";
  id: number;
  url: string;
  method: string;
  headers: Array<[string, string]>;
  body?: ArrayBuffer | string;
}

type Incoming = InitMessage | RequestMessage;

let engine: EngineHandle | null = null;
let ready: Promise<EngineHandle> | null = null;
let backend: VaultStorageBackend | null = null;

function post(message: unknown, transfer: Transferable[] = []): void {
  (self as unknown as { postMessage: (value: unknown, transfer?: Transferable[]) => void }).postMessage(message, transfer);
}

async function chooseBackend(message: InitMessage): Promise<VaultStorageBackend> {
  if (message.opfs !== false && opfsSyncAccessSupported()) {
    try {
      const pauseMarker = message.testPauseWrite;
      const hooks = pauseMarker
        ? {
            beforeMove: async (data: Uint8Array, path: string) => {
              // History snapshots also carry the text; pause on the user file.
              if (path.startsWith(".gumply/")) return;
              if (!new TextDecoder().decode(data).includes(pauseMarker)) return;
              post({ type: "test-write-paused" });
              await new Promise<void>(() => undefined); // the reload kills the Worker
            },
          }
        : {};
      const opfs = new OpfsBackend(ROOT, message.vaultId, hooks);
      await opfs.init();
      return opfs;
    } catch (error) {
      console.warn("[gumply] OPFS unavailable, using IndexedDB:", error);
    }
  }
  try {
    const idb = new IndexedDbBackend(`gumply-vault-${message.vaultId}`);
    await idb.init();
    return idb;
  } catch (error) {
    console.warn("[gumply] IndexedDB unavailable, using an in-memory vault:", error);
    return new MemoryBackend();
  }
}

async function boot(message: InitMessage): Promise<EngineHandle> {
  backend = await chooseBackend(message);
  engine = await bootEngine({
    backend,
    seedNotes: message.seedNotes,
    instanceId: `browser-${message.vaultId || "default"}-0001`,
  });
  post({ type: "ready", backend: engine.backendKind, timings: engine.timings, files: engine.files });
  return engine;
}

self.onmessage = async (event: MessageEvent<Incoming>) => {
  const message = event.data;
  if (message.type === "init") {
    ready ??= boot(message);
    await ready;
    return;
  }
  if (message.type === "request") {
    try {
      const handle = await (ready ?? Promise.reject(new Error("worker is not initialised")));
      const init: RequestInit = { method: message.method, headers: message.headers };
      if (message.body !== undefined) init.body = message.body;
      const response = await handle.app.fetch(new Request(message.url, init));
      const body = new Uint8Array(await response.arrayBuffer());
      const headers: Array<[string, string]> = [];
      response.headers.forEach((value, key) => headers.push([key, value]));
      post(
        { type: "response", id: message.id, status: response.status, statusText: response.statusText, headers, body: body.buffer },
        [body.buffer],
      );
    } catch (error) {
      post({ type: "response", id: message.id, error: String((error as Error)?.stack ?? error) });
    }
  }
};
