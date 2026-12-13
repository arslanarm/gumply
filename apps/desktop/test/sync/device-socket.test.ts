/**
 * L-W1: one device socket (`plan/sync-live` §15.2.1) routes JSON text to the
 * triggers and binary frames to the live relay, and reconnects after a close.
 */
import { createServer, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { startDeviceSocket, WAKE_PROBE_MS, type DeviceSocket } from "../../src/sync/device-socket.js";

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

  /**
   * #pqr5yrq9: after sleep, or on a network that drops packets, the far side is gone but nothing
   * closes the connection here for minutes. A ping that isn't answered drops it, so the page goes
   * offline and the reconnect follows within seconds.
   */
  describe("a silent connection (#pqr5yrq9)", () => {
    /** Server sides made silent; a paused one never reads its EOF, so the test ends them itself. */
    const silenced: WebSocket[] = [];
    /** The server stops reading this connection: no pong, as with a far side that's gone. */
    const silence = (ws: WebSocket) => {
      silenced.push(ws);
      (ws as unknown as { _socket: Socket })._socket.pause();
    };
    afterEach(() => {
      for (const ws of silenced.splice(0)) ws.terminate();
    });
    const start = (port: number, more: Partial<Parameters<typeof startDeviceSocket>[0]> = {}) => {
      const logs: string[] = [];
      const socket = startDeviceSocket({
        baseUrl: () => `http://127.0.0.1:${port}`,
        getAccessToken: async () => "token",
        getDeviceSession: async () => "session",
        onText: () => undefined,
        log: (code) => logs.push(code),
        retryMs: 10,
        heartbeatMs: 100,
        ...more,
      });
      return { socket, logs };
    };
    const next = (socket: DeviceSocket, event: "open" | "down") =>
      new Promise<number>((resolve) => {
        const at = Date.now();
        const off = event === "open" ? socket.onOpen(() => { off(); resolve(Date.now() - at); }) : socket.onDown(() => { off(); resolve(Date.now() - at); });
      });

    it("an unanswered ping drops it within two heartbeats, and it reconnects", async () => {
      const { wss, port, close } = await server();
      let connections = 0;
      wss.on("connection", (ws: WebSocket) => {
        connections += 1;
        if (connections === 1) silence(ws);
      });
      const { socket, logs } = start(port);
      try {
        await next(socket, "open");
        const reopened = new Promise<void>((resolve) => socket.onOpen((reconnected) => { if (reconnected) resolve(); }));
        const tookMs = await next(socket, "down");
        expect(tookMs).toBeLessThan(100 * 2 + 150);
        expect(logs).toContain("sync_triggers_socket_silent");
        await reopened;
        expect(socket.isOpen()).toBe(true);
      } finally {
        socket.stop();
        for (const ws of silenced.splice(0)) ws.terminate();
        await close();
      }
    });

    it("a quiet but live connection is kept: its pongs answer (no traffic for many heartbeats)", async () => {
      const { wss, port, close } = await server();
      let connections = 0;
      wss.on("connection", () => { connections += 1; });
      const { socket, logs } = start(port);
      let downs = 0;
      socket.onDown(() => { downs += 1; });
      try {
        await next(socket, "open");
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect([downs, connections, socket.isOpen()]).toEqual([0, 1, true]);
        expect(logs).not.toContain("sync_triggers_socket_silent");
      } finally {
        socket.stop();
        for (const ws of silenced.splice(0)) ws.terminate();
        await close();
      }
    });

    it("a handshake that is never answered gives up and tries again", async () => {
      // Takes the TCP connection and then says nothing, like a network that drops everything.
      const held: Socket[] = [];
      const mute = createServer((client) => { held.push(client); client.on("error", () => undefined); });
      await new Promise<void>((resolve) => mute.listen(0, "127.0.0.1", resolve));
      const port = (mute.address() as { port: number }).port;
      const { socket } = start(port);
      try {
        await vi.waitFor(() => expect(held.length).toBeGreaterThanOrEqual(2), { timeout: 3_000, interval: 20 });
      } finally {
        socket.stop();
        for (const client of held) client.destroy();
        await new Promise<void>((resolve) => mute.close(() => resolve()));
      }
    });

    it("a socket error is logged as its code or name, never the library's text (#qh4q9byk)", async () => {
      // The handshake times out: ws's error is a plain Error("Opening handshake has timed out").
      const held: Socket[] = [];
      const mute = createServer((client) => { held.push(client); client.on("error", () => undefined); });
      await new Promise<void>((resolve) => mute.listen(0, "127.0.0.1", resolve));
      const port = (mute.address() as { port: number }).port;
      const { socket, logs } = start(port);
      try {
        await vi.waitFor(() => expect(logs.some((line) => line.startsWith("sync_triggers_socket_error:"))).toBe(true), { timeout: 3_000, interval: 20 });
        expect(new Set(logs.filter((line) => line.startsWith("sync_triggers_socket_error:")))).toEqual(new Set(["sync_triggers_socket_error:Error"]));
      } finally {
        socket.stop();
        for (const client of held) client.destroy();
        await new Promise<void>((resolve) => mute.close(() => resolve()));
      }
    });

    it("wake: a silent open socket is dropped within the wake probe, without waiting for the heartbeat", async () => {
      const { wss, port, close } = await server();
      let connections = 0;
      wss.on("connection", (ws: WebSocket) => {
        connections += 1;
        if (connections === 1) silence(ws);
      });
      // A heartbeat far longer than the test: only the wake can find it.
      let lost = 0;
      const { socket } = start(port, { heartbeatMs: 60_000, onNetworkLost: () => { lost += 1; } });
      try {
        await next(socket, "open");
        const reopened = new Promise<void>((resolve) => socket.onOpen((reconnected) => { if (reconnected) resolve(); }));
        const down = next(socket, "down");
        socket.wake();
        // Not yet: the probe is still waiting for its answer.
        expect(lost).toBe(0);
        expect(await down).toBeLessThan(WAKE_PROBE_MS + 300);
        // The unanswered probe gives up what still waits on the network.
        expect(lost).toBe(1);
        await reopened;
      } finally {
        socket.stop();
        for (const ws of silenced.splice(0)) ws.terminate();
        await close();
      }
    });

    it("wake: a live socket is kept; a down one reconnects now, not after its backoff", async () => {
      const { wss, port, close } = await server();
      let connections = 0;
      wss.on("connection", (ws: WebSocket) => {
        connections += 1;
        if (connections === 1) setTimeout(() => ws.close(4401, "revoked"), 20);
      });
      // The first retry would wait 30 s.
      let lost = 0;
      const { socket } = start(port, { heartbeatMs: 60_000, retryMs: 30_000, onNetworkLost: () => { lost += 1; } });
      try {
        await next(socket, "open");
        await next(socket, "down");
        const reopened = next(socket, "open");
        socket.wake();
        // Down on wake: what still waits on the network is given up at once.
        expect(lost).toBe(1);
        expect(await reopened).toBeLessThan(1_000);
        socket.wake();
        await new Promise((resolve) => setTimeout(resolve, WAKE_PROBE_MS + 300));
        expect([connections, socket.isOpen()]).toEqual([2, true]);
      } finally {
        socket.stop();
        for (const ws of silenced.splice(0)) ws.terminate();
        await close();
      }
    });

    it("wake: a handshake begun before the sleep is given up at once and tried again", async () => {
      // Before the sleep: a server that takes the connection and never answers. After: the real one.
      const { wss, port: livePort, close } = await server();
      const held: Socket[] = [];
      const mute = createServer((client) => { held.push(client); client.on("error", () => undefined); });
      await new Promise<void>((resolve) => mute.listen(0, "127.0.0.1", resolve));
      let port = (mute.address() as { port: number }).port;
      // A handshake limit (2 × heartbeat) far longer than the test.
      const { socket } = start(0, { heartbeatMs: 60_000, baseUrl: () => `http://127.0.0.1:${port}` });
      try {
        await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 2_000, interval: 10 });
        port = livePort;
        const opened = next(socket, "open");
        socket.wake();
        expect(await opened).toBeLessThan(2_000);
        expect(wss.clients.size).toBe(1);
      } finally {
        socket.stop();
        for (const client of held) client.destroy();
        await new Promise<void>((resolve) => mute.close(() => resolve()));
        await close();
      }
    });

    it("the network counts as lost on a silent socket and a reconnect, not while it answers, nor on a wake it answers", async () => {
      const { wss, port, close } = await server();
      let connections = 0;
      wss.on("connection", (ws: WebSocket) => {
        connections += 1;
        if (connections === 1) silence(ws);
      });
      const lost: string[] = [];
      const { socket, logs } = start(port, { onNetworkLost: () => lost.push(logs.at(-1) ?? "") });
      try {
        await next(socket, "open");
        expect(lost).toEqual([]);
        const reopened = new Promise<void>((resolve) => socket.onOpen((reconnected) => { if (reconnected) resolve(); }));
        await reopened;
        expect(lost).toEqual(["sync_triggers_socket_silent", "sync_triggers_socket_reopened"]);
        // Live and answering: many heartbeats, nothing more.
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(lost).toHaveLength(2);
        // A wake (a screen unlock) on a network that works: the socket answers its probe, and
        // requests still waiting are kept (review Should, #acbkcdbh).
        socket.wake();
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(lost).toHaveLength(2);
        expect(socket.isOpen()).toBe(true);
      } finally {
        socket.stop();
        for (const ws of silenced.splice(0)) ws.terminate();
        await close();
      }
    });

    it("wake while a connect waits for its token starts no second connection", async () => {
      const { wss, port, close } = await server();
      let connections = 0;
      wss.on("connection", () => { connections += 1; });
      let release!: () => void;
      const token = new Promise<string>((resolve) => { release = () => resolve("token"); });
      const { socket } = start(port, { heartbeatMs: 60_000, getAccessToken: () => token });
      try {
        const opened = next(socket, "open");
        socket.wake();
        socket.wake();
        release();
        await opened;
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(connections).toBe(1);
      } finally {
        socket.stop();
        await close();
      }
    });

    it("a jump of the wall clock (the machine slept) counts as a wake", async () => {
      const { wss, port, close } = await server();
      let connections = 0;
      wss.on("connection", (ws: WebSocket) => {
        connections += 1;
        if (connections === 1) silence(ws);
      });
      // The heartbeat's own probe would take 3 s; the wake probe takes WAKE_PROBE_MS.
      const { socket, logs } = start(port, { heartbeatMs: 3_000 });
      try {
        await next(socket, "open");
        const real = Date.now.bind(Date);
        vi.spyOn(Date, "now").mockImplementation(() => real() + 60 * 60_000);
        const down = next(socket, "down");
        // The first beat (3 s) sees the hour gone and probes as a wake would.
        expect(await down).toBeLessThan(3_000 + WAKE_PROBE_MS + 500);
        expect(logs).toContain("sync_triggers_socket_woke");
      } finally {
        vi.restoreAllMocks();
        socket.stop();
        for (const ws of silenced.splice(0)) ws.terminate();
        await close();
      }
    }, 15_000);
  });
});
