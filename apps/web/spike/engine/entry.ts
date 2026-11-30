// The spike worker: the real Hono app + VaultStore over an in-memory fs.
// Messages in: {type:"init", notes, dbName} then {type:"request", id, url,
// method, headers, body}. Out: {type:"ready", timings} then {type:"response", ...}.

import { createApp } from "../../../server/src/app.js";
import { VaultStore } from "../../../server/src/vault-store.js";
import { fixtureFiles } from "./fixtures.js";
import { fileCount, loadAll, openDatabase, persistAll, ROOT, seedFiles } from "./memfs.js";

interface InitMessage {
  type: "init";
  notes: number;
  dbName: string;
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

type FetchApp = { fetch: (request: Request) => Response | Promise<Response> };

let app: FetchApp | null = null;
let ready: Promise<{ timings: Record<string, number>; files: number; seeded: boolean }> | null = null;

function post(message: unknown, transfer: Transferable[] = []): void {
  (self as unknown as { postMessage: (value: unknown, transfer?: Transferable[]) => void }).postMessage(message, transfer);
}

async function boot(notes: number, dbName: string) {
  const t0 = performance.now();
  await openDatabase(dbName);
  const loaded = await loadAll();
  const t1 = performance.now();
  let seeded = false;
  if (loaded === 0) {
    seedFiles(fixtureFiles(notes));
    await persistAll();
    seeded = true;
  }
  const t2 = performance.now();
  const store = new VaultStore(ROOT, { instanceId: "spike-worker-0001" });
  await store.init();
  const t3 = performance.now();
  app = createApp({ vaultPath: ROOT, store, security: { webPorts: [4173, 5173, 8080], host: null, apiPort: null } });
  const t4 = performance.now();
  const timings: Record<string, number> = {
    dbOpenMs: Math.round(t1 - t0),
    seedMs: Math.round(t2 - t1),
    indexMs: Math.round(t3 - t2),
    appMs: Math.round(t4 - t3),
    totalMs: Math.round(t4 - t0),
    notes: fileCount(),
  };
  post({ type: "ready", timings, files: fileCount(), seeded, requestedNotes: notes });
  return { timings, files: fileCount(), seeded };
}

self.onmessage = async (event: MessageEvent<Incoming>) => {
  const message = event.data;
  if (message.type === "init") {
    ready ??= boot(message.notes, message.dbName);
    await ready;
    return;
  }
  if (message.type === "request") {
    try {
      await (ready ?? Promise.resolve());
      if (!app) throw new Error("worker is not initialised");
      const init: RequestInit = { method: message.method, headers: message.headers };
      if (message.body !== undefined) init.body = message.body;
      const response = await app.fetch(new Request(message.url, init));
      const body = new Uint8Array(await response.arrayBuffer());
      const headers: Array<[string, string]> = [];
      response.headers.forEach((value, key) => headers.push([key, value]));
      post({ type: "response", id: message.id, status: response.status, statusText: response.statusText, headers, body: body.buffer }, [body.buffer]);
    } catch (error) {
      post({ type: "response", id: message.id, error: String((error as Error)?.stack ?? error) });
    }
  }
};
