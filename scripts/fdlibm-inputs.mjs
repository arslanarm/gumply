// #tjyfch6t: the inputs the fdlibm port is checked on, in JS. math.rs's test builds
// the same list in Rust (same generator, same order); keep the two in step.

/** How many seeded inputs. */
export const SEEDED_COUNT = 200_000;

const MASK = (1n << 64n) - 1n;
const view = new DataView(new ArrayBuffer(8));
const fromBits = (bits) => {
  view.setBigUint64(0, bits & MASK);
  return view.getFloat64(0);
};
const toBits = (value) => {
  view.setFloat64(0, value);
  return view.getBigUint64(0);
};

/**
 * `count` doubles from a xorshift64 stream, in five kinds (by the draw mod 5): any bit
 * pattern (subnormals, NaN and infinities included); uniform in ±2**20; uniform in ±8;
 * k * pi/2 nudged by up to 4 ulps (the reduction's hard cases); and huge (2**20 up to the
 * largest double), where the multi-precision reduction runs.
 */
export function seededInputs(count) {
  let state = 0x9e3779b97f4a7c15n;
  const next = () => {
    state ^= (state << 13n) & MASK;
    state ^= state >> 7n;
    state ^= (state << 17n) & MASK;
    return state;
  };
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const kind = next() % 5n;
    const r = next();
    let x;
    if (kind === 0n) x = fromBits(r);
    else if (kind === 1n) x = (Number(r >> 11n) / 2 ** 53) * 2 ** 21 - 2 ** 20;
    else if (kind === 2n) x = (Number(r >> 11n) / 2 ** 53) * 16 - 8;
    else if (kind === 3n) {
      const k = Number(r % (1n << 20n));
      const nudge = BigInt(Number((r >> 20n) % 9n) - 4);
      const base = k * (Math.PI / 2);
      x = base === 0 ? 0 : fromBits(toBits(base) + nudge);
    } else {
      const exponent = 1043n + ((r >> 52n) % 1004n); // 2**20 .. 2**1023
      x = fromBits(((r >> 63n) << 63n) | (exponent << 52n) | (r & ((1n << 52n) - 1n)));
    }
    out.push(x);
  }
  return out;
}

/** FNV-1a (64-bit) over each value's 8 bytes, little-endian. */
export function fnv1a64(values) {
  let hash = 0xcbf29ce484222325n;
  for (const value of values) {
    for (let byte = 0n; byte < 8n; byte += 1n) {
      hash ^= (value >> (8n * byte)) & 0xffn;
      hash = (hash * 0x100000001b3n) & MASK;
    }
  }
  return hash;
}

const pio2 = (k) => toBits(k * (Math.PI / 2));

/** Edge cases, as bit patterns: zeros, subnormals, the kernels' and the reduction's boundaries, huge, non-finite. */
export const EDGE_CASES = [
  0x0000000000000000n, 0x8000000000000000n, // ±0
  0x0000000000000001n, 0x8000000000000001n, // ±smallest subnormal
  0x000fffffffffffffn, 0x0010000000000000n, // largest subnormal, smallest normal
  0x3e3fffffffffffffn, 0x3e40000000000000n, 0xbe40000000000000n, // around 2**-27 (the kernels' shortcut)
  0x3fd3333333333332n, 0x3fd3333333333334n, // around 0.3 (__kernel_cos's split)
  0x3fe8ffffffffffffn, 0x3fe9000000000001n, // around 0.78125
  0x3fe921fb54442d18n, 0x3fe921fb54442d19n, 0xbfe921fb54442d18n, // pi/4
  0x4002d97c7f3321d2n, 0x4002d97c7f3321d3n, // 3pi/4
  pio2(1), pio2(1) + 1n, pio2(1) - 1n, pio2(2), pio2(3), pio2(4), pio2(31), pio2(32), pio2(33), pio2(1000), pio2(524288),
  0x413921fb54442d18n, 0x413921fc00000000n, // around 2**19 * pi/2 (medium → large)
  0x4415af1d78b58c40n, 0xc415af1d78b58c40n, // ±1e22
  0x7fefffffffffffffn, 0xffefffffffffffffn, // ±largest double
  0x7ff0000000000000n, 0xfff0000000000000n, 0x7ff8000000000000n, // ±infinity, NaN
];
