/**
 * #tjyfch6t: the graph layout from Rust (`crates/gumply-graph-layout`), as
 * WASM, behind the same `createLayout` the worker has always called. The
 * module is loaded once per worker (`loadLayout`), before the first run.
 *
 * The bindings in ../wasm/generated are built by scripts/build-wasm.mjs.
 */
import init, { initSync, Layout as WasmLayout } from "../wasm/generated/gumply_graph_layout_wasm.js";
import wasmUrl from "../wasm/generated/gumply_graph_layout_wasm_bg.wasm?url";
import { chargeTheta, LAYOUT_SETTINGS, type Layout, type LayoutInput } from "./layout-forces.js";

let loading: Promise<void> | null = null;
let loaded = false;

/** Load the module (once). Rejects if it can't be fetched or compiled (a CSP, a missing file). */
export function loadLayout(): Promise<void> {
  if (loaded) return Promise.resolve();
  loading ??= init({ module_or_path: wasmUrl }).then(() => {
    loaded = true;
  });
  return loading;
}

/** Tests: load the module from its bytes, synchronously. */
export function loadLayoutSync(bytes: BufferSource): void {
  initSync({ module: bytes });
  loaded = true;
}

/**
 * A layout run. `random` drives Weightless's drift only (a port, §2 of
 * docs/engineering.md; the worker passes none). Call `dispose()` when done:
 * the run's memory lives in the module, not in JS.
 */
export function createLayout(input: LayoutInput, random: () => number = Math.random): Layout & { dispose(): void } {
  if (!loaded) throw new Error("graph_layout_not_loaded");
  const s = LAYOUT_SETTINGS;
  const count = input.x.length;
  const fixed = input.fixed && input.fixed.length === count ? input.fixed : new Uint8Array(0);
  const forces = Float64Array.of(
    input.chargeStrength,
    input.chargeDistanceMax,
    input.centerStrengthX,
    input.centerStrengthY,
    input.linkStrength,
    input.linkDistance,
    input.boundaryRadius,
    input.boundaryStrength,
    input.driftStrength,
  );
  const schedule = Float64Array.of(
    input.reducedMotion ? s.alphaDecayReduced : s.alphaDecay,
    s.alphaMin,
    s.velocityDecay,
    input.reducedMotion ? s.maxTicksReduced : s.maxTicks,
    chargeTheta(count),
  );
  const run = new WasmLayout(input.x, input.y, input.links, input.pinned, fixed, forces, schedule, { next: random });
  return {
    tick: () => run.tick(),
    get ticks() {
      return run.ticks;
    },
    progress: () => run.progress(),
    positions(outX = new Float32Array(count), outY = new Float32Array(count)) {
      run.positions(outX, outY);
      return { x: outX, y: outY };
    },
    dispose: () => run.free(),
  };
}
