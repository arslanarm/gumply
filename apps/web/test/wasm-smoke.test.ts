import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fnv1a32, initSync } from "../src/wasm/generated/gumply_wasm_smoke.js";

/**
 * #w7jv4dwx: the Rust smoke crate, built to WASM by scripts/build-wasm.mjs
 * (`npm test` runs it first), called from TypeScript in Node. The vectors are
 * FNV-1a's published ones, the same the crate's own Rust tests use.
 */
const wasm = new URL("../src/wasm/generated/gumply_wasm_smoke_bg.wasm", import.meta.url);

describe("Rust → WASM → TS (smoke crate)", () => {
  it("returns FNV-1a's published answers", () => {
    initSync({ module: readFileSync(wasm) });
    expect(fnv1a32(new Uint8Array())).toBe(0x811c9dc5);
    expect(fnv1a32(new TextEncoder().encode("a"))).toBe(0xe40c292c);
    expect(fnv1a32(new TextEncoder().encode("foobar"))).toBe(0xbf9cf968);
  });

  it("agrees with a TypeScript FNV-1a on 64 KB of bytes", () => {
    initSync({ module: readFileSync(wasm) });
    const bytes = Uint8Array.from({ length: 65_536 }, (_, index) => (index * 31 + 7) & 0xff);
    let hash = 0x811c9dc5;
    for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    expect(fnv1a32(bytes)).toBe(hash);
  });
});
