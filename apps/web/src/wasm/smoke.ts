/**
 * Phase 0 of the Rust plan (#w7jv4dwx): the smoke crate (`crates/gumply-wasm-smoke`)
 * as WASM. Nothing in the app calls it; tests call `window.__gumplyWasmSmoke()`
 * in the built web app and the desktop app to prove that the WASM ships, passes
 * the CSP and loads. Loaded on demand, so it costs nothing until then.
 *
 * The bindings in ./generated are built by scripts/build-wasm.mjs.
 */
import init, { fnv1a32 } from "./generated/gumply_wasm_smoke.js";
import wasmUrl from "./generated/gumply_wasm_smoke_bg.wasm?url";

export interface WasmSmoke {
  fnv1a32(bytes: Uint8Array): number;
}

let loading: Promise<WasmSmoke> | null = null;

/** Load the module once and return its functions. */
export function loadWasmSmoke(): Promise<WasmSmoke> {
  loading ??= init({ module_or_path: wasmUrl }).then(() => ({ fnv1a32: (bytes: Uint8Array) => fnv1a32(bytes) }));
  return loading;
}
