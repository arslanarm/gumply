/**
 * #g95wkd9y: the main thread's side of the layout worker. One worker per
 * page, created on first use; each run has an id, so positions from an older
 * run (the data or a filter changed since) are dropped.
 */
import type { LayoutInput } from "./layout-forces.js";
import type { LayoutRequest, LayoutUpdate } from "./layout-worker.js";

let worker: Worker | null = null;
let nextId = 1;
const listeners = new Map<number, (update: LayoutUpdate) => void>();

function deliver(update: LayoutUpdate): void {
  const listener = listeners.get(update.id);
  if (!listener) return;
  if (update.done) listeners.delete(update.id);
  listener(update);
}

/**
 * Dev/e2e-only seam (#ztkeaden): `window.__gumplyLayoutHold.hold()` keeps each
 * finished run's last ("done") update back until `release()`, so a test can see
 * the state between "the worker has finished" and "the graph knows", however
 * fast the layout is. `held` counts what is waiting. Not in production builds.
 */
interface LayoutHold {
  holding: boolean;
  held: LayoutUpdate[];
  hold(): void;
  release(): void;
}
const layoutHold: LayoutHold | null = import.meta.env.DEV && typeof window !== "undefined"
  ? ((window as unknown as { __gumplyLayoutHold?: LayoutHold }).__gumplyLayoutHold = {
      holding: false,
      held: [],
      hold() {
        this.holding = true;
      },
      release() {
        this.holding = false;
        for (const update of this.held.splice(0)) deliver(update);
      },
    })
  : null;

function layoutWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL("./layout-worker.ts", import.meta.url), { type: "module" });
  // A worker that can't load (a CSP, a missing chunk) or throws is reported,
  // never silent: the graph would otherwise wait for a layout that never comes.
  // #tjyfch6t: and the runs waiting on it are told, so the graph can say so instead of arranging forever.
  worker.onerror = (event) => {
    console.error("[gumply] graph_layout_worker_failed");
    event.preventDefault();
    // A fresh worker for the next run: this one may not have loaded at all.
    worker?.terminate();
    worker = null;
    for (const id of [...listeners.keys()]) deliver({ type: "failed", id, code: "graph_layout_worker_failed", done: true });
  };
  worker.onmessageerror = () => console.error("[gumply] graph layout worker sent a message that couldn't be read");
  worker.onmessage = (event: MessageEvent<LayoutUpdate>) => {
    if (layoutHold?.holding && event.data.done && listeners.has(event.data.id)) {
      layoutHold.held.push(event.data);
      return;
    }
    deliver(event.data);
  };
  return worker;
}

/**
 * Lay out `input` in the worker; `onUpdate` gets positions as they come and
 * once more with `done`. Returns a cancel function (also stops the worker's
 * run, so a superseded layout doesn't keep the CPU busy).
 */
export function startLayout(input: LayoutInput, onUpdate: (update: LayoutUpdate) => void): () => void {
  const target = layoutWorker();
  const id = nextId++;
  listeners.set(id, onUpdate);
  const request: LayoutRequest = { type: "start", id, input };
  target.postMessage(request, [input.x.buffer, input.y.buffer, input.links.buffer]);
  return () => {
    if (!listeners.delete(id)) return;
    const stop: LayoutRequest = { type: "stop", id };
    target.postMessage(stop);
  };
}
