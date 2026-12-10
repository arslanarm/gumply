import { afterEach, describe, expect, it, vi } from "vitest";
import {
  answerFileRequest,
  ensureFileServiceWorker,
  refuseFileServiceWorkerRequests,
  unregisterFileServiceWorker,
} from "../src/api/file-service-worker.js";

/** B3: the page side of the file Service Worker hop (SW → page → Worker). */

function replyFor(data: unknown, fetchImpl: (url: string, init?: RequestInit) => Promise<Response>): Promise<Record<string, unknown>> {
  const channel = new MessageChannel();
  const received = new Promise<Record<string, unknown>>((resolve) => {
    channel.port1.onmessage = (event) => {
      resolve(event.data as Record<string, unknown>);
      channel.port1.close();
    };
  });
  void answerFileRequest({ data, ports: [channel.port2] } as unknown as MessageEvent, fetchImpl);
  return received;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("file Service Worker bridge", () => {
  it("settles within the timeout when serviceWorker.ready never resolves", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", {
      serviceWorker: {
        register: async () => ({}),
        ready: new Promise(() => undefined), // install never completes
        controller: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      },
    });
    let settled = false;
    const done = ensureFileServiceWorker(async () => new Response(null)).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(4000);
    await done;
    expect(settled).toBe(true);
  });

  it("answers a leftover SW's file request with ok:false at once (non-worker build)", async () => {
    const listeners: Array<(event: MessageEvent) => void> = [];
    vi.stubGlobal("navigator", {
      serviceWorker: { addEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.push(listener) },
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    refuseFileServiceWorkerRequests();
    const channel = new MessageChannel();
    const reply = new Promise<Record<string, unknown>>((resolve) => {
      channel.port1.onmessage = (event) => {
        resolve(event.data as Record<string, unknown>);
        channel.port1.close();
      };
    });
    listeners[0]!({ data: { type: "gumply-file-request", url: "http://app/api/files/a.svg", method: "GET" }, ports: [channel.port2] } as unknown as MessageEvent);
    expect((await reply).ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("unregisters only a gumply-file-worker registration (non-worker builds)", async () => {
    const ours = { active: { scriptURL: "https://app/gumply-file-worker.js" }, waiting: null, installing: null, unregister: vi.fn(async () => true) };
    const other = { active: { scriptURL: "https://app/other-sw.js" }, waiting: null, installing: null, unregister: vi.fn(async () => true) };
    vi.stubGlobal("navigator", { serviceWorker: { getRegistrations: async () => [ours, other] } });
    unregisterFileServiceWorker();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ours.unregister).toHaveBeenCalledTimes(1);
    expect(other.unregister).not.toHaveBeenCalled();
  });

  it("runs /api/files/* in the engine and replies with status, headers and bytes", async () => {
    const seen: string[] = [];
    const reply = await replyFor({ type: "gumply-file-request", url: "http://app/api/files/a.svg", method: "GET" }, async (url) => {
      seen.push(url);
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/svg+xml" } });
    });
    expect(seen).toEqual(["http://app/api/files/a.svg"]);
    expect(reply).toMatchObject({ ok: true, status: 200 });
    expect((reply.headers as Array<[string, string]>).find(([key]) => key === "content-type")).toEqual(["content-type", "image/svg+xml"]);
    expect(new Uint8Array(reply.body as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("asks the engine with GET for a HEAD request (metadata only)", async () => {
    const methods: string[] = [];
    const reply = await replyFor({ type: "gumply-file-request", url: "http://app/api/files/a.svg", method: "HEAD" }, async (_url, init) => {
      methods.push(init?.method ?? "");
      return new Response(new Uint8Array([9]), { status: 200 });
    });
    expect(methods).toEqual(["GET"]);
    expect(reply.body).toBeNull();
  });

  it("reports a failure instead of throwing", async () => {
    const reply = await replyFor({ type: "gumply-file-request", url: "http://app/api/files/a.svg", method: "GET" }, async () => {
      throw new Error("engine down");
    });
    expect(reply.ok).toBe(false);
    expect(String(reply.error)).toContain("engine down");
  });

  it("refuses a non-file path or a write method", async () => {
    let called = false;
    const notFile = await replyFor({ type: "gumply-file-request", url: "http://app/api/pages", method: "GET" }, async () => {
      called = true;
      return new Response(null);
    });
    expect(notFile.ok).toBe(false);
    const write = await replyFor({ type: "gumply-file-request", url: "http://app/api/files/a.svg", method: "POST" }, async () => {
      called = true;
      return new Response(null);
    });
    expect(write.ok).toBe(false);
    expect(called).toBe(false);
  });

  it("ignores messages that are not file requests", async () => {
    const channel = new MessageChannel();
    let replied = false;
    channel.port1.onmessage = () => {
      replied = true;
    };
    await answerFileRequest({ data: { type: "something-else" }, ports: [channel.port2] } as unknown as MessageEvent, async () => new Response(null));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(replied).toBe(false);
  });
});
