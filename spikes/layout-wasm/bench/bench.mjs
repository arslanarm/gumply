// #kfi4da3e: the force layout of the same graph, three ways: d3-force-3d (what the app runs in its
// layout worker today), the Rust port compiled to WASM (in the same V8), and the Rust port native.
//
//   node bench.mjs <repo with node_modules> <vault> <layout.wasm> <layout-native | -> <scratch dir> [runs]
//
// The graph is built from the vault as the app's graph model does: a node per page, a link per
// resolved source→target pair, plus a ghost node per unresolved title with one link per source→ghost.
// The settings are the ones layout-forces.ts uses for a graph this size (forceStrengths, chargeTheta,
// LAYOUT_SETTINGS), and all three start from d3's own phyllotaxis placement.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

const [repo, vault, wasmPath, nativePath, scratch, runsArg] = process.argv.slice(2);
const runs = Number(runsArg ?? 3);
const require = createRequire(join(repo, "package.json"));
const d3 = await import(pathToFileURL(require.resolve("d3-force-3d")).href);

// --- the graph ---------------------------------------------------------------------------
const files = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith(".md")) files.push(path);
  }
};
walk(vault);
const index = new Map();
files.forEach((file, i) => index.set(basename(file, ".md").toLowerCase(), i));
let count = files.length;
const ghosts = new Map();
const pairs = new Set();
const links = [];
for (let source = 0; source < files.length; source += 1) {
  const text = readFileSync(files[source], "utf8");
  for (const match of text.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)) {
    const title = match[1].trim().split("/").pop().toLowerCase();
    let target = index.get(title);
    if (target === undefined) {
      target = ghosts.get(title);
      if (target === undefined) ghosts.set(title, (target = count++));
    }
    const key = `${source}>${target}`;
    if (target === source || pairs.has(key)) continue;
    pairs.add(key);
    links.push(source, target);
  }
}
const linkArray = Uint32Array.from(links);

// --- the settings, as layout-forces.ts computes them for `count` nodes (global graph, defaults) -----
const params = {
  linkDistance: 52,
  linkStrength: 0.45,
  charge: -60 - Math.min(180, count * 0.6),
  chargeDistanceMax: 1400,
  theta: count > 5000 ? 1.2 : 0.9,
  centerX: count <= 12 ? 0.22 : count <= 60 ? 0.16 : 0.12,
  centerY: count <= 12 ? 0.22 : count <= 60 ? 0.16 : 0.12,
  alphaDecay: 0.03,
  alphaMin: 0.001,
  velocityDecay: 0.38,
  maxTicks: 180,
};
const paramArray = Float64Array.from(Object.values(params));

// d3's phyllotaxis start (what forceSimulation gives nodes without a position).
const x0 = new Float64Array(count);
const y0 = new Float64Array(count);
for (let i = 0; i < count; i += 1) {
  const radius = 10 * Math.sqrt(0.5 + i);
  const angle = i * Math.PI * (3 - Math.sqrt(5));
  x0[i] = radius * Math.cos(angle);
  y0[i] = radius * Math.sin(angle);
}

// --- how good a layout is: the same numbers for all three ------------------------------------
function quality(x, y) {
  const lengths = [];
  for (let i = 0; i < linkArray.length; i += 2) lengths.push(Math.hypot(x[linkArray[i]] - x[linkArray[i + 1]], y[linkArray[i]] - y[linkArray[i + 1]]));
  lengths.sort((a, b) => a - b);
  let mx = 0, my = 0;
  for (let i = 0; i < count; i += 1) (mx += x[i]), (my += y[i]);
  mx /= count;
  my /= count;
  const radii = Array.from(x, (_, i) => Math.hypot(x[i] - mx, y[i] - my)).sort((a, b) => a - b);
  // Nodes with another node closer than 5 units (overlapping dots), via a grid.
  const cell = 5;
  const grid = new Map();
  for (let i = 0; i < count; i += 1) {
    const key = `${Math.floor(x[i] / cell)},${Math.floor(y[i] / cell)}`;
    (grid.get(key) ?? grid.set(key, []).get(key)).push(i);
  }
  let crowded = 0;
  for (let i = 0; i < count; i += 1) {
    const cx = Math.floor(x[i] / cell), cy = Math.floor(y[i] / cell);
    let near = false;
    for (let dx = -1; dx <= 1 && !near; dx += 1)
      for (let dy = -1; dy <= 1 && !near; dy += 1)
        for (const j of grid.get(`${cx + dx},${cy + dy}`) ?? []) if (j !== i && Math.hypot(x[i] - x[j], y[i] - y[j]) < cell) near = true;
    if (near) crowded += 1;
  }
  const at = (list, p) => Math.round(list[Math.floor(list.length * p)] * 10) / 10;
  return { medianLink: at(lengths, 0.5), p90Link: at(lengths, 0.9), medianRadius: at(radii, 0.5), p95Radius: at(radii, 0.95), crowded };
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const result = { nodes: count, pages: files.length, ghosts: ghosts.size, links: linkArray.length / 2, params, runs };

// --- d3-force-3d, as createLayout ---------------------------------------------------------------
{
  const times = [];
  let last;
  for (let run = 0; run < runs; run += 1) {
    const nodes = Array.from(x0, (_, i) => ({ index: i, x: x0[i], y: y0[i] }));
    const simLinks = [];
    for (let i = 0; i < linkArray.length; i += 2) simLinks.push({ source: linkArray[i], target: linkArray[i + 1] });
    const started = performance.now();
    const simulation = d3
      .forceSimulation(nodes, 2)
      .stop()
      .alphaMin(params.alphaMin)
      .alphaDecay(params.alphaDecay)
      .velocityDecay(params.velocityDecay)
      .force("link", d3.forceLink(simLinks).id((node) => node.index).distance(params.linkDistance).strength(params.linkStrength))
      .force("charge", d3.forceManyBody().strength(params.charge).distanceMax(params.chargeDistanceMax).theta(params.theta))
      .force("x", d3.forceX(0).strength(params.centerX))
      .force("y", d3.forceY(0).strength(params.centerY));
    let ticks = 0;
    while (ticks < params.maxTicks && simulation.alpha() >= params.alphaMin) {
      simulation.tick();
      ticks += 1;
    }
    times.push(performance.now() - started);
    last = { ticks, x: Float64Array.from(nodes, (n) => n.x), y: Float64Array.from(nodes, (n) => n.y) };
  }
  result.d3 = { ms: times.map(Math.round), medianMs: Math.round(median(times)), ticks: last.ticks, quality: quality(last.x, last.y) };
}

// --- the Rust port as WASM, in this V8 ----------------------------------------------------------
{
  const bytes = readFileSync(wasmPath);
  const times = [];
  let last;
  for (let run = 0; run < runs; run += 1) {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const api = instance.exports;
    const px = api.alloc_f64(count), py = api.alloc_f64(count);
    const pl = api.alloc_u32(linkArray.length), pp = api.alloc_f64(paramArray.length);
    const memory = () => api.memory.buffer;
    new Float64Array(memory(), px, count).set(x0);
    new Float64Array(memory(), py, count).set(y0);
    new Uint32Array(memory(), pl, linkArray.length).set(linkArray);
    new Float64Array(memory(), pp, paramArray.length).set(paramArray);
    const started = performance.now();
    const ticks = api.layout_run(count, px, py, linkArray.length, pl, pp);
    times.push(performance.now() - started);
    last = { ticks, x: new Float64Array(memory(), px, count).slice(), y: new Float64Array(memory(), py, count).slice() };
  }
  result.wasm = { bytes: bytes.length, ms: times.map(Math.round), medianMs: Math.round(median(times)), ticks: last.ticks, quality: quality(last.x, last.y) };
}

// --- the control: the Rust port's algorithm line for line in plain JS over typed arrays ------------
// (is the gain Rust, or the flat data layout instead of d3's node objects and linked quadtree?)
function typedLayout(xs, ys) {
  const n = count, p = params, NONE = 0xffffffff;
  const x = Float64Array.from(xs), y = Float64Array.from(ys), vx = new Float64Array(n), vy = new Float64Array(n);
  const m = linkArray.length / 2, degree = new Uint32Array(n), bias = new Float64Array(m);
  for (let i = 0; i < m; i += 1) (degree[linkArray[2 * i]] += 1), (degree[linkArray[2 * i + 1]] += 1);
  for (let i = 0; i < m; i += 1) bias[i] = degree[linkArray[2 * i]] / (degree[linkArray[2 * i]] + degree[linkArray[2 * i + 1]]);
  let cap = 4 * n + 64;
  let qx0 = new Float64Array(cap), qy0 = new Float64Array(cap), qsize = new Float64Array(cap), qchild = new Uint32Array(cap * 4);
  let qleaf = new Uint8Array(cap), qhead = new Uint32Array(cap), qvalue = new Float64Array(cap), qcx = new Float64Array(cap), qcy = new Float64Array(cap);
  const next = new Uint32Array(n), stack = new Uint32Array(4096);
  let quads = 0, seed = 1;
  const jiggle = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0), ((seed >>> 8) / (1 << 24) - 0.5) * 1e-6);
  const make = (x0, y0, size) => {
    if (quads === cap) throw new Error("quadtree capacity");
    qx0[quads] = x0; qy0[quads] = y0; qsize[quads] = size; qleaf[quads] = 1; qhead[quads] = NONE; qvalue[quads] = 0;
    qchild.fill(NONE, quads * 4, quads * 4 + 4);
    return quads++;
  };
  const slot = (at, px, py) => { const half = qsize[at] / 2; return ((py >= qy0[at] + half) << 1) | (px >= qx0[at] + half); };
  const child = (at, s) => { const half = qsize[at] / 2; const made = make(s & 1 ? qx0[at] + half : qx0[at], s & 2 ? qy0[at] + half : qy0[at], half); qchild[at * 4 + s] = made; return made; };
  const theta2 = p.theta * p.theta, max2 = p.chargeDistanceMax ** 2, keep = 1 - p.velocityDecay;
  let alpha = 1, ticks = 0;
  while (ticks < p.maxTicks && alpha >= p.alphaMin) {
    alpha += (0 - alpha) * p.alphaDecay;
    for (let i = 0; i < m; i += 1) {
      const s = linkArray[2 * i], t = linkArray[2 * i + 1];
      let dx = x[t] + vx[t] - x[s] - vx[s] || jiggle(), dy = y[t] + vy[t] - y[s] - vy[s] || jiggle();
      let l = Math.sqrt(dx * dx + dy * dy);
      l = ((l - p.linkDistance) / l) * alpha * p.linkStrength;
      dx *= l; dy *= l;
      const b = bias[i];
      vx[t] -= dx * b; vy[t] -= dy * b; vx[s] += dx * (1 - b); vy[s] += dy * (1 - b);
    }
    // build
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i += 1) (minX = Math.min(minX, x[i])), (minY = Math.min(minY, y[i])), (maxX = Math.max(maxX, x[i])), (maxY = Math.max(maxY, y[i]));
    const x0 = Math.floor(minX), y0 = Math.floor(minY);
    let size = 1;
    while (x0 + size <= maxX || y0 + size <= maxY) size *= 2;
    quads = 0; next.fill(NONE); make(x0, y0, size);
    for (let point = 0; point < n; point += 1) {
      const px = x[point], py = y[point];
      let at = 0, depth = 0;
      for (;;) {
        if (qleaf[at]) {
          if (qhead[at] === NONE) { qhead[at] = point; break; }
          const other = qhead[at];
          if ((x[other] === px && y[other] === py) || depth >= 52) { next[point] = qhead[at]; qhead[at] = point; break; }
          const head = qhead[at];
          qleaf[at] = 0; qhead[at] = NONE;
          qhead[child(at, slot(at, x[other], y[other]))] = head;
          continue;
        }
        const s = slot(at, px, py), c = qchild[at * 4 + s];
        if (c === NONE) { qhead[child(at, s)] = point; break; }
        at = c; depth += 1;
      }
    }
    for (let at = quads - 1; at >= 0; at -= 1) {
      if (qleaf[at]) {
        let value = 0;
        for (let q = qhead[at]; q !== NONE; q = next[q]) value += p.charge;
        qvalue[at] = value;
        if (qhead[at] !== NONE) (qcx[at] = x[qhead[at]]), (qcy[at] = y[qhead[at]]);
      } else {
        let value = 0, weight = 0, sx = 0, sy = 0;
        for (let k = 0; k < 4; k += 1) {
          const c = qchild[at * 4 + k];
          if (c === NONE) continue;
          const magnitude = Math.abs(qvalue[c]);
          if (magnitude) (value += qvalue[c]), (weight += magnitude), (sx += magnitude * qcx[c]), (sy += magnitude * qcy[c]);
        }
        qvalue[at] = value;
        if (weight) (qcx[at] = sx / weight), (qcy[at] = sy / weight);
      }
    }
    for (let node = 0; node < n; node += 1) {
      const nx = x[node], ny = y[node];
      let fx = 0, fy = 0, top = 0;
      stack[top++] = 0;
      while (top) {
        const at = stack[--top];
        if (!qvalue[at]) continue;
        let dx = qcx[at] - nx, dy = qcy[at] - ny, l = dx * dx + dy * dy;
        if ((qsize[at] * qsize[at]) / theta2 < l) {
          if (l < max2) {
            if (dx === 0) (dx = jiggle()), (l += dx * dx);
            if (dy === 0) (dy = jiggle()), (l += dy * dy);
            if (l < 1) l = Math.sqrt(l);
            fx += (dx * qvalue[at] * alpha) / l; fy += (dy * qvalue[at] * alpha) / l;
          }
          continue;
        }
        if (!qleaf[at]) { for (let k = 3; k >= 0; k -= 1) { const c = qchild[at * 4 + k]; if (c !== NONE) stack[top++] = c; } continue; }
        if (l >= max2) continue;
        if (qhead[at] !== node || next[qhead[at]] !== NONE) {
          if (dx === 0) (dx = jiggle()), (l += dx * dx);
          if (dy === 0) (dy = jiggle()), (l += dy * dy);
          if (l < 1) l = Math.sqrt(l);
        }
        for (let q = qhead[at]; q !== NONE; q = next[q]) if (q !== node) { const w = (p.charge * alpha) / l; fx += dx * w; fy += dy * w; }
      }
      vx[node] += fx; vy[node] += fy;
    }
    for (let i = 0; i < n; i += 1) {
      vx[i] += (0 - x[i]) * p.centerX * alpha; vy[i] += (0 - y[i]) * p.centerY * alpha;
      vx[i] *= keep; x[i] += vx[i]; vy[i] *= keep; y[i] += vy[i];
    }
    ticks += 1;
  }
  return { ticks, x, y };
}
{
  const times = [];
  let last;
  for (let run = 0; run < runs; run += 1) {
    const started = performance.now();
    last = typedLayout(x0, y0);
    times.push(performance.now() - started);
  }
  result.typedJs = { ms: times.map(Math.round), medianMs: Math.round(median(times)), ticks: last.ticks, quality: quality(last.x, last.y) };
}

// --- the Rust port native ------------------------------------------------------------------------
if (nativePath !== "-") {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(count, 0);
  header.writeUInt32LE(linkArray.length, 4);
  const graphPath = join(scratch, "graph.bin");
  const outPath = join(scratch, "out.bin");
  writeFileSync(graphPath, Buffer.concat([header, Buffer.from(paramArray.buffer), Buffer.from(x0.buffer), Buffer.from(y0.buffer), Buffer.from(linkArray.buffer)]));
  const done = spawnSync(nativePath, [graphPath, outPath, String(runs)], { encoding: "utf8" });
  if (done.status !== 0) throw new Error(done.stderr);
  const lines = done.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const out = readFileSync(outPath);
  const positions = new Float64Array(out.buffer, out.byteOffset, count * 2);
  result.native = {
    ms: lines.map((line) => Math.round(line.ms)),
    medianMs: Math.round(median(lines.map((line) => line.ms))),
    ticks: lines[0].ticks,
    quality: quality(positions.subarray(0, count), positions.subarray(count)),
  };
}

console.log(JSON.stringify(result, null, 2));
