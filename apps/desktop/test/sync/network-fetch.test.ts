/**
 * #pqr5yrq9: a sync request sent into a network that is gone (half-open after sleep) has no answer
 * coming and fetch waits minutes; it is given up when the live socket finds the network lost.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { createNetworkFetch, NetworkLostError } from "../../src/sync/network-fetch.js";

async function serve(handler: (url: string, res: ServerResponse) => void): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => handler(req.url ?? "", res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, server };
}

const closed = (server: Server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });

describe("sync requests and a lost network (#pqr5yrq9)", () => {
  it("a request still waiting for its answer is given up, with network_lost", async () => {
    // Takes the request and never answers, like a server behind a dead connection.
    const { url, server } = await serve(() => undefined);
    const net = createNetworkFetch();
    try {
      const waiting = net.fetch(`${url}/api/vaults`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(net.abortWaiting()).toBe(1);
      const error = await waiting.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(NetworkLostError);
      // The sync host reads an AbortError as offline, not as an error to show.
      expect((error as Error).name).toBe("AbortError");
      // Nothing left to give up.
      expect(net.abortWaiting()).toBe(0);
    } finally {
      await closed(server);
    }
  });

  it("an answered request is not touched: its body (a download) still arrives", async () => {
    const { url, server } = await serve((_path, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write("first ");
      setTimeout(() => res.end("second"), 150);
    });
    const net = createNetworkFetch();
    try {
      const response = await net.fetch(`${url}/blob`);
      expect(net.abortWaiting()).toBe(0);
      expect(await response.text()).toBe("first second");
    } finally {
      await closed(server);
    }
  });

  it("the caller's own abort stays the caller's error", async () => {
    const { url, server } = await serve(() => undefined);
    const net = createNetworkFetch();
    try {
      const own = new AbortController();
      const waiting = net.fetch(`${url}/api/me`, { signal: own.signal });
      own.abort();
      const error = await waiting.catch((caught: unknown) => caught);
      expect(error).not.toBeInstanceOf(NetworkLostError);
      expect((error as Error).name).toBe("AbortError");
    } finally {
      await closed(server);
    }
  });

  it("requests on other paths go on (only the waiting ones are given up)", async () => {
    const { url, server } = await serve((path, res) => {
      if (path === "/fast") res.end("ok");
    });
    const net = createNetworkFetch();
    try {
      const slow = net.fetch(`${url}/slow`).catch((caught: unknown) => caught);
      expect(await (await net.fetch(`${url}/fast`)).text()).toBe("ok");
      net.abortWaiting();
      expect(await slow).toBeInstanceOf(NetworkLostError);
    } finally {
      await closed(server);
    }
  });
});
