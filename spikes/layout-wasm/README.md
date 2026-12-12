# layout-wasm: the graph's force layout in Rust (spike, #kfi4da3e)

Throwaway. Not built or shipped by the app, and nothing here goes to main.

`src/lib.rs` is a port of `createLayout` (apps/web/src/graph/layout-forces.ts) for the global graph:
the same forces in the same order, with d3-force-3d's semantics. It covers:
- link: d3's degree bias, read at the predicted position;
- many-body: Barnes–Hut with theta, distanceMin 1 and distanceMax;
- x/y centring, velocity decay, alpha decay, and the stop at 180 ticks or `alphaMin`.

It has no dependencies, so it builds for `wasm32-unknown-unknown` with the toolchain's own linker.
Weightless (boundary, drift) and pinned nodes aren't ported.

`bench/bench.mjs` lays out the same graph four ways, with the same settings and the same start:
1. d3-force-3d, as the layout worker runs it today;
2. the same algorithm in plain JS over typed arrays, as a control: is the gain Rust or the data layout?
3. the Rust port as WASM, in the same V8;
4. the Rust port native.

For each, it reports the time and layout-quality numbers: link lengths, spread, and nodes with a neighbour closer than 5 units.

```sh
export CARGO_TARGET_DIR=<scratch>/target
cargo build --release --lib --target wasm32-unknown-unknown
# native without a C toolchain: musl, linked by the bundled rust-lld
RUSTFLAGS="-C linker=rust-lld -C linker-flavor=ld.lld" cargo build --release --bin layout-native --target x86_64-unknown-linux-musl
node scripts/perf/make-vault.mjs <scratch>/vault --seed 1
node spikes/layout-wasm/bench/bench.mjs . <scratch>/vault \
  $CARGO_TARGET_DIR/wasm32-unknown-unknown/release/gumply_layout_spike.wasm \
  $CARGO_TARGET_DIR/x86_64-unknown-linux-musl/release/layout-native <scratch> 3
```

On the generated 10k vault (15,343 nodes with ghosts, 129,716 links, 180 ticks; median of 3 runs):

| | time | median link | p95 radius | crowded nodes |
|---|---|---|---|---|
| d3-force-3d | 24.1 s | 533 | 1797 | 2384 |
| typed-array JS | 7.6 s | 535 | 1798 | 2434 |
| Rust → WASM (32 KB) | 4.7 s | 535 | 1798 | 2434 |
| Rust native | 3.7 s | 535 | 1798 | 2434 |
