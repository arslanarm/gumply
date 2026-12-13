import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { initSync, layoutCos, layoutSin } from "../src/wasm/generated/gumply_graph_layout_wasm.js";
// @ts-expect-error -- plain .mjs helper without types
import { EDGE_CASES, SEEDED_COUNT, seededInputs } from "../../../scripts/fdlibm-inputs.mjs";

/**
 * #tjyfch6t: the layout crate's sin and cos (a port of fdlibm, crates/gumply-graph-layout/src/math.rs)
 * are JavaScript's Math.sin and Math.cos bit for bit, as WASM. That is what keeps the Rust layout
 * on d3's positions (one ulp in the starting spiral moved a 5,200-page graph by 127 px). The same
 * inputs are checked natively by the crate's own test, against V8's values.
 */
initSync({ module: readFileSync(new URL("../src/wasm/generated/gumply_graph_layout_wasm_bg.wasm", import.meta.url)) });

const view = new DataView(new ArrayBuffer(8));
const bits = (value: number): string => {
  if (Number.isNaN(value)) return "NaN"; // engines may give any NaN's bits
  view.setFloat64(0, value);
  return view.getBigUint64(0).toString(16).padStart(16, "0");
};
const fromBits = (pattern: bigint): number => {
  view.setBigUint64(0, pattern);
  return view.getFloat64(0);
};

/** Every input where the module differs from Math (none, or the test fails naming them). */
function differences(inputs: number[]): string[] {
  const out: string[] = [];
  for (const x of inputs) {
    if (bits(layoutSin(x)) !== bits(Math.sin(x))) out.push(`sin(${bits(x)}): ${bits(layoutSin(x))} vs Math ${bits(Math.sin(x))}`);
    if (bits(layoutCos(x)) !== bits(Math.cos(x))) out.push(`cos(${bits(x)}): ${bits(layoutCos(x))} vs Math ${bits(Math.cos(x))}`);
  }
  return out;
}

describe("the layout's sin and cos are Math.sin and Math.cos, bit for bit, in WASM (#tjyfch6t)", () => {
  it("edge cases: zeros, subnormals, the kernels' and the reduction's boundaries, huge, non-finite", () => {
    expect(differences((EDGE_CASES as bigint[]).map(fromBits))).toEqual([]);
  });

  it(`${SEEDED_COUNT} seeded inputs: any bit pattern, ±2**20, ±8, near multiples of pi/2, huge`, () => {
    expect(differences(seededInputs(SEEDED_COUNT))).toEqual([]);
  });
});
