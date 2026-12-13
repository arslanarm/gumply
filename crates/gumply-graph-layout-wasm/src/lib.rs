//! The graph layout (`gumply-graph-layout`) for the web app's layout worker
//! (#tjyfch6t). A thin, typed boundary: the run's input comes in as typed
//! arrays and numbers, positions go out into the caller's `Float32Array`s.
//! `apps/web/src/graph/layout-sim.ts` is the only caller.

use gumply_graph_layout::{Forces, Input, Settings};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    /// The drift's random source: `{ next(): number }`, in [0, 1).
    pub type RandomSource;

    #[wasm_bindgen(method)]
    fn next(this: &RandomSource) -> f64;
}

/// A running layout.
#[wasm_bindgen]
pub struct Layout {
    inner: gumply_graph_layout::Layout,
}

#[wasm_bindgen]
impl Layout {
    /// Start a run. `forces` and `schedule` are, in this order:
    /// - forces: chargeStrength, chargeDistanceMax, centerStrengthX, centerStrengthY,
    ///   linkStrength, linkDistance, boundaryRadius, boundaryStrength, driftStrength;
    /// - schedule: alphaDecay, alphaMin, velocityDecay, maxTicks, theta.
    ///
    /// `pinned` is a node held at the origin, or -1. `fixed` has one entry per node, or none.
    #[wasm_bindgen(constructor)]
    #[must_use]
    #[expect(
        clippy::too_many_arguments,
        reason = "one flat call across the JS boundary; layout-sim.ts names each one"
    )]
    pub fn new(
        x: &[f32],
        y: &[f32],
        links: &[u32],
        pinned: i32,
        fixed: &[u8],
        forces: &[f64],
        schedule: &[f64],
        random: RandomSource,
    ) -> Layout {
        let force = |i: usize| forces.get(i).copied().unwrap_or(0.0);
        let step = |i: usize| schedule.get(i).copied().unwrap_or(0.0);
        let inner = gumply_graph_layout::Layout::new(Input {
            x,
            y,
            links,
            pinned: usize::try_from(pinned).ok(),
            fixed,
            forces: Forces {
                charge_strength: force(0),
                charge_distance_max: force(1),
                center_strength_x: force(2),
                center_strength_y: force(3),
                link_strength: force(4),
                link_distance: force(5),
                boundary_radius: force(6),
                boundary_strength: force(7),
                drift_strength: force(8),
            },
            settings: Settings {
                alpha_decay: step(0),
                alpha_min: step(1),
                velocity_decay: step(2),
                // A float from JS; anything not a sensible count stops the run at once.
                max_ticks: if step(3).is_finite() && step(3) > 0.0 {
                    step(3).min(f64::from(u32::MAX)) as u32
                } else {
                    0
                },
                theta: step(4),
            },
            random: Box::new(move || random.next()),
        });
        Layout { inner }
    }

    /// One step; true once the layout has settled.
    pub fn tick(&mut self) -> bool {
        self.inner.tick()
    }

    /// How many ticks have run.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn ticks(&self) -> u32 {
        self.inner.ticks()
    }

    /// How far along it is, 0–1.
    #[must_use]
    pub fn progress(&self) -> f64 {
        self.inner.progress()
    }

    /// Write the current positions into `x` and `y` (one entry per node).
    pub fn positions(&self, x: &mut [f32], y: &mut [f32]) {
        self.inner.positions(x, y);
    }
}

/// The layout's `sin` (fdlibm), for the test that holds it to `Math.sin` bit for bit.
#[wasm_bindgen(js_name = layoutSin)]
#[must_use]
pub fn layout_sin(x: f64) -> f64 {
    gumply_graph_layout::math::sin(x)
}

/// The layout's `cos` (fdlibm), for the test that holds it to `Math.cos` bit for bit.
#[wasm_bindgen(js_name = layoutCos)]
#[must_use]
pub fn layout_cos(x: f64) -> f64 {
    gumply_graph_layout::math::cos(x)
}
