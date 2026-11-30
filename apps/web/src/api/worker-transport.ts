/**
 * Mobile spike only: run the API's Hono app in a Web Worker (in-memory vault)
 * and answer `/api/...` from it instead of the network. Behind the build flag
 * `VITE_GUMPLY_WORKER=1`; desktop and web builds never set it, so they are
 * unchanged (the branch is compiled out of their bundle by Vite).
 */

const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
const ENABLED = env?.VITE_GUMPLY_WORKER === "1";

interface Pending {
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

export function workerTransportEnabled(): boolean {
  return ENABLED;
}

if (ENABLED) {
  (globalThis as { __gumplySpikeFetch?: typeof workerFetch }).__gumplySpikeFetch = workerFetch;
}

function failAll(error: Error): void {
  for (const entry of pending.values()) entry.reject(error);
  pending.clear();
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const instance = new Worker(`${env?.BASE_URL ?? "/"}engine-worker.js`);
  instance.onmessage = (event: MessageEvent) => {
    const message = event.data as
      | { type: "ready"; timings: Record<string, number> }
      | { type: "response"; id: number; status?: number; statusText?: string; headers?: Array<[string, string]>; body?: ArrayBuffer; error?: string };
    if (message.type === "ready") {
      (globalThis as { __gumplySpikeTimings?: Record<string, number> }).__gumplySpikeTimings = message.timings;
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error !== undefined) {
      entry.reject(new Error(message.error));
      return;
    }
    const status = message.status ?? 500;
    const noBody = status === 204 || status === 205 || status === 304;
    entry.resolve(
      new Response(noBody ? null : (message.body ?? null), {
        status,
        statusText: message.statusText,
        headers: message.headers ?? [],
      }),
    );
  };
  instance.onerror = () => failAll(new Error("engine worker failed"));
  const notes = Number(new URL(globalThis.location.href).searchParams.get("notes")) || 200;
  instance.postMessage({ type: "init", notes, dbName: `gumply-spike-${notes}` });
  worker = instance;
  return instance;
}

function bodyOf(init: RequestInit | undefined): string | ArrayBuffer | undefined {
  const body = init?.body;
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof ArrayBuffer) return body;
  if (ArrayBuffer.isView(body)) {
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return bytes.slice().buffer;
  }
  throw new Error("worker transport: unsupported request body");
}

/** `/api/...` goes to the Worker when the flag is on; everything else to the network. */
export function apiTransportFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return workerTransportEnabled() && url.startsWith("/api") ? workerFetch(url, init) : fetch(input, init);
}

/** `fetch` that goes to the Worker's `app.fetch` instead of the network. */
export function workerFetch(url: string, init?: RequestInit): Promise<Response> {
  const instance = ensureWorker();
  const headers = new Headers(init?.headers);
  // The worker calls app.fetch in-process: no cross-site origin to guard.
  headers.delete("origin");
  const id = nextId;
  nextId += 1;
  const message = {
    type: "request" as const,
    id,
    url: new URL(url, globalThis.location.origin).href,
    method: (init?.method ?? "GET").toUpperCase(),
    headers: [...headers.entries()],
    body: bodyOf(init),
  };
  return new Promise<Response>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    instance.postMessage(message);
  });
}
