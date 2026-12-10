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
const TIMEOUT_MS = 15_000;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  // Only file reads; every other method/URL is left to the network.
  if (event.request.method !== "GET" && event.request.method !== "HEAD") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(FILE_PREFIX)) return;
  event.respondWith(serve(event));
});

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
