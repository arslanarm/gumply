//! The graph view's force layout (#tjyfch6t, plan/rust-tauri phase 1).
//!
//! d3-force-3d's simulation over flat arrays, as #fmfqarnm's TypeScript did it:
//! the same forces, order and arithmetic as d3. The link spring with d3's degree
//! bias (read at the predicted position), the Barnes–Hut charge (theta,
//! distanceMin 1, distanceMax), the x/y centring, Weightless's boundary and
//! drift, then velocity decay; held nodes stay at their fixed point. Nodes
//! without a position start where d3 would put them (its phyllotaxis), and
//! coincident points are jiggled from d3's own random sequence.
//!
//! Host-neutral: no I/O, no clock. The drift's randomness comes in through
//! [`Input::random`] (docs/engineering.md §2).

pub mod math;
mod quadtree;

pub use quadtree::{MAX_DEPTH, NONE, QuadTree};

/// The simulation's schedule. The values live in the web app's `layout-forces.ts`,
/// which force-graph's engine also reads; they are passed in, not copied.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Settings {
    /// Alpha's decay per tick.
    pub alpha_decay: f64,
    /// The layout has settled below this alpha.
    pub alpha_min: f64,
    /// The share of velocity lost per tick.
    pub velocity_decay: f64,
    /// The layout has settled after this many ticks at the latest.
    pub max_ticks: u32,
    /// The charge's Barnes–Hut accuracy.
    pub theta: f64,
}

/// The forces of one run (`LayoutInput` in `layout-forces.ts`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Forces {
    /// The many-body charge (negative: repulsion).
    pub charge_strength: f64,
    /// The charge's reach.
    pub charge_distance_max: f64,
    /// The pull towards x = 0 (0: none).
    pub center_strength_x: f64,
    /// The pull towards y = 0 (0: none).
    pub center_strength_y: f64,
    /// A link's spring.
    pub link_strength: f64,
    /// A link's resting length.
    pub link_distance: f64,
    /// Weightless's soft boundary (0: none).
    pub boundary_radius: f64,
    /// The boundary's pull.
    pub boundary_strength: f64,
    /// Weightless's drift (0: none).
    pub drift_strength: f64,
}

/// What one layout run starts from.
pub struct Input<'a> {
    /// Starting positions; NaN where a node has none yet (d3 places it).
    pub x: &'a [f32],
    /// See `x`.
    pub y: &'a [f32],
    /// Links as index pairs: `[s0, t0, s1, t1, …]`. Self-links and out-of-range ends are left out.
    pub links: &'a [u32],
    /// A node held at the origin (the local graph's page), if any.
    pub pinned: Option<usize>,
    /// Nonzero for a node the user pinned where it is; ignored unless it has one entry per node.
    pub fixed: &'a [u8],
    /// The forces.
    pub forces: Forces,
    /// The schedule.
    pub settings: Settings,
    /// The drift's random source, in [0, 1).
    pub random: Box<dyn FnMut() -> f64>,
}

/// d3-force-3d's random source (lcg.js), so coincident points are jiggled exactly as d3 jiggles them.
#[derive(Debug)]
struct D3Random(u64);

impl D3Random {
    fn next(&mut self) -> f64 {
        self.0 = (1_664_525 * self.0 + 1_013_904_223) % 4_294_967_296;
        self.0 as f64 / 4_294_967_296.0
    }

    fn jiggle(&mut self) -> f64 {
        (self.next() - 0.5) * 1e-6
    }
}

/// d3 replaces a zero (or NaN) difference with a jiggle: `dx || jiggle()`.
fn or_jiggle(value: f64, d3: &mut D3Random) -> f64 {
    if value == 0.0 || value.is_nan() {
        d3.jiggle()
    } else {
        value
    }
}

/// A running layout: [`Layout::tick`] advances one step and says whether it has settled.
pub struct Layout {
    x: Vec<f64>,
    y: Vec<f64>,
    vx: Vec<f64>,
    vy: Vec<f64>,
    held: Vec<bool>,
    held_x: Vec<f64>,
    held_y: Vec<f64>,
    sources: Vec<u32>,
    targets: Vec<u32>,
    bias: Vec<f64>,
    tree: QuadTree,
    stack: Vec<u32>,
    heading_x: Vec<f64>,
    heading_y: Vec<f64>,
    headed: Vec<bool>,
    forces: Forces,
    settings: Settings,
    random: Box<dyn FnMut() -> f64>,
    d3: D3Random,
    alpha: f64,
    ticks: u32,
}

impl Layout {
    /// d3's initializeNodes: a held node starts at its fixed point; one without a position gets the phyllotaxis spot for its index.
    #[must_use]
    pub fn new(input: Input<'_>) -> Self {
        let count = input.x.len().min(input.y.len());
        let mut x = vec![f64::NAN; count];
        let mut y = vec![f64::NAN; count];
        let mut held = vec![false; count];
        let mut held_x = vec![0.0; count];
        let mut held_y = vec![0.0; count];
        let fixed = if input.fixed.len() == count {
            input.fixed
        } else {
            &[]
        };
        for i in 0..count {
            let (px, py) = (f64::from(input.x[i]), f64::from(input.y[i]));
            if px.is_finite() && py.is_finite() {
                x[i] = px;
                y[i] = py;
                if fixed.get(i).is_some_and(|&flag| flag != 0) {
                    held[i] = true;
                    held_x[i] = px;
                    held_y[i] = py;
                }
            }
        }
        if let Some(pinned) = input.pinned.filter(|&pinned| pinned < count) {
            held[pinned] = true;
            held_x[pinned] = 0.0;
            held_y[pinned] = 0.0;
        }
        let angle = std::f64::consts::PI * (3.0 - 5.0_f64.sqrt());
        for i in 0..count {
            if held[i] {
                x[i] = held_x[i];
                y[i] = held_y[i];
            }
            if x[i].is_nan() || y[i].is_nan() {
                let radius = 10.0 * (0.5 + i as f64).sqrt();
                x[i] = radius * math::cos(i as f64 * angle);
                y[i] = radius * math::sin(i as f64 * angle);
            }
        }
        // d3's forceLink: the degree bias splits each spring between its ends.
        let mut sources = Vec::new();
        let mut targets = Vec::new();
        for &[source, target] in input.links.as_chunks::<2>().0 {
            if (source as usize) < count && (target as usize) < count && source != target {
                sources.push(source);
                targets.push(target);
            }
        }
        let mut degree = vec![0u32; count];
        for &end in sources.iter().chain(targets.iter()) {
            degree[end as usize] += 1;
        }
        let bias = sources
            .iter()
            .zip(&targets)
            .map(|(&s, &t)| {
                f64::from(degree[s as usize])
                    / (f64::from(degree[s as usize]) + f64::from(degree[t as usize]))
            })
            .collect();
        Self {
            vx: vec![0.0; count],
            vy: vec![0.0; count],
            x,
            y,
            held,
            held_x,
            held_y,
            sources,
            targets,
            bias,
            tree: QuadTree::new(count),
            stack: vec![0; 4 * MAX_DEPTH + 8],
            heading_x: vec![0.0; count],
            heading_y: vec![0.0; count],
            headed: vec![false; count],
            forces: input.forces,
            settings: input.settings,
            random: input.random,
            d3: D3Random(1),
            alpha: 1.0,
            ticks: 0,
        }
    }

    /// How many nodes the layout has.
    #[must_use]
    pub fn count(&self) -> usize {
        self.x.len()
    }

    /// How many ticks have run.
    #[must_use]
    pub fn ticks(&self) -> u32 {
        self.ticks
    }

    fn settled(&self) -> bool {
        self.ticks >= self.settings.max_ticks || self.alpha < self.settings.alpha_min
    }

    /// One step; true once the layout has settled (and then it stays put).
    pub fn tick(&mut self) -> bool {
        if self.settled() {
            return true;
        }
        self.alpha += (0.0 - self.alpha) * self.settings.alpha_decay;
        let alpha = self.alpha;
        // The order d3 runs them in: as the web app's createLayout added them.
        self.link_force(alpha);
        self.many_body_force(alpha);
        self.centre_force(alpha);
        if self.forces.boundary_radius > 0.0 {
            self.boundary_pull();
        }
        if self.forces.drift_strength > 0.0 {
            self.drift();
        }
        self.integrate(1.0 - self.settings.velocity_decay);
        self.ticks += 1;
        self.settled()
    }

    /// How far along it is, 0–1 (an estimate from the ticks run; 1 once settled).
    #[must_use]
    pub fn progress(&self) -> f64 {
        if self.settled() {
            return 1.0;
        }
        // Alpha decays geometrically to alphaMin; the tick cap may come first.
        let s = &self.settings;
        // At alpha 1 this is ln(1) / ln(min) = -0: JS's Math.max, as the web app computed it
        // before, gives +0 there, and so does `math::max` (f64::max may give either).
        let by_alpha = math::max(self.alpha, s.alpha_min).ln() / s.alpha_min.ln();
        math::min(
            1.0,
            math::max(f64::from(self.ticks) / f64::from(s.max_ticks), by_alpha),
        )
    }

    /// The current positions, rounded to f32 as a `Float32Array.set` rounds them.
    pub fn positions(&self, out_x: &mut [f32], out_y: &mut [f32]) {
        for (out, &value) in out_x.iter_mut().zip(&self.x) {
            *out = value as f32;
        }
        for (out, &value) in out_y.iter_mut().zip(&self.y) {
            *out = value as f32;
        }
    }

    /// d3's forceLink with one iteration: a spring per link, read at the predicted positions.
    fn link_force(&mut self, alpha: f64) {
        let Forces {
            link_distance: distance,
            link_strength: strength,
            ..
        } = self.forces;
        for i in 0..self.sources.len() {
            let source = self.sources[i] as usize;
            let target = self.targets[i] as usize;
            let mut dx = or_jiggle(
                self.x[target] + self.vx[target] - self.x[source] - self.vx[source],
                &mut self.d3,
            );
            let mut dy = or_jiggle(
                self.y[target] + self.vy[target] - self.y[source] - self.vy[source],
                &mut self.d3,
            );
            let mut l = (dx * dx + dy * dy).sqrt();
            l = (l - distance) / l * alpha * strength;
            dx *= l;
            dy *= l;
            let b = self.bias[i];
            self.vx[target] -= dx * b;
            self.vy[target] -= dy * b;
            self.vx[source] += dx * (1.0 - b);
            self.vy[source] += dy * (1.0 - b);
        }
    }

    /// d3's forceManyBody: Barnes–Hut over a quadtree rebuilt every tick (distanceMin 1).
    fn many_body_force(&mut self, alpha: f64) {
        let charge = self.forces.charge_strength;
        let theta2 = self.settings.theta * self.settings.theta;
        let reach2 = self.forces.charge_distance_max * self.forces.charge_distance_max;
        self.tree.build(&self.x, &self.y);
        self.tree.accumulate(charge, &self.x, &self.y);
        let tree = &self.tree;
        let stack = &mut self.stack;
        let d3 = &mut self.d3;
        for node in 0..self.x.len() {
            let nx = self.x[node];
            let ny = self.y[node];
            let mut top = 0usize;
            stack[top] = 0;
            top += 1;
            while top > 0 {
                top -= 1;
                let at = stack[top] as usize;
                let quad_value = tree.value[at];
                if quad_value == 0.0 || quad_value.is_nan() {
                    continue;
                }
                let mut dx = tree.cx[at] - nx;
                let mut dy = tree.cy[at] - ny;
                let w = tree.size[at];
                let mut l = dx * dx + dy * dy;
                // Far enough away, the whole cell counts as one charge.
                if (w * w) / theta2 < l {
                    if l < reach2 {
                        if dx == 0.0 {
                            dx = d3.jiggle();
                            l += dx * dx;
                        }
                        if dy == 0.0 {
                            dy = d3.jiggle();
                            l += dy * dy;
                        }
                        if l < 1.0 {
                            l = l.sqrt();
                        }
                        self.vx[node] += (dx * quad_value * alpha) / l;
                        self.vy[node] += (dy * quad_value * alpha) / l;
                    }
                    continue;
                }
                if !tree.leaf[at] {
                    // d3 visits the children in order 0–3: pushed in reverse, they pop in that order.
                    for k in (0..4).rev() {
                        let below = tree.children[at * 4 + k];
                        if below != NONE {
                            stack[top] = below;
                            top += 1;
                        }
                    }
                    continue;
                }
                if l >= reach2 {
                    continue;
                }
                let first = tree.head[at];
                if first as usize != node || tree.next[first as usize] != NONE {
                    if dx == 0.0 {
                        dx = d3.jiggle();
                        l += dx * dx;
                    }
                    if dy == 0.0 {
                        dy = d3.jiggle();
                        l += dy * dy;
                    }
                    if l < 1.0 {
                        l = l.sqrt();
                    }
                }
                let mut point = first;
                while point != NONE {
                    if point as usize != node {
                        let pull = (charge * alpha) / l;
                        self.vx[node] += dx * pull;
                        self.vy[node] += dy * pull;
                    }
                    point = tree.next[point as usize];
                }
            }
        }
    }

    /// d3's forceX(0) and forceY(0); a zero strength is no force at all.
    fn centre_force(&mut self, alpha: f64) {
        let Forces {
            center_strength_x: sx,
            center_strength_y: sy,
            ..
        } = self.forces;
        if sx != 0.0 {
            for (v, &p) in self.vx.iter_mut().zip(&self.x) {
                *v += (0.0 - p) * sx * alpha;
            }
        }
        if sy != 0.0 {
            for (v, &p) in self.vy.iter_mut().zip(&self.y) {
                *v += (0.0 - p) * sy * alpha;
            }
        }
    }

    /// Weightless's soft boundary (#5gui4ery): nothing inside 65 % of the radius, then a smooth ramp; not scaled by alpha.
    fn boundary_pull(&mut self) {
        let limit = self.forces.boundary_radius;
        let strength = self.forces.boundary_strength;
        let inner = limit * 0.65;
        for i in 0..self.x.len() {
            if self.held[i] {
                continue;
            }
            let dx = self.x[i];
            let dy = self.y[i];
            let distance = math::hypot(dx, dy);
            if distance <= inner {
                continue;
            }
            let t = math::min(1.0, (distance - inner) / (limit - inner));
            let ramp = t * t * (3.0 - 2.0 * t);
            let pull = strength * ramp * math::max(1.0, distance / limit);
            self.vx[i] -= dx * (pull / distance);
            self.vy[i] -= dy * (pull / distance);
        }
    }

    /// Weightless's drift (#5gui4ery): a small persistent velocity per free node that slowly turns.
    fn drift(&mut self) {
        let strength = self.forces.drift_strength;
        for i in 0..self.x.len() {
            if self.held[i] {
                continue;
            }
            if self.headed[i] {
                let turn = ((self.random)() - 0.5) * 0.12;
                let (sin, cos) = (math::sin(turn), math::cos(turn));
                let hx = self.heading_x[i] * cos - self.heading_y[i] * sin;
                self.heading_y[i] = self.heading_x[i] * sin + self.heading_y[i] * cos;
                self.heading_x[i] = hx;
            } else {
                let turn = (self.random)() * std::f64::consts::PI * 2.0;
                self.heading_x[i] = math::cos(turn) * strength;
                self.heading_y[i] = math::sin(turn) * strength;
                self.headed[i] = true;
            }
            self.vx[i] += self.heading_x[i];
            self.vy[i] += self.heading_y[i];
        }
    }

    /// d3's position step: velocity decay, then move; a held node is put back on its fixed point.
    fn integrate(&mut self, keep: f64) {
        for i in 0..self.x.len() {
            if self.held[i] {
                self.x[i] = self.held_x[i];
                self.vx[i] = 0.0;
                self.y[i] = self.held_y[i];
                self.vy[i] = 0.0;
            } else {
                self.vx[i] *= keep;
                self.x[i] += self.vx[i];
                self.vy[i] *= keep;
                self.y[i] += self.vy[i];
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Forces, Input, Layout, Settings};

    const SETTINGS: Settings = Settings {
        alpha_decay: 0.03,
        alpha_min: 0.001,
        velocity_decay: 0.38,
        max_ticks: 180,
        theta: 0.9,
    };
    const FORCES: Forces = Forces {
        charge_strength: -100.0,
        charge_distance_max: 1400.0,
        center_strength_x: 0.12,
        center_strength_y: 0.12,
        link_strength: 0.45,
        link_distance: 52.0,
        boundary_radius: 0.0,
        boundary_strength: 0.0,
        drift_strength: 0.0,
    };

    fn layout(x: &[f32], y: &[f32], links: &[u32], pinned: Option<usize>) -> Layout {
        Layout::new(Input {
            x,
            y,
            links,
            pinned,
            fixed: &[],
            forces: FORCES,
            settings: SETTINGS,
            random: Box::new(|| 0.5),
        })
    }

    #[test]
    fn settles_within_the_tick_cap_and_keeps_the_pinned_node_at_the_origin() {
        let x = [f32::NAN; 20];
        let links: Vec<u32> = (1..20).flat_map(|i| [0, i]).collect();
        let mut run = layout(&x, &x, &links, Some(0));
        while !run.tick() {}
        assert!(run.ticks() <= 180);
        assert!(run.tick());
        let (mut px, mut py) = ([0.0f32; 20], [0.0f32; 20]);
        run.positions(&mut px, &mut py);
        assert_eq!((px[0], py[0]), (0.0, 0.0));
        assert!(px.iter().chain(&py).all(|v| v.is_finite()));
        // Every spoke ends near its rest length, well apart from the hub.
        assert!((1..20).all(|i| px[i].hypot(py[i]) > 20.0));
    }

    #[test]
    fn the_same_input_gives_the_same_layout() {
        let x: Vec<f32> = (0..50).map(|i| (i * 7 % 13) as f32).collect();
        let y: Vec<f32> = (0..50).map(|i| (i * 5 % 11) as f32).collect();
        let links: Vec<u32> = (0..49).flat_map(|i| [i, i + 1]).collect();
        let run = |links: &[u32]| {
            let mut run = layout(&x, &y, links, None);
            while !run.tick() {}
            let (mut px, mut py) = (vec![0.0f32; 50], vec![0.0f32; 50]);
            run.positions(&mut px, &mut py);
            (px, py)
        };
        assert_eq!(run(&links), run(&links));
    }

    #[test]
    fn an_empty_graph_ticks_without_settling_at_once() {
        let mut run = layout(&[], &[], &[], None);
        assert!(!run.tick());
        assert_eq!(run.count(), 0);
    }

    #[test]
    fn progress_rises_to_one() {
        let x = [f32::NAN; 5];
        let mut run = layout(&x, &x, &[0, 1, 1, 2], None);
        let mut last = run.progress();
        assert!(last == 0.0 && last.is_sign_positive());
        while !run.tick() {
            let now = run.progress();
            assert!(now >= last);
            last = now;
        }
        assert_eq!(run.progress(), 1.0);
    }
}
