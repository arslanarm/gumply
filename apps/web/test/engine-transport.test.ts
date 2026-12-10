import { beforeEach, describe, expect, it } from "vitest";
import { WorkerTransport, type WorkerLike } from "../src/api/worker-transport.js";

/** A fake Worker: records messages and lets a test answer them. */
class FakeWorker implements WorkerLike {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: Array<Record<string, unknown>> = [];

  postMessage(message: unknown): void {
    this.sent.push(message as Record<string, unknown>);
  }

  reply(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

beforeEach(() => {
  (globalThis as { location?: unknown }).location = { origin: "http://app.test", search: "" };
});

describe("WorkerTransport (B1 transport)", () => {
  it("posts the configured init message once, on first use", async () => {
    const worker = new FakeWorker();
    const transport = new WorkerTransport({
      enabled: true,
      createWorker: () => worker,
      init: { type: "init", vaultId: "v1", seedNotes: 200 },
    });

    const first = transport.fetch("/api/pages");
    const second = transport.fetch("/api/pages");
    expect(worker.sent[0]).toEqual({ type: "init", vaultId: "v1", seedNotes: 200 });

    worker.reply({ type: "response", id: worker.sent[1]!.id, status: 200, body: new TextEncoder().encode("[]").buffer });
    worker.reply({ type: "response", id: worker.sent[2]!.id, status: 200, body: new TextEncoder().encode("[]").buffer });
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(worker.sent.filter((message) => message.type === "init")).toHaveLength(1);
  });

  it("sends method, headers, absolute URL and a string body; rebuilds the Response", async () => {
    const worker = new FakeWorker();
    const transport = new WorkerTransport({ enabled: true, createWorker: () => worker });

    const pending = transport.fetch("/api/pages/Note%201", {
      method: "put",
      headers: { "content-type": "application/json", origin: "http://app.test" },
      body: JSON.stringify({ content: "x" }),
    });
    const request = worker.sent[1]!;
    expect(request).toMatchObject({
      type: "request",
      url: "http://app.test/api/pages/Note%201",
      method: "PUT",
    });
    const headers = request.headers as Array<[string, string]>;
    expect(headers).toContainEqual(["content-type", "application/json"]);
    expect(headers.some(([key]) => key === "origin")).toBe(false);
    expect(request.body).toBe(JSON.stringify({ content: "x" }));

    worker.reply({
      type: "response",
      id: request.id,
      status: 201,
      statusText: "Created",
      headers: [["content-type", "application/json"]],
      body: new TextEncoder().encode('{"ok":true}').buffer,
    });
    const response = await pending;
    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ ok: true });
  });

  it("rejects when the Worker reports an error", async () => {
    const worker = new FakeWorker();
    const transport = new WorkerTransport({ enabled: true, createWorker: () => worker });
    const pending = transport.fetch("/api/pages");
    worker.reply({ type: "response", id: worker.sent[1]!.id, error: "boom" });
    await expect(pending).rejects.toThrow("boom");
  });

  it("routes only /api when enabled", () => {
    expect(new WorkerTransport({ enabled: true }).handles("/api/pages")).toBe(true);
    expect(new WorkerTransport({ enabled: true }).handles("/assets/a.js")).toBe(false);
    expect(new WorkerTransport({ enabled: false }).handles("/api/pages")).toBe(false);
  });
});
