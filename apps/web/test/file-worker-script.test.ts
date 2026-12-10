import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

/**
 * B3: the file Service Worker script itself, run in a small sandbox. Proves it
 * serves only GET/HEAD under /api/files/, bridges through the page, and falls
 * back to the network when no page answers (a leftover SW on another build).
 */

const script = readFileSync(fileURLToPath(new URL("../public/gumply-file-worker.js", import.meta.url)), "utf8");

type Listener = (event: unknown) => void;

function loadSw(options: { client?: unknown; clients?: unknown[] }): {
  fetchHandler: Listener;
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
  return { fetchHandler: listeners.get("fetch")![0]!, networkFetches };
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
