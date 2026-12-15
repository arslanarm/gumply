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

import { installBrowserPlatform } from "@gumply/sync-engine/browser";
import { bootEngine, type EngineHandle } from "./bootstrap.js";
import { createBrowserEngineFs } from "./sync-fs.js";
import { BrowserSyncService, type BrowserSyncConfig } from "./sync/service.js";

// B10a: sync shares this Worker's vault (single writer). Install the browser
// platform once before any sync command.
installBrowserPlatform({ fs: createBrowserEngineFs() });
import type { VaultStorageBackend } from "./storage/backend.js";
import { IndexedDbBackend } from "./storage/idb-backend.js";
import { MemoryBackend } from "./storage/memory-backend.js";
import { OpfsBackend, opfsSyncAccessSupported } from "./storage/opfs-backend.js";
import { ROOT } from "./storage/paths.js";

interface InitMessage {
  type: "init";
  vaultId: string;
  seedNotes?: number;
  fixture?: "small" | "realistic" | "media" | "large" | "csp";
  /** `false` forces the eager index (B2's comparison). */
  lazyIndex?: boolean;
  /** B4: arm the demo seed for the first list ("Try the demo vault"). */
  demo?: boolean;
  /** `false` forces the IndexedDB fallback (B1-5). */
  opfs?: boolean;
  /** B10a: sign-in/sync configuration; absent means no sync service. */
  sync?: BrowserSyncConfig;
}

interface RequestMessage {
  type: "request";
  id: number;
  url: string;
  method: string;
  headers: Array<[string, string]>;
  body?: ArrayBuffer | string;
}

interface CommandMessage {
  type: "command";
  id: number;
  name: string;
  args?: unknown;
}

/** #rhvuk939: the page's answer to a live `live-ask`. */
interface LiveAnswerMessage {
  type: "live-answer";
  id: number;
  result?: unknown;
}

type Incoming = InitMessage | RequestMessage | CommandMessage | LiveAnswerMessage;

let engine: EngineHandle | null = null;
let ready: Promise<EngineHandle> | null = null;
let backend: VaultStorageBackend | null = null;
let syncService: BrowserSyncService | null = null;

function post(message: unknown, transfer: Transferable[] = []): void {
  (self as unknown as { postMessage: (value: unknown, transfer?: Transferable[]) => void }).postMessage(message, transfer);
}

async function chooseBackend(message: InitMessage): Promise<VaultStorageBackend> {
  if (message.opfs !== false && opfsSyncAccessSupported()) {
    try {
      const opfs = new OpfsBackend(ROOT, message.vaultId);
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
    fixture: message.fixture,
    lazyIndex: message.lazyIndex,
    demo: message.demo,
    instanceId: `browser-${message.vaultId || "default"}-0001`,
  });
  post({ type: "ready", backend: engine.backendKind, timings: engine.timings, files: engine.files });
  // Background warm-up (eager) finished; the e2e can then time warm calls.
  void engine.store.warmed.then(() => post({ type: "warmed" })).catch(() => undefined);
  return engine;
}

self.onmessage = async (event: MessageEvent<Incoming>) => {
  const message = event.data;
  if (message.type === "init") {
    ready ??= boot(message);
    const handle = await ready;
    if (message.sync && !syncService) {
      syncService = new BrowserSyncService({ store: handle.store, liveStore: handle.store, post }, message.sync);
      void syncService.start();
    }
    return;
  }
  if (message.type === "live-answer") {
    syncService?.liveAnswer(message.id, message.result);
    return;
  }
  if (message.type === "command") {
    try {
      await (ready ?? Promise.reject(new Error("worker is not initialised")));
      if (!syncService) throw Object.assign(new Error("not_ready"), { code: "not_ready" });
      const result = await syncService.command(message.name, message.args);
      post({ type: "command-result", id: message.id, ok: true, result });
    } catch (error) {
      post({
        type: "command-result",
        id: message.id,
        ok: false,
        error: (error as Error)?.message ?? "command_failed",
        code: (error as { code?: unknown })?.code ?? "command_failed",
        ...((error as { refused?: unknown })?.refused === true ? { refused: true } : {}),
      });
    }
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
      if (syncService && ["POST", "PUT", "PATCH", "DELETE"].includes(message.method.toUpperCase()) && response.ok) {
        syncService.noteLocalChange();
      }
      post(
        { type: "response", id: message.id, status: response.status, statusText: response.statusText, headers, body: body.buffer },
        [body.buffer],
      );
    } catch (error) {
      post({ type: "response", id: message.id, error: String((error as Error)?.stack ?? error) });
    }
  }
};
