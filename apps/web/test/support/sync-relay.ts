/**
 * Sync spike: the tiny local relay the phase-0 test runs on a random port.
 *
 * It is deliberately dumb: it forwards opaque frames to every other socket and
 * never holds a key. `captured` keeps every frame it saw, so a test can grep
 * them for plaintext.
 */
import { WebSocket, WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";

export interface Relay {
  port: number;
  captured: Uint8Array[];
  /** Connected client sockets, in connection order. */
  sockets: WebSocket[];
  close(): Promise<void>;
}

export async function startRelay(): Promise<Relay> {
  const captured: Uint8Array[] = [];
  const sockets: WebSocket[] = [];
  // The first frame is the opener's full state; hand it to later joiners.
  let seed: Uint8Array | null = null;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve, reject) => {
    wss.once("listening", resolve);
    wss.once("error", reject);
  });

  wss.on("connection", (socket) => {
    sockets.push(socket);
    if (seed) socket.send(seed);
    socket.on("message", (data: Buffer) => {
      const frame = new Uint8Array(data);
      if (!seed) seed = frame;
      captured.push(frame);
      for (const peer of sockets) {
        if (peer !== socket && peer.readyState === peer.OPEN) peer.send(data);
      }
    });
  });

  return {
    port: (wss.address() as AddressInfo).port,
    captured,
    sockets,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.terminate();
        wss.close(() => resolve());
      }),
  };
}

/** Open a client and collect every frame it receives. */
export function connect(port: number): Promise<{ socket: WebSocket; received: Uint8Array[] }> {
  const received: Uint8Array[] = [];
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  socket.on("message", (data: Buffer) => received.push(new Uint8Array(data)));
  return new Promise((resolve, reject) => {
    socket.once("open", () => resolve({ socket, received }));
    socket.once("error", reject);
  });
}

export function send(socket: WebSocket, frame: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.send(frame, (error) => (error ? reject(error) : resolve()));
  });
}

export async function waitFor(list: unknown[], count: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (list.length < count) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} items (got ${list.length})`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
