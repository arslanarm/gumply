import { describe, expect, it, vi } from "vitest";
import { SyncSocketTrigger, webSocketTriggerUrl, type SyncSocket } from "../src/engine/sync/trigger.js";

class FakeSocket implements SyncSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  close(): void {
    this.closed = true;
  }
}

const flush = async () => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
};

function setup(options: { ticket?: (count: number) => Promise<string> } = {}) {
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
    onEvent: () => undefined,
    onConnection: (value) => {
      connected = value;
    },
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
