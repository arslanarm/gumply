/**
 * A TCP proxy in front of the test sync server for one device, to break its network the ways a real
 * one breaks (#k45ep9f4, from the live hunt #tptiqbfq). Point the device's sync API URL at `url`.
 *
 * - `pass`: traffic flows.
 * - `cut`: every connection is closed and new ones are refused, as when the network goes away.
 * - `freeze`: connections stay open but nothing gets through, as on a laptop that sleeps.
 * - `wakeHalfOpen()`: after a freeze, the server's side of every old connection is gone while the
 *   device's side never hears of it; new connections work again.
 */
import { createServer, Socket, type Server } from "node:net";

export type NetProxyMode = "pass" | "cut" | "freeze";

export interface NetProxy {
  url: string;
  mode(mode: NetProxyMode): void;
  wakeHalfOpen(): void;
  close(): Promise<void>;
}

export async function startNetProxy(target: URL): Promise<NetProxy> {
  let mode: NetProxyMode = "pass";
  const pairs = new Set<{ client: Socket; upstream: Socket; dead: boolean }>();
  const server: Server = createServer((client) => {
    if (mode === "cut") {
      client.destroy();
      return;
    }
    const upstream = new Socket();
    const pair = { client, upstream, dead: false };
    pairs.add(pair);
    upstream.connect(Number(target.port), target.hostname);
    const forward = (from: Socket, to: Socket) =>
      from.on("data", (chunk) => {
        // Dropped on the floor, as by a sleeping network.
        if (pair.dead || mode === "freeze") return;
        to.write(chunk);
      });
    forward(client, upstream);
    forward(upstream, client);
    const end = () => {
      pairs.delete(pair);
      if (!pair.dead) {
        client.destroy();
        upstream.destroy();
      }
    };
    client.on("close", end);
    upstream.on("close", end);
    client.on("error", () => undefined);
    upstream.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `${target.protocol}//127.0.0.1:${port}`,
    mode(next) {
      mode = next;
      if (next === "cut") {
        for (const pair of pairs) {
          pair.client.destroy();
          pair.upstream.destroy();
        }
      }
    },
    wakeHalfOpen() {
      for (const pair of pairs) {
        pair.dead = true;
        pair.upstream.destroy();
      }
      mode = "pass";
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const pair of pairs) {
          pair.client.destroy();
          pair.upstream.destroy();
        }
        server.close(() => resolve());
      }),
  };
}
