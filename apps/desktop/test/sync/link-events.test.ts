import { afterEach, describe, expect, it, vi } from "vitest";

const sockets: FakeSocket[] = [];

class FakeSocket {
  handlers = new Map<string, (...args: unknown[]) => void>();
  constructor(public url: string, public options: unknown) {
    sockets.push(this);
  }
  on(event: string, handler: (...args: unknown[]) => void) {
    this.handlers.set(event, handler);
  }
  emit(event: string, ...args: unknown[]) {
    this.handlers.get(event)?.(...args);
  }
  close() {
    this.handlers.get("close")?.();
  }
}

vi.mock("ws", () => ({ default: FakeSocket }));

const { startLinkEvents } = await import("../../src/sync/link-events.js");

const deps = () => ({
  baseUrl: () => "http://sync.test",
  getAccessToken: async () => "token",
  getDeviceSession: async () => "session",
  onEvent: () => undefined,
  log: () => undefined,
  retryMs: 500,
});

describe("relay subscription retry", () => {
  afterEach(() => {
    vi.useRealTimers();
    sockets.length = 0;
  });

  it("resets the backoff to the base delay after a successful open", async () => {
    vi.useFakeTimers();
    const subscription = startLinkEvents(deps());
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);

    sockets[0]!.emit("close");
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);

    sockets[1]!.emit("close");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(3);

    sockets[2]!.emit("open");
    sockets[2]!.emit("close");
    await vi.advanceTimersByTimeAsync(499);
    expect(sockets).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(4);

    subscription.stop();
  });
});
