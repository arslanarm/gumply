import { readFileSync } from "node:fs";
import type { Layout, LayoutInput } from "../src/graph/layout-forces";
import { createLayout as createTsLayout } from "../src/graph/layout-sim";
import { createLayout as createWasmLayout, loadLayoutSync } from "../src/graph/layout-wasm";

/**
 * #tjyfch6t: every layout test runs against each implementation of the worker's
 * createLayout: the typed-array TypeScript one (#fmfqarnm) and the Rust crate as WASM.
 */
loadLayoutSync(readFileSync(new URL("../src/wasm/generated/gumply_graph_layout_wasm_bg.wasm", import.meta.url)));

export type CreateLayout = (input: LayoutInput, random?: () => number) => Layout;

export const LAYOUTS: Array<[string, CreateLayout]> = [
  ["TypeScript", createTsLayout],
  ["Rust/WASM", createWasmLayout],
];
