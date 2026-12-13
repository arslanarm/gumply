import { afterEach, describe, expect, it, vi } from "vitest";
import { layoutInputFor } from "../src/graph/layout-forces";
import type { LayoutUpdate } from "../src/graph/layout-worker";

/**
 * #tjyfch6t: a layout worker that fails (its script or its module doesn't load, or it
 * throws) used to leave the graph arranging forever, with only a console line. Every
 * run waiting on it is now told `failed`, with a log code, and the next run gets a new worker.
 */
class FakeWorker {
  static made: FakeWorker[] = [];
  posted: unknown[] = [];
  terminated = false;
  onerror: ((event: { message: string; preventDefault(): void }) => void) | null = null;
  onmessage: ((event: { data: LayoutUpdate }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  constructor() {
    FakeWorker.made.push(this);
  }
  postMessage(message: unknown) {
    this.posted.push(message);
  }
  terminate() {
    this.terminated = true;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.restoreAllMocks();
  FakeWorker.made = [];
});

const input = () => layoutInputFor([{ id: "a" }, { id: "b" }], [{ source: "a", target: "b" }], { centerId: null, width: 800, height: 600, reducedMotion: false });

describe("the layout client when its worker fails (#tjyfch6t)", () => {
  it("every waiting run gets `failed` with the code, the error is logged by code, and the next run starts a new worker", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { startLayout } = await import("../src/graph/layout-client");
    const first: LayoutUpdate[] = [];
    const second: LayoutUpdate[] = [];
    startLayout(input(), (update) => first.push(update));
    startLayout(input(), (update) => second.push(update));
    const broken = FakeWorker.made[0]!;
    broken.onerror!({ message: "https://example.test/assets/layout-worker.js: 404", preventDefault: () => {} });
    expect(first).toEqual([{ type: "failed", id: 1, code: "graph_layout_worker_failed", done: true }]);
    expect(second).toEqual([{ type: "failed", id: 2, code: "graph_layout_worker_failed", done: true }]);
    expect(broken.terminated).toBe(true);
    expect(logged.mock.calls.map((call) => String(call[0]))).toEqual(["[gumply] graph_layout_worker_failed"]);
    startLayout(input(), () => {});
    expect(FakeWorker.made).toHaveLength(2);
  });
});
