/**
 * L-W1: one device socket (`plan/sync-live` §15.2.1) routes JSON text to the
 * triggers and binary frames to the live relay, and reconnects after a close.
 */
import { describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { startDeviceSocket } from "../../src/sync/device-socket.js";

async function server(): Promise<{ wss: WebSocketServer; port: number; close(): Promise<void> }> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const port = (wss.address() as { port: number }).port;
  return { wss, port, close: () => new Promise<void>((resolve) => wss.close(() => resolve())) };
}

describe("device socket", () => {
  it("routes JSON text to onText and binary frames to onBinary", async () => {
    const { wss, port, close } = await server();
    const texts: string[] = [];
    const binaries: number[] = [];
    const socket = startDeviceSocket({
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      onText: (text) => texts.push(text),
      log: () => undefined,
    });
    socket.onBinary((data) => binaries.push(data[0] ?? -1));
    try {
      await new Promise<void>((resolve) => wss.once("connection", (ws: WebSocket) => {
        ws.send(JSON.stringify({ event: "vault.updated", vault: "v", seq: 1 }));
        ws.send(new Uint8Array([7, 0, 0, 0, 0]), { binary: true });
        setTimeout(resolve, 100);
      }));
      expect(texts).toHaveLength(1);
      expect(JSON.parse(texts[0]!)).toMatchObject({ event: "vault.updated", seq: 1 });
      expect(binaries).toEqual([7]);
    } finally {
      socket.stop();
      await close();
    }
  });

  it("sends binary frames from the client", async () => {
    const { wss, port, close } = await server();
    const received: Uint8Array[] = [];
    const socket = startDeviceSocket({
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      onText: () => undefined,
      log: () => undefined,
    });
    let open = false;
    socket.onOpen(() => { open = true; });
    try {
      await new Promise<void>((resolve) => wss.once("connection", (ws: WebSocket) => {
        ws.on("message", (data, isBinary) => {
          if (isBinary) received.push(new Uint8Array(data as Buffer));
          resolve();
        });
        const wait = setInterval(() => {
          if (open && socket.sendBinary(new Uint8Array([9, 8, 7]))) clearInterval(wait);
        }, 10);
      }));
      expect(Array.from(received[0] ?? [])).toEqual([9, 8, 7]);
    } finally {
      socket.stop();
      await close();
    }
  });

  it("a held-down socket stays down until let go, then connects at once (#4qkzg8zp test seam)", async () => {
    const { wss, port, close } = await server();
    let connections = 0;
    wss.on("connection", () => { connections += 1; });
    const socket = startDeviceSocket({
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      onText: () => undefined,
      log: () => undefined,
      retryMs: 10,
    });
    const opened = () => new Promise<void>((resolve) => { const off = socket.onOpen(() => { off(); resolve(); }); });
    try {
      await opened();
      const down = new Promise<void>((resolve) => { const off = socket.onDown(() => { off(); resolve(); }); });
      socket.holdDown!(true);
      await down;
      // Many retry periods: none of them connects.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(socket.isOpen()).toBe(false);
      expect(connections).toBe(1);
      const again = opened();
      socket.holdDown!(false);
      await again;
      expect(socket.isOpen()).toBe(true);
      expect(connections).toBe(2);
    } finally {
      socket.stop();
      await close();
    }
  });

  it("reports a 4401 close and reconnects with backoff", async () => {
    const { wss, port, close } = await server();
    const closes: number[] = [];
    const opens: boolean[] = [];
    let connections = 0;
    wss.on("connection", (ws: WebSocket) => {
      connections += 1;
      if (connections === 1) setTimeout(() => ws.close(4401, "revoked"), 20);
    });
    const socket = startDeviceSocket({
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      onText: () => undefined,
      log: () => undefined,
      retryMs: 20,
    });
    // #hdzgcn5j: wait on the socket's own events, not on the server's connection count. The server
    // sees the second connection before the client handles its "open", so under load a poll on
    // the server side could finish while the client's reconnect "open" was still pending.
    const firstClose = new Promise<number>((resolve) => socket.onClose((code) => {
      closes.push(code);
      resolve(code);
    }));
    const reopened = new Promise<void>((resolve) => socket.onOpen((reconnected) => {
      opens.push(reconnected);
      if (reconnected) resolve();
    }));
    try {
      expect(await firstClose).toBe(4401);
      await reopened;
      expect(connections).toBeGreaterThanOrEqual(2);
      // The first open is not a reconnect; a later open is.
      expect(opens[0]).toBe(false);
      expect(opens).toContain(true);
    } finally {
      socket.stop();
      await close();
    }
  });

  it("stops and does not reconnect on a 4403 close (removed device)", async () => {
    const { wss, port, close } = await server();
    const closes: number[] = [];
    let stopped = 0;
    let connections = 0;
    wss.on("connection", (ws: WebSocket) => {
      connections += 1;
      setTimeout(() => ws.close(4403, "removed"), 20);
    });
    const socket = startDeviceSocket({
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      onText: () => undefined,
      log: () => undefined,
      retryMs: 10,
    });
    socket.onClose((code) => closes.push(code));
    socket.onStop(() => { stopped += 1; });
    try {
      await expect.poll(() => stopped, { timeout: 1000 }).toBeGreaterThanOrEqual(1);
      expect(closes).toContain(4403);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(connections).toBe(1);
    } finally {
      socket.stop();
      await close();
    }
  });

  it("shares one connection and one backoff between subscribers", async () => {
    const { wss, port, close } = await server();
    let connections = 0;
    wss.on("connection", (ws: WebSocket) => {
      connections += 1;
      if (connections === 1) setTimeout(() => ws.terminate(), 20);
    });
    const a: boolean[] = [];
    const b: boolean[] = [];
    const socket = startDeviceSocket({
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      onText: () => undefined,
      log: () => undefined,
      retryMs: 20,
    });
    socket.onOpen((reconnected) => a.push(reconnected));
    socket.onOpen((reconnected) => b.push(reconnected));
    try {
      await expect.poll(() => connections, { timeout: 2000 }).toBeGreaterThanOrEqual(2);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(connections).toBe(2); // one socket, one reconnect, not one per subscriber
      expect(a).toEqual(b);
      expect(a).toEqual([false, true]);
    } finally {
      socket.stop();
      await close();
    }
  });

  it("stops on a 403 not_allowlisted refusal", async () => {
    const wss = new WebSocketServer({ port: 0, verifyClient: (_info, done) => done(false, 403, "no") });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const port = (wss.address() as { port: number }).port;
    const errors: string[] = [];
    let stopped = 0;
    const socket = startDeviceSocket({
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      onAuthError: (error) => errors.push(error),
      onText: () => undefined,
      log: () => undefined,
      retryMs: 10,
    });
    socket.onStop(() => { stopped += 1; });
    try {
      await expect.poll(() => stopped, { timeout: 1000 }).toBeGreaterThanOrEqual(1);
      expect(errors).toContain("not_allowlisted");
    } finally {
      socket.stop();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});
