import { describe, expect, it, vi } from "vitest";
import { SyncSocketTrigger, webSocketTriggerUrl, type SyncSocket } from "../src/engine/sync/trigger.js";

class FakeSocket implements SyncSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  binaryType = "blob";
  closed = false;
  sent: Uint8Array[] = [];
  close(): void {
    this.closed = true;
  }
  send(data: Uint8Array): void {
    this.sent.push(data);
  }
}

const flush = async () => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
};

function setup(options: { ticket?: (count: number) => Promise<string>; onEvent?: (event: unknown) => void; onRemoved?: () => void } = {}) {
  const sockets: FakeSocket[] = [];
  const urls: string[] = [];
  const timers: Array<() => void> = [];
  const delays: number[] = [];
  const history: number[] = [];
  let tickets = 0;
  let reauths = 0;
  let connected = false;
  const trigger = new SyncSocketTrigger({
    apiUrl: "https://sync.test",
    vaultId: "v1",
    getTicket: async () => {
      tickets += 1;
      return options.ticket ? options.ticket(tickets) : `ticket-${tickets}`;
    },
    onReauth: async () => {
      reauths += 1;
    },
    onEvent: options.onEvent ?? (() => undefined),
    onConnection: (value) => {
      connected = value;
    },
    ...(options.onRemoved ? { onRemoved: options.onRemoved } : {}),
    createSocket: (url) => {
      urls.push(url);
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    setTimeout: (callback, ms) => {
      timers.push(callback);
      delays.push(ms);
      history.push(ms);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: () => undefined,
    random: () => 0,
  });
  return {
    trigger,
    sockets,
    urls,
    timers,
    delays,
    history,
    get tickets() {
      return tickets;
    },
    get reauths() {
      return reauths;
    },
    get connected() {
      return connected;
    },
    runTimer: () => {
      const index = delays.findIndex((delay) => delay !== 30_000);
      if (index < 0) return;
      const callback = timers.splice(index, 1)[0];
      delays.splice(index, 1);
      callback?.();
    },
    runTimerAt: (index: number) => {
      const callback = timers.splice(index, 1)[0];
      delays.splice(index, 1);
      callback?.();
    },
  };
}

describe("B10c Worker WebSocket trigger", () => {
  it("builds a same-origin ws URL with the ticket and never a token", () => {
    expect(webSocketTriggerUrl("https://sync.test/", "a b")).toBe("wss://sync.test/api/ws?ticket=a%20b");
    expect(webSocketTriggerUrl("http://127.0.0.1:1/__sync-test", "t")).toBe("ws://127.0.0.1:1/__sync-test/api/ws?ticket=t");
  });

  it("reconnects with a fresh ticket after an unexpected close", async () => {
    const parts = setup();
    parts.trigger.start();
    await flush();
    expect(parts.sockets).toHaveLength(1);
    expect(parts.urls[0]).toContain("ticket-1");
    parts.sockets[0]!.onopen!();
    expect(parts.connected).toBe(true);
    parts.sockets[0]!.onclose!({ code: 1006 });
    expect(parts.connected).toBe(false);
    parts.runTimer();
    await flush();
    expect(parts.sockets).toHaveLength(2);
    expect(parts.urls[1]).toContain("ticket-2");
    parts.trigger.stop();
    expect(parts.sockets[1]!.closed).toBe(true);
  });

  it("refreshes the sign-in on 4401, then connects with a new ticket", async () => {
    const parts = setup();
    parts.trigger.start();
    await flush();
    parts.sockets[0]!.onclose!({ code: 4401 });
    await flush();
    expect(parts.reauths).toBe(1);
    parts.runTimer();
    await flush();
    expect(parts.sockets).toHaveLength(2);
    expect(parts.urls[1]).toContain("ticket-2");
    parts.trigger.stop();
  });

  it("backs off across consecutive 4401s instead of looping fast", async () => {
    const parts = setup();
    parts.trigger.start();
    await flush();
    parts.sockets[0]!.onopen!();
    parts.sockets[0]!.onclose!({ code: 4401 });
    await flush();
    parts.runTimer();
    await flush();
    parts.sockets[1]!.onopen!();
    parts.sockets[1]!.onclose!({ code: 4401 });
    await flush();
    const reconnect = parts.history.filter((delay) => delay !== 30_000);
    expect(reconnect[0]).toBe(1000);
    expect(reconnect[1]).toBeGreaterThanOrEqual(2000);
    parts.trigger.stop();
  });

  it("resets the backoff after the socket stayed open", async () => {
    const parts = setup();
    parts.trigger.start();
    await flush();
    // Grow the backoff with two immediate closes.
    parts.sockets[0]!.onopen!();
    parts.sockets[0]!.onclose!({ code: 1006 });
    parts.runTimer();
    await flush();
    parts.sockets[1]!.onopen!();
    parts.sockets[1]!.onclose!({ code: 1006 });
    parts.runTimer();
    await flush();
    // A stable connection resets it.
    parts.sockets[2]!.onopen!();
    const stable = parts.delays.findIndex((delay) => delay === 30_000);
    expect(stable).toBeGreaterThanOrEqual(0);
    parts.runTimerAt(stable);
    parts.sockets[2]!.onclose!({ code: 1006 });
    parts.runTimer();
    await flush();
    const reconnect = parts.history.filter((delay) => delay !== 30_000);
    expect(reconnect.at(-1)).toBe(1000);
    parts.trigger.stop();
  });

  it("uses the global clearTimeout when no hook is supplied", async () => {
    const clear = vi.spyOn(globalThis, "clearTimeout");
    let socket: FakeSocket | null = null;
    const trigger = new SyncSocketTrigger({
      apiUrl: "https://sync.test",
      vaultId: "v1",
      getTicket: async () => "ticket",
      onReauth: async () => undefined,
      onEvent: () => undefined,
      onConnection: () => undefined,
      createSocket: () => (socket = new FakeSocket()),
      setTimeout: () => 1 as unknown as ReturnType<typeof setTimeout>,
      random: () => 0,
    });
    trigger.start();
    await flush();
    socket!.onclose!({ code: 1006 });
    trigger.stop();
    expect(clear).toHaveBeenCalled();
    clear.mockRestore();
  });

  it("does not reconnect after stop", async () => {
    const parts = setup();
    parts.trigger.start();
    await flush();
    parts.trigger.stop();
    parts.sockets[0]!.onclose!({ code: 1006 });
    parts.runTimer();
    await flush();
    expect(parts.sockets).toHaveLength(1);
  });
});

describe("the Worker's device socket for live editing (#rhvuk939)", () => {
  it("routes binary frames to live sessions and JSON text to the round trigger", async () => {
    const events: unknown[] = [];
    const parts = setup({ onEvent: (event) => events.push(event) });
    const frames: number[][] = [];
    parts.trigger.onBinary((data) => frames.push([...data]));
    parts.trigger.start();
    await flush();
    const socket = parts.sockets[0]!;
    // Frames come as ArrayBuffers, never Blobs.
    expect(socket.binaryType).toBe("arraybuffer");
    socket.onopen!();
    socket.onmessage!({ data: new Uint8Array([1, 2, 3]).buffer });
    socket.onmessage!({ data: new Uint8Array([9, 4, 5, 6]).subarray(1) });
    socket.onmessage!({ data: JSON.stringify({ type: "vault.updated" }) });
    expect(frames).toEqual([[1, 2, 3], [4, 5, 6]]);
    expect(events).toEqual([{ type: "vault.updated" }]);
    parts.trigger.stop();
  });

  it("sends a frame only while the socket is open", async () => {
    const parts = setup();
    parts.trigger.start();
    await flush();
    const socket = parts.sockets[0]!;
    expect(parts.trigger.isOpen()).toBe(false);
    expect(parts.trigger.sendBinary(new Uint8Array([1]))).toBe(false);
    socket.onopen!();
    expect(parts.trigger.isOpen()).toBe(true);
    expect(parts.trigger.sendBinary(new Uint8Array([2]))).toBe(true);
    socket.onclose!({ code: 1006 });
    expect(parts.trigger.sendBinary(new Uint8Array([3]))).toBe(false);
    expect(socket.sent.map((frame) => [...frame])).toEqual([[2]]);
    parts.trigger.stop();
  });

  it("says when it is down and when it is back, with `reconnected` after the first open", async () => {
    const parts = setup();
    const seen: string[] = [];
    parts.trigger.onOpen((reconnected) => seen.push(`open:${reconnected}`));
    parts.trigger.onDown(() => seen.push("down"));
    parts.trigger.onClose((code, reason) => seen.push(`close:${code}:${reason}`));
    parts.trigger.start();
    await flush();
    parts.sockets[0]!.onopen!();
    parts.sockets[0]!.onclose!({ code: 1006, reason: "gone" });
    parts.runTimer();
    await flush();
    parts.sockets[1]!.onopen!();
    expect(seen).toEqual(["open:false", "close:1006:gone", "down", "open:true"]);
    parts.trigger.stop();
  });

  it("stays down for good on 4403: no ticket, no reconnect", async () => {
    let removed = 0;
    const parts = setup({ onRemoved: () => { removed += 1; } });
    const seen: string[] = [];
    parts.trigger.onStop(() => seen.push("stop"));
    parts.trigger.onDown(() => seen.push("down"));
    parts.trigger.start();
    await flush();
    parts.sockets[0]!.onopen!();
    parts.sockets[0]!.onclose!({ code: 4403 });
    await flush();
    expect(seen).toEqual(["stop"]);
    expect(removed).toBe(1);
    expect(parts.reauths).toBe(0);
    parts.runTimer();
    await flush();
    expect(parts.sockets).toHaveLength(1);
    expect(parts.tickets).toBe(1);
  });

  it("ignores a replaced socket's late events", async () => {
    const parts = setup();
    const frames: number[][] = [];
    const seen: string[] = [];
    parts.trigger.onBinary((data) => frames.push([...data]));
    parts.trigger.onDown(() => seen.push("down"));
    parts.trigger.start();
    await flush();
    const first = parts.sockets[0]!;
    first.onopen!();
    parts.trigger.drop();
    expect(first.closed).toBe(true);
    expect(seen).toEqual(["down"]);
    // The browser's own close event for the dropped socket comes later: once is enough.
    first.onclose!({ code: 1006 });
    first.onmessage!({ data: new Uint8Array([7]).buffer });
    expect(seen).toEqual(["down"]);
    expect(frames).toEqual([]);
    parts.runTimer();
    await flush();
    expect(parts.sockets).toHaveLength(2);
    parts.trigger.stop();
  });

  it("holds the connection down until let go", async () => {
    const parts = setup();
    parts.trigger.start();
    await flush();
    parts.sockets[0]!.onopen!();
    parts.trigger.holdDown(true);
    expect(parts.trigger.isOpen()).toBe(false);
    parts.runTimer();
    await flush();
    parts.runTimer();
    await flush();
    expect(parts.sockets).toHaveLength(1);
    parts.trigger.holdDown(false);
    await flush();
    expect(parts.sockets).toHaveLength(2);
    parts.trigger.stop();
  });
});
