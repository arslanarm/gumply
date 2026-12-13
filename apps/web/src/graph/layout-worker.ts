/// <reference lib="webworker" />
/**
 * #g95wkd9y: the big graph's layout, off the main thread. Runs the layout
 * (#tjyfch6t: the Rust crate as WASM, layout-wasm.ts) in slices and posts
 * positions about every 100 ms (with reduced motion: once, when it has
 * settled). A newer `start` or a `stop` abandons the current run.
 */
import { postInterval, type LayoutInput } from "./layout-forces.js";
import { createLayout, loadLayout } from "./layout-wasm.js";

export type LayoutRequest = { type: "start"; id: number; input: LayoutInput } | { type: "stop"; id: number };
export type LayoutUpdate =
  | { type: "positions"; id: number; x: Float32Array; y: Float32Array; done: boolean; ticks: number }
  /** Not streaming (a big graph, or reduced motion): how far along the layout is, 0–1. */
  | { type: "progress"; id: number; progress: number; done: false }
  /** #tjyfch6t: the run can't happen (the layout module didn't load); `code` is the log code. */
  | { type: "failed"; id: number; code: LayoutFailure; done: true };

/** Log codes for a layout that can't run. */
export type LayoutFailure = "graph_layout_wasm_failed" | "graph_layout_worker_failed";

const PROGRESS_EVERY_MS = 500;

const SLICE_MS = 40;

let current = 0;

// Loaded once, before the first run. A failure is logged here with its code (never the
// module's URL) and every run is answered with it, so the graph can say so.
let loaded: Promise<boolean> | null = null;
const ready = (): Promise<boolean> =>
  (loaded ??= loadLayout().then(
    () => true,
    (error: unknown) => {
      console.error(`[gumply] graph_layout_wasm_failed: ${error instanceof Error ? error.name : "unknown"}`);
      return false;
    },
  ));

function run(id: number, input: LayoutInput): void {
  const layout = createLayout(input);
  const postEvery = postInterval(input.x.length);
  let lastPost = 0;
  const post = (done: boolean) => {
    const { x, y } = layout.positions();
    const update: LayoutUpdate = { type: "positions", id, x, y, done, ticks: layout.ticks };
    (self as unknown as Worker).postMessage(update, [x.buffer, y.buffer]);
  };
  const slice = () => {
    // A newer run (or a stop) took over: the run's memory in the module is freed.
    if (current !== id) return layout.dispose();
    const until = performance.now() + SLICE_MS;
    let done = false;
    while (!done && performance.now() < until) done = layout.tick();
    const now = performance.now();
    if (done) {
      post(true);
      return layout.dispose();
    }
    if (input.stream && now - lastPost >= postEvery) {
      lastPost = now;
      post(false);
    } else if (!input.stream && now - lastPost >= PROGRESS_EVERY_MS) {
      lastPost = now;
      const update: LayoutUpdate = { type: "progress", id, progress: layout.progress(), done: false };
      (self as unknown as Worker).postMessage(update);
    }
    // Yield, so a newer start or a stop is seen between slices.
    setTimeout(slice, 0);
  };
  slice();
}

self.onmessage = (event: MessageEvent<LayoutRequest>) => {
  const message = event.data;
  // #3jep576p: a stop names the run it cancels (layout-client). It used to set
  // `current` to that same id, so the cancelled run went on to its end (CPU busy
  // with a layout nobody wants). Abandon it, unless a newer run already took over.
  if (message.type === "stop") {
    if (current === message.id) current = -1;
    return;
  }
  current = message.id;
  const { id, input } = message;
  void ready().then((ok) => {
    if (current !== id) return; // Superseded or stopped while the module loaded.
    if (ok) return run(id, input);
    const update: LayoutUpdate = { type: "failed", id, code: "graph_layout_wasm_failed", done: true };
    (self as unknown as Worker).postMessage(update);
  });
};
