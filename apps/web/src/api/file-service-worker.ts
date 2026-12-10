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

/** Register the SW and answer its file requests through `fetchImpl`. */
export function installFileServiceWorker(fetchImpl: EngineFetch): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const container = navigator.serviceWorker;
  container.addEventListener("message", (event: MessageEvent) => {
    void answerFileRequest(event, fetchImpl);
  });
  container.register(FILE_SW_URL, { scope: "/" }).catch((error) => {
    console.warn("[gumply] file Service Worker registration failed:", error);
  });
}

/** One `/api/files/*` request from the SW: run it in the engine, reply on the port. */
export async function answerFileRequest(event: MessageEvent, fetchImpl: EngineFetch): Promise<void> {
  const data = event.data as FileRequest | undefined;
  if (!data || data.type !== "gumply-file-request") return;
  const port = event.ports[0];
  if (!port) return;
  try {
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
