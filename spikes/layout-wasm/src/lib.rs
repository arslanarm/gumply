//! #kfi4da3e: a throwaway port of the graph's force layout (apps/web/src/graph/layout-forces.ts,
//! `createLayout`) to Rust, to see what WASM would buy over d3-force-3d on the 10k vault.
//!
//! The same forces, in the same order, with d3's semantics: link (spring with d3's degree bias,
//! read at the predicted position x + vx), many-body (Barnes–Hut over a quadtree, theta,
//! distanceMin 1, distanceMax), x and y centring; then velocity decay and the position step.
//! Alpha decays as in d3, and the run stops after `max_ticks` or below `alpha_min`.
//! Not covered: Weightless's boundary and drift, pinned nodes (the 10k global graph uses none).
//! No dependencies, so it builds for wasm32-unknown-unknown with the toolchain's own linker.

pub struct Params {
    pub link_distance: f64,
    pub link_strength: f64,
    pub charge: f64,
    pub charge_distance_max: f64,
    pub theta: f64,
    pub center_x: f64,
    pub center_y: f64,
    pub alpha_decay: f64,
    pub alpha_min: f64,
    pub velocity_decay: f64,
    pub max_ticks: u32,
}

impl Params {
    /// From a flat array, in this order (the WASM entry point takes them so).
    pub fn from_slice(p: &[f64]) -> Params {
        Params {
            link_distance: p[0],
            link_strength: p[1],
            charge: p[2],
            charge_distance_max: p[3],
            theta: p[4],
            center_x: p[5],
            center_y: p[6],
            alpha_decay: p[7],
            alpha_min: p[8],
            velocity_decay: p[9],
            max_ticks: p[10] as u32,
        }
    }
}

const NONE: u32 = u32::MAX;
const MAX_DEPTH: u32 = 52;

/// A quadtree cell: internal (children) or a leaf (a list of coincident points through `next`).
#[derive(Clone, Copy)]
struct Quad {
    x0: f64,
    y0: f64,
    size: f64,
    children: [u32; 4],
    leaf: bool,
    head: u32,
    value: f64,
    cx: f64,
    cy: f64,
}

impl Quad {
    fn new(x0: f64, y0: f64, size: f64) -> Quad {
        Quad { x0, y0, size, children: [NONE; 4], leaf: true, head: NONE, value: 0.0, cx: 0.0, cy: 0.0 }
    }
}

struct Tree {
    quads: Vec<Quad>,
    next: Vec<u32>,
    stack: Vec<u32>,
}

impl Tree {
    fn build(&mut self, x: &[f64], y: &[f64]) {
        self.quads.clear();
        self.next.clear();
        self.next.resize(x.len(), NONE);
        let (mut min_x, mut min_y, mut max_x, mut max_y) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
        for i in 0..x.len() {
            min_x = min_x.min(x[i]);
            min_y = min_y.min(y[i]);
            max_x = max_x.max(x[i]);
            max_y = max_y.max(y[i]);
        }
        // As d3's quadtree.cover: a square from the floored minimum, doubled until it holds everything.
        let (x0, y0) = (min_x.floor(), min_y.floor());
        let mut size = 1.0;
        while x0 + size <= max_x || y0 + size <= max_y {
            size *= 2.0;
        }
        self.quads.push(Quad::new(x0, y0, size));
        for i in 0..x.len() {
            self.insert(i as u32, x, y);
        }
    }

    fn insert(&mut self, point: u32, x: &[f64], y: &[f64]) {
        let (px, py) = (x[point as usize], y[point as usize]);
        let mut at = 0usize;
        let mut depth = 0;
        loop {
            let quad = self.quads[at];
            if quad.leaf {
                if quad.head == NONE {
                    self.quads[at].head = point;
                    return;
                }
                let other = quad.head as usize;
                if (x[other] == px && y[other] == py) || depth >= MAX_DEPTH {
                    self.next[point as usize] = quad.head;
                    self.quads[at].head = point;
                    return;
                }
                // Split: the leaf's points move one level down, then this point goes on from here.
                let head = quad.head;
                self.quads[at].leaf = false;
                self.quads[at].head = NONE;
                let slot = self.child_slot(at, x[other], y[other]);
                let child = self.make_child(at, slot);
                self.quads[child].head = head;
                continue;
            }
            let slot = self.child_slot(at, px, py);
            let child = self.quads[at].children[slot];
            if child == NONE {
                let made = self.make_child(at, slot);
                self.quads[made].head = point;
                return;
            }
            at = child as usize;
            depth += 1;
        }
    }

    fn child_slot(&self, at: usize, px: f64, py: f64) -> usize {
        let quad = &self.quads[at];
        let half = quad.size / 2.0;
        let right = (px >= quad.x0 + half) as usize;
        let bottom = (py >= quad.y0 + half) as usize;
        bottom << 1 | right
    }

    fn make_child(&mut self, at: usize, slot: usize) -> usize {
        let quad = self.quads[at];
        let half = quad.size / 2.0;
        let x0 = if slot & 1 == 1 { quad.x0 + half } else { quad.x0 };
        let y0 = if slot & 2 == 2 { quad.y0 + half } else { quad.y0 };
        self.quads.push(Quad::new(x0, y0, half));
        let index = self.quads.len() - 1;
        self.quads[at].children[slot] = index as u32;
        index
    }

    /// d3's accumulate (children are created after their parents, so a reverse pass is post-order).
    fn accumulate(&mut self, strength: f64, x: &[f64], y: &[f64]) {
        for at in (0..self.quads.len()).rev() {
            let quad = self.quads[at];
            if quad.leaf {
                let mut value = 0.0;
                let mut point = quad.head;
                while point != NONE {
                    value += strength;
                    point = self.next[point as usize];
                }
                let first = quad.head as usize;
                let q = &mut self.quads[at];
                q.value = value;
                if quad.head != NONE {
                    q.cx = x[first];
                    q.cy = y[first];
                }
            } else {
                let (mut value, mut weight, mut sx, mut sy) = (0.0, 0.0, 0.0, 0.0);
                for &child in &quad.children {
                    if child == NONE {
                        continue;
                    }
                    let c = &self.quads[child as usize];
                    let magnitude = c.value.abs();
                    if magnitude != 0.0 {
                        value += c.value;
                        weight += magnitude;
                        sx += magnitude * c.cx;
                        sy += magnitude * c.cy;
                    }
                }
                let q = &mut self.quads[at];
                q.value = value;
                if weight != 0.0 {
                    q.cx = sx / weight;
                    q.cy = sy / weight;
                }
            }
        }
    }
}

pub struct Layout {
    pub x: Vec<f64>,
    pub y: Vec<f64>,
    vx: Vec<f64>,
    vy: Vec<f64>,
    source: Vec<u32>,
    target: Vec<u32>,
    bias: Vec<f64>,
    params: Params,
    pub alpha: f64,
    pub ticks: u32,
    tree: Tree,
    seed: u32,
}

impl Layout {
    /// `links` as index pairs [s0, t0, s1, t1, …]; self-links and out-of-range ends are dropped, as createLayout does.
    pub fn new(x: Vec<f64>, y: Vec<f64>, links: &[u32], params: Params) -> Layout {
        let n = x.len();
        let mut source = Vec::with_capacity(links.len() / 2);
        let mut target = Vec::with_capacity(links.len() / 2);
        let mut count = vec![0u32; n];
        for pair in links.chunks_exact(2) {
            let (s, t) = (pair[0], pair[1]);
            if (s as usize) < n && (t as usize) < n && s != t {
                source.push(s);
                target.push(t);
                count[s as usize] += 1;
                count[t as usize] += 1;
            }
        }
        let bias = source
            .iter()
            .zip(&target)
            .map(|(&s, &t)| count[s as usize] as f64 / (count[s as usize] + count[t as usize]) as f64)
            .collect();
        Layout {
            vx: vec![0.0; n],
            vy: vec![0.0; n],
            x,
            y,
            source,
            target,
            bias,
            params,
            alpha: 1.0,
            ticks: 0,
            tree: Tree { quads: Vec::new(), next: Vec::new(), stack: Vec::new() },
            seed: 1,
        }
    }

    /// d3's jiggle: a tiny random nudge for coincident points (a fixed LCG here, so runs repeat).
    fn jiggle(&mut self) -> f64 {
        self.seed = self.seed.wrapping_mul(1664525).wrapping_add(1013904223);
        ((self.seed >> 8) as f64 / (1u32 << 24) as f64 - 0.5) * 1e-6
    }

    pub fn settled(&self) -> bool {
        self.ticks >= self.params.max_ticks || self.alpha < self.params.alpha_min
    }

    /// One step; says whether the layout has settled (as createLayout's tick()).
    pub fn tick(&mut self) -> bool {
        if self.settled() {
            return true;
        }
        let alpha = {
            self.alpha += (0.0 - self.alpha) * self.params.alpha_decay;
            self.alpha
        };
        self.link(alpha);
        self.charge(alpha);
        let (cx, cy) = (self.params.center_x, self.params.center_y);
        for i in 0..self.x.len() {
            self.vx[i] += (0.0 - self.x[i]) * cx * alpha;
            self.vy[i] += (0.0 - self.y[i]) * cy * alpha;
        }
        let keep = 1.0 - self.params.velocity_decay;
        for i in 0..self.x.len() {
            self.vx[i] *= keep;
            self.x[i] += self.vx[i];
            self.vy[i] *= keep;
            self.y[i] += self.vy[i];
        }
        self.ticks += 1;
        self.settled()
    }

    fn link(&mut self, alpha: f64) {
        let (distance, strength) = (self.params.link_distance, self.params.link_strength);
        for i in 0..self.source.len() {
            let (s, t) = (self.source[i] as usize, self.target[i] as usize);
            let mut dx = self.x[t] + self.vx[t] - self.x[s] - self.vx[s];
            if dx == 0.0 {
                dx = self.jiggle();
            }
            let mut dy = self.y[t] + self.vy[t] - self.y[s] - self.vy[s];
            if dy == 0.0 {
                dy = self.jiggle();
            }
            let mut l = (dx * dx + dy * dy).sqrt();
            l = (l - distance) / l * alpha * strength;
            dx *= l;
            dy *= l;
            let b = self.bias[i];
            self.vx[t] -= dx * b;
            self.vy[t] -= dy * b;
            self.vx[s] += dx * (1.0 - b);
            self.vy[s] += dy * (1.0 - b);
        }
    }

    fn charge(&mut self, alpha: f64) {
        let strength = self.params.charge;
        self.tree.build(&self.x, &self.y);
        self.tree.accumulate(strength, &self.x, &self.y);
        let theta2 = self.params.theta * self.params.theta;
        let max2 = self.params.charge_distance_max * self.params.charge_distance_max;
        let min2 = 1.0;
        let mut stack = std::mem::take(&mut self.tree.stack);
        for node in 0..self.x.len() {
            let (nx, ny) = (self.x[node], self.y[node]);
            let (mut fx, mut fy) = (0.0, 0.0);
            stack.clear();
            stack.push(0);
            while let Some(at) = stack.pop() {
                let quad = self.tree.quads[at as usize];
                if quad.value == 0.0 {
                    continue;
                }
                let mut dx = quad.cx - nx;
                let mut dy = quad.cy - ny;
                let mut l = dx * dx + dy * dy;
                if quad.size * quad.size / theta2 < l {
                    if l < max2 {
                        if dx == 0.0 {
                            dx = self.jiggle();
                            l += dx * dx;
                        }
                        if dy == 0.0 {
                            dy = self.jiggle();
                            l += dy * dy;
                        }
                        if l < min2 {
                            l = (min2 * l).sqrt();
                        }
                        fx += dx * quad.value * alpha / l;
                        fy += dy * quad.value * alpha / l;
                    }
                    continue;
                }
                if !quad.leaf {
                    // d3 visits children in order 0..3: push them reversed so they pop in that order.
                    for &child in quad.children.iter().rev() {
                        if child != NONE {
                            stack.push(child);
                        }
                    }
                    continue;
                }
                if l >= max2 {
                    continue;
                }
                if quad.head as usize != node || self.tree.next[quad.head as usize] != NONE {
                    if dx == 0.0 {
                        dx = self.jiggle();
                        l += dx * dx;
                    }
                    if dy == 0.0 {
                        dy = self.jiggle();
                        l += dy * dy;
                    }
                    if l < min2 {
                        l = (min2 * l).sqrt();
                    }
                }
                let mut point = quad.head;
                while point != NONE {
                    if point as usize != node {
                        let w = strength * alpha / l;
                        fx += dx * w;
                        fy += dy * w;
                    }
                    point = self.tree.next[point as usize];
                }
            }
            self.vx[node] += fx;
            self.vy[node] += fy;
        }
        self.tree.stack = stack;
    }
}

/// Runs a whole layout in place: positions in x/y, returns the ticks it took.
pub fn run(x: &mut [f64], y: &mut [f64], links: &[u32], params: Params) -> u32 {
    let mut layout = Layout::new(x.to_vec(), y.to_vec(), links, params);
    while !layout.tick() {}
    x.copy_from_slice(&layout.x);
    y.copy_from_slice(&layout.y);
    layout.ticks
}

// --- the WASM entry points: plain C ABI, no bindgen ---------------------------------------

#[no_mangle]
pub extern "C" fn alloc_f64(count: usize) -> *mut f64 {
    let mut buffer = vec![0f64; count];
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    pointer
}

#[no_mangle]
pub extern "C" fn alloc_u32(count: usize) -> *mut u32 {
    let mut buffer = vec![0u32; count];
    let pointer = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    pointer
}

/// # Safety
/// The pointers come from alloc_f64/alloc_u32 with the given lengths (`params` holds 11 values).
#[no_mangle]
pub unsafe extern "C" fn layout_run(n: usize, x: *mut f64, y: *mut f64, link_values: usize, links: *const u32, params: *const f64) -> u32 {
    let x = std::slice::from_raw_parts_mut(x, n);
    let y = std::slice::from_raw_parts_mut(y, n);
    let links = std::slice::from_raw_parts(links, link_values);
    let params = Params::from_slice(std::slice::from_raw_parts(params, 11));
    run(x, y, links, params)
}
