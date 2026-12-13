#!/usr/bin/env node
// #tjyfch6t: V8's Math.sin/Math.cos, as the reference for the layout crate's fdlibm port
// (crates/gumply-graph-layout/src/math.rs). Prints, for the crate's native test:
// - the edge cases with V8's result bits;
// - a hash over a large seeded set (the same generator as math.rs's test and
//   apps/web/test/graph-layout-math.test.ts), so the native test checks every value
//   without a fixture file.
// The WASM build is checked against Math.sin/Math.cos directly, value by value.
//
// Usage: node scripts/fdlibm-vectors.mjs
import { EDGE_CASES, fnv1a64, seededInputs, SEEDED_COUNT } from "./fdlibm-inputs.mjs";

const bits = (value) => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, Number.isNaN(value) ? Number.NaN : value);
  // One NaN: engines may give any NaN's bits.
  return Number.isNaN(value) ? 0x7ff8000000000000n : view.getBigUint64(0);
};
const hex = (value) => `0x${value.toString(16).padStart(16, "0")}`;

console.log(`// node ${process.version}: V8's Math.sin / Math.cos`);
console.log("const EDGE: [(u64, u64, u64); %d] = [", EDGE_CASES.length);
for (const input of EDGE_CASES) {
  const x = new DataView(new ArrayBuffer(8));
  x.setBigUint64(0, input);
  const value = x.getFloat64(0);
  console.log(`    (${hex(input)}, ${hex(bits(Math.sin(value)))}, ${hex(bits(Math.cos(value)))}),`);
}
console.log("];");
const hash = fnv1a64(seededInputs(SEEDED_COUNT).flatMap((x) => [bits(x), bits(Math.sin(x)), bits(Math.cos(x))]));
console.log(`const SEEDED_COUNT: usize = ${SEEDED_COUNT};`);
console.log(`const SEEDED_HASH: u64 = ${hex(hash)};`);
