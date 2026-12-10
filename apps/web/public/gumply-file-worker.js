/*
 * Gumply browser build: serve /api/files/* from the engine Worker.
 *
 * The engine lives in a dedicated Worker in the page, and a Service Worker
 * cannot reach it directly. So this SW asks the page (through a
 * MessageChannel) to run the request through the existing Worker transport,
 * and answers the browser with the bytes. Registered only by the browser build
 * (apps/web/src/api/file-service-worker.ts); the desktop and server-backed app
 * never load it.
 */
const FILE_PREFIX = "/api/files/";
const EXPORT_PREFIX = "/__gumply-export/";
/** Ports for streamed downloads, registered by the page before navigating. */
const exportPorts = new Map();

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "gumply-export-register" && data.id && event.ports[0]) {
    exportPorts.set(data.id, event.ports[0]);
    // Acknowledge: the page waits for this before starting the download request,
    // which may otherwise reach the SW before this message does.
    event.ports[0].postMessage({ ready: true });
  }
});
const TIMEOUT_MS = 15_000;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  // Only file reads; every other method/URL is left to the network.
  if (event.request.method !== "GET" && event.request.method !== "HEAD") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith(EXPORT_PREFIX)) {
    // A generated download, streamed from the page (a large vault).
    event.respondWith(serveExport(event, url));
    return;
  }
  if (!url.pathname.startsWith(FILE_PREFIX)) return;
  event.respondWith(serve(event));
});

/** `GET /__gumply-export/<id>`: a ReadableStream fed by the page over a port. */
async function serveExport(event, url) {
  const id = url.pathname.slice(EXPORT_PREFIX.length);
  const port = exportPorts.get(id);
  // No registered port: answer 204 so the navigation is cancelled and the app
  // stays on its page (a 404/SPA fallback would unload it).
  if (!port) return new Response(null, { status: 204 });
  exportPorts.delete(id);
  const name = (url.searchParams.get("name") || "vault.zip").replace(/["\\]/g, "");
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      port.onmessage = (message) => {
        const data = message.data || {};
        if (data.done) {
          if (!closed) {
            closed = true;
            controller.close();
          }
        } else if (data.error) {
          if (!closed) {
            closed = true;
            controller.error(new Error(String(data.error)));
          }
        } else if (data.chunk) {
          if (closed) return;
          try {
            controller.enqueue(new Uint8Array(data.chunk));
          } catch {
            // the consumer cancelled; tell the page below via cancel()
          }
        }
      };
    },
    // Credit-based flow: one `pull` per chunk the stream can take, so the page
    // never runs ahead of the download (the ZIP never queues whole).
    pull() {
      port.postMessage({ pull: true });
    },
    cancel() {
      port.postMessage({ cancelled: true });
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${name}"`,
      "cache-control": "no-store",
    },
  });
}

async function serve(event) {
  const client = event.clientId
    ? await self.clients.get(event.clientId)
    : (await self.clients.matchAll({ type: "window", includeUncontrolled: true }))[0];
  // A leftover SW on an origin now serving the server-backed app has no page to
  // answer: fall back to the network rather than fail.
  if (!client) return fetch(event.request);

  const channel = new MessageChannel();
  const reply = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), TIMEOUT_MS);
    channel.port1.onmessage = (message) => {
      clearTimeout(timer);
      resolve(message.data);
    };
  });
  client.postMessage(
    { type: "gumply-file-request", url: event.request.url, method: event.request.method },
    [channel.port2],
  );

  const answer = await reply;
  if (!answer || !answer.ok) return fetch(event.request);
  // Range isn't forwarded, so audio/video get a full 200 body (fine for now).
  const body = event.request.method === "HEAD" ? null : answer.body;
  const headers = new Headers(answer.headers);
  headers.set("x-gumply-file-sw", "1"); // lets a test prove where the bytes came from
  return new Response(body, { status: answer.status, statusText: answer.statusText, headers });
}
