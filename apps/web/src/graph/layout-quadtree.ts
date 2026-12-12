/**
 * #fmfqarnm: the flat-array pieces of the graph layout (layout-sim.ts) that
 * follow d3 exactly: d3-force-3d's random source, and the many-body force's
 * quadtree with d3-quadtree's and d3-force's semantics.
 */

/** d3-force-3d's random source (lcg.js), so coincident points are jiggled exactly as d3 jiggles them. */
export function d3Random(): () => number {
  let s = 1;
  return () => (s = (1664525 * s + 1013904223) % 4294967296) / 4294967296;
}

export const NONE = 0xffffffff;
/** Points this close are kept in one leaf rather than split further (d3 splits until float precision runs out). */
export const MAX_DEPTH = 52;

/**
 * #fmfqarnm: the many-body force's quadtree in flat arrays, rebuilt every tick
 * with d3-quadtree's semantics: the same root square (from the floored minimum,
 * doubled until it holds every point), the same child order, coincident points
 * in one leaf (the newest first), and d3-force's accumulate (a leaf's charge at
 * its point; an internal cell's at the charge-weighted centre of its children).
 */
export class QuadTree {
  count = 0;
  private capacity = 0;
  x0 = new Float64Array(0);
  y0 = new Float64Array(0);
  size = new Float64Array(0);
  children = new Uint32Array(0);
  leaf = new Uint8Array(0);
  head = new Uint32Array(0);
  value = new Float64Array(0);
  cx = new Float64Array(0);
  cy = new Float64Array(0);
  readonly next: Uint32Array;

  constructor(points: number) {
    this.next = new Uint32Array(points);
    this.grow(Math.max(64, points * 2));
  }

  private grow(capacity: number): void {
    const more = <T extends Float64Array | Uint32Array | Uint8Array>(old: T, fresh: T): T => {
      fresh.set(old);
      return fresh;
    };
    this.x0 = more(this.x0, new Float64Array(capacity));
    this.y0 = more(this.y0, new Float64Array(capacity));
    this.size = more(this.size, new Float64Array(capacity));
    this.children = more(this.children, new Uint32Array(capacity * 4));
    this.leaf = more(this.leaf, new Uint8Array(capacity));
    this.head = more(this.head, new Uint32Array(capacity));
    this.value = more(this.value, new Float64Array(capacity));
    this.cx = more(this.cx, new Float64Array(capacity));
    this.cy = more(this.cy, new Float64Array(capacity));
    this.capacity = capacity;
  }

  private cell(x0: number, y0: number, size: number): number {
    if (this.count === this.capacity) this.grow(this.capacity * 2);
    const at = this.count++;
    this.x0[at] = x0;
    this.y0[at] = y0;
    this.size[at] = size;
    this.leaf[at] = 1;
    this.head[at] = NONE;
    this.value[at] = 0;
    this.children.fill(NONE, at * 4, at * 4 + 4);
    return at;
  }

  private slot(at: number, px: number, py: number): number {
    const half = this.size[at]! / 2;
    return (Number(py >= this.y0[at]! + half) << 1) | Number(px >= this.x0[at]! + half);
  }

  private child(at: number, slot: number): number {
    const half = this.size[at]! / 2;
    const made = this.cell(slot & 1 ? this.x0[at]! + half : this.x0[at]!, slot & 2 ? this.y0[at]! + half : this.y0[at]!, half);
    this.children[at * 4 + slot] = made;
    return made;
  }

  build(x: Float64Array, y: Float64Array): void {
    const n = x.length;
    this.count = 0;
    this.next.fill(NONE);
    if (n === 0) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < n; i += 1) {
      const px = x[i]!;
      const py = y[i]!;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const x0 = Math.floor(minX);
    const y0 = Math.floor(minY);
    let size = 1;
    while (x0 + size <= maxX || y0 + size <= maxY) size *= 2;
    this.cell(x0, y0, size);
    for (let point = 0; point < n; point += 1) this.insert(point, x, y);
  }

  private insert(point: number, x: Float64Array, y: Float64Array): void {
    const px = x[point]!;
    const py = y[point]!;
    let at = 0;
    let depth = 0;
    for (;;) {
      if (this.leaf[at]) {
        const other = this.head[at]!;
        if (other === NONE) {
          this.head[at] = point;
          return;
        }
        if ((x[other] === px && y[other] === py) || depth >= MAX_DEPTH) {
          this.next[point] = other;
          this.head[at] = point;
          return;
        }
        // Split: the leaf's points go one level down, then this point carries on from here.
        this.leaf[at] = 0;
        this.head[at] = NONE;
        this.head[this.child(at, this.slot(at, x[other]!, y[other]!))] = other;
        continue;
      }
      const slot = this.slot(at, px, py);
      const below = this.children[at * 4 + slot]!;
      if (below === NONE) {
        this.head[this.child(at, slot)] = point;
        return;
      }
      at = below;
      depth += 1;
    }
  }

  /** d3-force's accumulate; children always come after their parent, so a backwards pass is post-order. */
  accumulate(strength: number, x: Float64Array, y: Float64Array): void {
    for (let at = this.count - 1; at >= 0; at -= 1) {
      if (this.leaf[at]) {
        const first = this.head[at]!;
        let value = 0;
        for (let point = first; point !== NONE; point = this.next[point]!) value += strength;
        this.value[at] = value;
        if (first !== NONE) {
          this.cx[at] = x[first]!;
          this.cy[at] = y[first]!;
        }
        continue;
      }
      let value = 0;
      let weight = 0;
      let sx = 0;
      let sy = 0;
      for (let k = 0; k < 4; k += 1) {
        const below = this.children[at * 4 + k]!;
        if (below === NONE) continue;
        const magnitude = Math.abs(this.value[below]!);
        if (magnitude) {
          value += this.value[below]!;
          weight += magnitude;
          sx += magnitude * this.cx[below]!;
          sy += magnitude * this.cy[below]!;
        }
      }
      this.value[at] = value;
      this.cx[at] = sx / weight;
      this.cy[at] = sy / weight;
    }
  }
}
