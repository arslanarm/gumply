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

/** Thrown when the user cancels a streamed download. */
export class ExportCancelledError extends Error {}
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
let refusing = false;
/** True when a download can stream through the Service Worker (no Blob in memory). */
export function canStreamExportDownload(): boolean {
  return typeof navigator !== "undefined" && "serviceWorker" in navigator && Boolean(navigator.serviceWorker.controller);
}

/**
 * Stream a generated file to the browser's download through the SW. The SW
 * answers `/__gumply-export/<id>` with a ReadableStream fed over this port and
 * `Content-Disposition: attachment`, so a large vault is never held whole.
 */
export async function streamExportDownload(name: string, produce: (write: (chunk: Uint8Array) => Promise<void>) => Promise<void>): Promise<void> {
  const container = navigator.serviceWorker;
  const controller = container.controller;
  if (!controller) throw new Error("No file Service Worker");
  const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  // Register the port with the SW *before* the download navigation: a download
  // request may have no clientId for the SW to look up.
  const channel = new MessageChannel();
  const port = channel.port1;
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The file Service Worker did not accept the export stream")), 15_000);
    port.onmessage = (message: MessageEvent) => {
      if ((message.data as { ready?: boolean } | undefined)?.ready) {
        clearTimeout(timer);
        resolve();
      }
    };
  });
  controller.postMessage({ type: "gumply-export-register", id }, [channel.port2]);
  await ready;

  let credits = 0;
  let cancelled = false;
  let wake: (() => void) | null = null;
  const wakeWaiter = () => {
    const waiter = wake;
    wake = null;
    waiter?.();
  };
  port.onmessage = (message: MessageEvent) => {
    const data = message.data as { pull?: boolean; cancelled?: boolean } | undefined;
    if (data?.pull) {
      credits += 1;
      wakeWaiter();
    } else if (data?.cancelled) {
      cancelled = true;
      wakeWaiter();
    }
  };

  const nextCredit = async (): Promise<void> => {
    while (credits === 0) {
      if (cancelled) throw new ExportCancelledError("Export cancelled");
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    if (cancelled) throw new ExportCancelledError("Export cancelled");
    credits -= 1;
  };

  // A top-level navigation is always intercepted by the controlling SW; an
  // anchor download can bypass it. The attachment header makes it download and
  // keeps this page in place.
  window.location.assign(`/__gumply-export/${id}?name=${encodeURIComponent(name)}`);
  try {
    await produce(async (chunk) => {
      await nextCredit();
      const copy = chunk.slice().buffer;
      port.postMessage({ chunk: copy }, [copy]);
    });
    if (cancelled) throw new ExportCancelledError("Export cancelled");
    port.postMessage({ done: true });
  } catch (error) {
    if (cancelled) throw new ExportCancelledError("Export cancelled");
    port.postMessage({ error: String(error) });
    throw error;
  } finally {
    port.close();
  }
}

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
  // Race the *whole* register → ready → controllerchange sequence against the
  // timeout: if install never completes, the app must still mount.
  const control = (async () => {
    await container.register(FILE_SW_URL, { scope: "/" });
    await container.ready;
    if (!container.controller) {
      await new Promise<void>((resolve) => {
        const done = () => {
          container.removeEventListener("controllerchange", done);
          resolve();
        };
        container.addEventListener("controllerchange", done);
      });
    }
  })().catch((error) => {
    console.warn("[gumply] file Service Worker registration failed:", error);
  });
  await Promise.race([control, new Promise<void>((resolve) => setTimeout(resolve, CONTROL_TIMEOUT_MS))]);
}

/**
 * The desktop/server-backed app: answer any request a leftover file SW posts
 * with `{ ok: false }` at once (so it falls back to the network immediately,
 * instead of waiting out the SW's 15 s timeout), and remove the registration
 * for the next navigation.
 */
export function refuseFileServiceWorkerRequests(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  if (refusing) return;
  refusing = true;
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as FileRequest | undefined;
    if (!data || data.type !== "gumply-file-request") return;
    event.ports[0]?.postMessage({ ok: false } satisfies FileReply);
  });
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
