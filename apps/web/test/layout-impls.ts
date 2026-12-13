import { readFileSync } from "node:fs";
import type { Layout, LayoutInput } from "../src/graph/layout-forces";
import { createLayout as createWasmLayout, loadLayoutSync } from "../src/graph/layout-wasm";

/**
 * #tjyfch6t: the implementations of the worker's createLayout the layout tests run
 * against. The typed-array TypeScript one (#fmfqarnm) ran here next to the Rust crate
 * until the crate replaced it; the tests stay written for a list.
 */
loadLayoutSync(readFileSync(new URL("../src/wasm/generated/gumply_graph_layout_wasm_bg.wasm", import.meta.url)));

export type CreateLayout = (input: LayoutInput, random?: () => number) => Layout;

export const LAYOUTS: Array<[string, CreateLayout]> = [
  ["Rust/WASM", createWasmLayout],
];
