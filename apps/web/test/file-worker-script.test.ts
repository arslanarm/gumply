import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * B3: the file Service Worker script itself, run in a small sandbox. Proves it
 * serves only GET/HEAD under /api/files/, bridges through the page, and falls
 * back to the network when no page answers (a leftover SW on another build).
 */

const script = readFileSync(fileURLToPath(new URL("../public/gumply-file-worker.js", import.meta.url)), "utf8");

type Listener = (event: unknown) => void;

function loadSw(options: { client?: unknown; clients?: unknown[] }): {
  fetchHandler: Listener;
  messageHandler: Listener;
  networkFetches: unknown[];
} {
  const listeners = new Map<string, Listener[]>();
  const networkFetches: unknown[] = [];
  const sandbox = {
    URL,
    Response,
    Headers,
    Request,
    MessageChannel,
    ReadableStream,
    setTimeout,
    clearTimeout,
    self: {
      location: { origin: "http://app" },
      skipWaiting: () => undefined,
      clients: {
        get: async () => options.client,
        matchAll: async () => options.clients ?? [],
        claim: async () => undefined,
      },
      addEventListener: (type: string, listener: Listener) => {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
    },
    fetch: async (request: unknown) => {
      networkFetches.push(request);
      return new Response("network", { status: 200 });
    },
  };
  runInNewContext(script, sandbox);
  return { fetchHandler: listeners.get("fetch")![0]!, messageHandler: listeners.get("message")?.[0] ?? (() => undefined), networkFetches };
}

function fetchEvent(url: string, method = "GET", clientId = "c1") {
  const request = new Request(url, { method });
  const event = {
    request,
    clientId,
    result: undefined as Promise<Response> | undefined,
    respondWith(promise: Promise<Response>) {
      this.result = promise;
    },
  };
  return event;
}

describe("gumply-file-worker.js", () => {
  it("serves a /api/files GET through the page and marks the response", async () => {
    const client = {
      postMessage: (_message: unknown, transfer: MessagePort[]) => {
        transfer[0]!.postMessage({
          ok: true,
          status: 200,
          statusText: "OK",
          headers: [["content-type", "image/svg+xml"]],
          body: new Uint8Array([1, 2, 3]).buffer,
        });
      },
    };
    const { fetchHandler, networkFetches } = loadSw({ client });
    const event = fetchEvent("http://app/api/files/a.svg");
    fetchHandler(event);
    const response = await event.result!;
    expect(await response.text()).toBe("\u0001\u0002\u0003");
    expect(response.headers.get("x-gumply-file-sw")).toBe("1");
    expect(networkFetches).toHaveLength(0);
  });

  it("falls back to the network when no page answers", async () => {
    const { fetchHandler, networkFetches } = loadSw({ client: undefined, clients: [] });
    const event = fetchEvent("http://app/api/files/a.svg");
    fetchHandler(event);
    const response = await event.result!;
    expect(await response.text()).toBe("network");
    expect(networkFetches).toHaveLength(1);
  });

  it("falls back to the network when the page reports a failure", async () => {
    const client = { postMessage: (_m: unknown, transfer: MessagePort[]) => transfer[0]!.postMessage({ ok: false }) };
    const { fetchHandler, networkFetches } = loadSw({ client });
    const event = fetchEvent("http://app/api/files/a.svg");
    fetchHandler(event);
    expect(await (await event.result!).text()).toBe("network");
    expect(networkFetches).toHaveLength(1);
  });

  it("only handles GET/HEAD under /api/files/", () => {
    const { fetchHandler } = loadSw({});
    for (const [url, method] of [
      ["http://app/api/files/a.svg", "POST"],
      ["http://app/api/pages", "GET"],
      ["http://other/api/files/a.svg", "GET"],
    ] as const) {
      const event = fetchEvent(url, method);
      fetchHandler(event);
      expect(event.result).toBeUndefined();
    }
  });
});


describe("gumply-file-worker.js: streamed export", () => {
  beforeEach(() => vi.useRealTimers());
  afterEach(() => vi.useRealTimers());

  it("answers 204 for an export id with no registered port", async () => {
    const { fetchHandler } = loadSw({});
    const event = fetchEvent("http://app/__gumply-export/missing?name=x.zip");
    fetchHandler(event);
    const response = await event.result!;
    expect(response.status).toBe(204);
  });

  it("pulls one chunk per credit and honours cancellation", async () => {
    const { fetchHandler, messageHandler } = loadSw({});
    const channel = new MessageChannel();
    // Await the real MessageChannel post instead of a timer tick: under load a
    // fixed tick raced the SW's async delivery (and a leaked fake timer broke it).
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<{ predicate: (message: Record<string, unknown>) => boolean; resolve: (message: Record<string, unknown>) => void }> = [];
    channel.port1.onmessage = (message: MessageEvent) => {
      const data = message.data as Record<string, unknown>;
      const index = waiters.findIndex((waiter) => waiter.predicate(data));
      if (index >= 0) waiters.splice(index, 1)[0]!.resolve(data);
      else queue.push(data);
    };
    const nextMessage = (predicate: (message: Record<string, unknown>) => boolean = () => true) => {
      const index = queue.findIndex(predicate);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]!);
      return new Promise<Record<string, unknown>>((resolve) => waiters.push({ predicate, resolve }));
    };

    try {
      messageHandler({ data: { type: "gumply-export-register", id: "e1" }, ports: [channel.port2] } as unknown);
      await nextMessage((message) => message.ready === true);

      const event = fetchEvent("http://app/__gumply-export/e1?name=x.zip");
      fetchHandler(event);
      const response = await event.result!;
      const reader = response.body!.getReader();
      await nextMessage((message) => message.pull === true); // the stream asks for a chunk

      channel.port1.postMessage({ chunk: new Uint8Array([1, 2, 3]).buffer });
      const first = await reader.read();
      expect([...first.value!]).toEqual([1, 2, 3]);

      await reader.cancel();
      await nextMessage((message) => message.cancelled === true);
    } finally {
      channel.port1.close();
      channel.port2.close();
    }
  });
});
