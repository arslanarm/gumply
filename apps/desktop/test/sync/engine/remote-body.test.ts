import { describe, expect, it } from "vitest";
import { createHttpRemote } from "@gumply/sync-engine/remote";

/** A response whose body counts the chunks anyone pulls from it. */
function counted(status: number, chunks: Uint8Array[], headers: Record<string, string> = {}) {
  let pulled = 0;
  let next = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next === chunks.length) return controller.close();
      pulled += 1;
      controller.enqueue(chunks[next++]!);
    },
  }, { highWaterMark: 0 });
  return { response: new Response(body, { status, headers }), pulled: () => pulled };
}

const remoteWith = (fetch: () => Promise<Response>) =>
  createHttpRemote({ baseUrl: () => "http://sync.test", getAccessToken: async () => "token", getDeviceSession: async () => "session", fetch: fetch as never });

describe("a blob download is streamed, not read ahead (#xid7fkwr)", () => {
  it("getBlobStream reads none of the body before the caller does", async () => {
    const chunks = Array.from({ length: 8 }, (_, index) => new Uint8Array(1024).fill(index));
    const served = counted(200, chunks, { "x-gumply-epoch": "1" });
    const { stream } = await remoteWith(async () => served.response).getBlobStream!("vault", "blob");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(served.pulled()).toBe(0);
    let bytes = 0;
    for await (const chunk of stream) bytes += (chunk as Uint8Array).length;
    expect(bytes).toBe(8 * 1024);
  });

  it("a 403 asking for a new device session is retried once, and the download after it is streamed too", async () => {
    let calls = 0;
    let renewed = false;
    const chunks = Array.from({ length: 64 }, (_, index) => new Uint8Array(1024).fill(index));
    const served = counted(200, chunks, { "x-gumply-epoch": "1" });
    const remote = createHttpRemote({
      baseUrl: () => "http://sync.test",
      getAccessToken: async () => "token",
      getDeviceSession: async (renew: boolean) => { if (renew) renewed = true; return "session"; },
      fetch: (async () => {
        calls += 1;
        return calls === 1
          ? new Response(JSON.stringify({ error: "device_session_required" }), { status: 403 })
          : served.response;
      }) as never,
    });
    const { stream } = await remote.getBlobStream!("vault", "blob");
    expect(calls).toBe(2);
    expect(renewed).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(served.pulled()).toBe(0);
    const received: number[] = [];
    for await (const chunk of stream) received.push(...(chunk as Uint8Array));
    expect(received.length).toBe(64 * 1024);
    expect(received[0]).toBe(0);
    expect(received[64 * 1024 - 1]).toBe(63);
  });
});
