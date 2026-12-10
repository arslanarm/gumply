/**
 * Browser build only: register the Service Worker that serves `/api/files/*`
 * from the engine Worker (plan/web-app §2/§8 B3).
 *
 * `<img src>`, page covers, `window.open` and `fetch(fileUrl(...))` bypass the
 * Worker transport (they are not `/api` fetches made by `client.ts`), so in the
 * browser build they would hit the network. The SW intercepts them, asks this
 * page through a MessageChannel, and the page answers through the same Worker
 * transport. `fileUrl()` stays synchronous, and the desktop/server app never
 * registers it.
 */

export const FILE_SW_URL = "/gumply-file-worker.js";
const CONTROL_TIMEOUT_MS = 4_000;

export type EngineFetch = (url: string, init?: RequestInit) => Promise<Response>;

interface FileRequest {
  type: "gumply-file-request";
  url: string;
  method: string;
}

interface FileReply {
  ok: boolean;
  status?: number;
  statusText?: string;
  headers?: Array<[string, string]>;
  body?: ArrayBuffer | null;
  error?: string;
}

let listening = false;

function listenForFileRequests(fetchImpl: EngineFetch): void {
  if (listening) return;
  listening = true;
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    void answerFileRequest(event, fetchImpl);
  });
}

/**
 * Register the SW and wait (briefly) until it controls this page, so the first
 * page render's images already come from the engine. Never rejects: on a
 * timeout or failure the app mounts anyway.
 */
export async function ensureFileServiceWorker(fetchImpl: EngineFetch): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const container = navigator.serviceWorker;
  listenForFileRequests(fetchImpl);
  try {
    await container.register(FILE_SW_URL, { scope: "/" });
    await container.ready;
    if (!container.controller) {
      await new Promise<void>((resolve) => {
        const done = () => {
          container.removeEventListener("controllerchange", done);
          resolve();
        };
        container.addEventListener("controllerchange", done);
        setTimeout(done, CONTROL_TIMEOUT_MS);
      });
    }
  } catch (error) {
    console.warn("[gumply] file Service Worker registration failed:", error);
  }
}

/** The desktop/server-backed app: remove any file SW a browser build left. */
export function unregisterFileServiceWorker(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  void navigator.serviceWorker
    .getRegistrations()
    .then((registrations) =>
      Promise.all(
        registrations
          .filter((registration) =>
            [registration.active, registration.waiting, registration.installing].some((worker) => worker?.scriptURL.endsWith(FILE_SW_URL)),
          )
          .map((registration) => registration.unregister()),
      ),
    )
    .catch(() => undefined);
}

/**
 * One `/api/files/*` request from the SW: run it in the engine, reply on the
 * port. Only file reads (GET/HEAD under `/api/files/`) are served.
 */
export async function answerFileRequest(event: MessageEvent, fetchImpl: EngineFetch): Promise<void> {
  const data = event.data as FileRequest | undefined;
  if (!data || data.type !== "gumply-file-request") return;
  const port = event.ports[0];
  if (!port) return;
  try {
    const pathname = new URL(data.url).pathname;
    if (!pathname.startsWith("/api/files/") || (data.method !== "GET" && data.method !== "HEAD")) {
      port.postMessage({ ok: false, error: "not a file read" } satisfies FileReply);
      return;
    }
    // The engine route is a GET; HEAD only needs the metadata.
    const response = await fetchImpl(data.url, { method: data.method === "HEAD" ? "GET" : data.method });
    const body = data.method === "HEAD" ? null : await response.arrayBuffer();
    const reply: FileReply = {
      ok: true,
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers.entries()],
      body,
    };
    port.postMessage(reply, body ? [body] : []);
  } catch (error) {
    port.postMessage({ ok: false, error: String(error) } satisfies FileReply);
  }
}
