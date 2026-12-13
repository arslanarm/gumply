//! The many-body force's quadtree in flat arrays, rebuilt every tick with
//! d3-quadtree's semantics: the same root square (from the floored minimum,
//! doubled until it holds every point), the same child order, coincident points
//! in one leaf (the newest first), and d3-force's accumulate (a leaf's charge at
//! its point; an internal cell's at the charge-weighted centre of its children).

/// No cell, no point.
pub const NONE: u32 = u32::MAX;

/// Points this close are kept in one leaf rather than split further (d3 splits until float precision runs out).
pub const MAX_DEPTH: usize = 52;

/// The tree's cells, as parallel arrays indexed by cell number (the root is 0).
#[derive(Debug, Default)]
pub struct QuadTree {
    /// Each cell's lower corner and side.
    pub x0: Vec<f64>,
    /// See `x0`.
    pub y0: Vec<f64>,
    /// See `x0`.
    pub size: Vec<f64>,
    /// Four child cells per cell (`NONE` where empty), in d3's order.
    pub children: Vec<u32>,
    /// Whether a cell is a leaf.
    pub leaf: Vec<bool>,
    /// A leaf's first point (`NONE` when it has none).
    pub head: Vec<u32>,
    /// The charge of a cell, after `accumulate`.
    pub value: Vec<f64>,
    /// The cell's charge-weighted centre, after `accumulate`.
    pub cx: Vec<f64>,
    /// See `cx`.
    pub cy: Vec<f64>,
    /// The next point in the same leaf, per point.
    pub next: Vec<u32>,
}

impl QuadTree {
    /// An empty tree for up to `points` points.
    #[must_use]
    pub fn new(points: usize) -> Self {
        let cells = (points * 2).max(64);
        Self {
            x0: Vec::with_capacity(cells),
            y0: Vec::with_capacity(cells),
            size: Vec::with_capacity(cells),
            children: Vec::with_capacity(cells * 4),
            leaf: Vec::with_capacity(cells),
            head: Vec::with_capacity(cells),
            value: Vec::with_capacity(cells),
            cx: Vec::with_capacity(cells),
            cy: Vec::with_capacity(cells),
            next: vec![NONE; points],
        }
    }

    /// How many cells the tree has.
    #[must_use]
    pub fn count(&self) -> usize {
        self.leaf.len()
    }

    fn cell(&mut self, x0: f64, y0: f64, size: f64) -> u32 {
        let at = self.leaf.len();
        self.x0.push(x0);
        self.y0.push(y0);
        self.size.push(size);
        self.leaf.push(true);
        self.head.push(NONE);
        self.value.push(0.0);
        self.cx.push(0.0);
        self.cy.push(0.0);
        self.children.extend_from_slice(&[NONE; 4]);
        at as u32
    }

    fn slot(&self, at: usize, px: f64, py: f64) -> usize {
        let half = self.size[at] / 2.0;
        (usize::from(py >= self.y0[at] + half) << 1) | usize::from(px >= self.x0[at] + half)
    }

    fn child(&mut self, at: usize, slot: usize) -> u32 {
        let half = self.size[at] / 2.0;
        let x0 = if slot & 1 != 0 {
            self.x0[at] + half
        } else {
            self.x0[at]
        };
        let y0 = if slot & 2 != 0 {
            self.y0[at] + half
        } else {
            self.y0[at]
        };
        let made = self.cell(x0, y0, half);
        self.children[at * 4 + slot] = made;
        made
    }

    /// Rebuild the tree over these points.
    pub fn build(&mut self, x: &[f64], y: &[f64]) {
        let n = x.len().min(y.len());
        for list in [
            &mut self.x0,
            &mut self.y0,
            &mut self.size,
            &mut self.value,
            &mut self.cx,
            &mut self.cy,
        ] {
            list.clear();
        }
        self.children.clear();
        self.leaf.clear();
        self.head.clear();
        self.next.clear();
        self.next.resize(n, NONE);
        if n == 0 {
            return;
        }
        let (mut min_x, mut min_y, mut max_x, mut max_y) = (
            f64::INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
        );
        for i in 0..n {
            let (px, py) = (x[i], y[i]);
            if px < min_x {
                min_x = px;
            }
            if px > max_x {
                max_x = px;
            }
            if py < min_y {
                min_y = py;
            }
            if py > max_y {
                max_y = py;
            }
        }
        let x0 = min_x.floor();
        let y0 = min_y.floor();
        let mut size = 1.0;
        // Bounded: a non-finite extent would never fit, and d3 would loop forever there.
        while (x0 + size <= max_x || y0 + size <= max_y) && size.is_finite() {
            size *= 2.0;
        }
        self.cell(x0, y0, size);
        for point in 0..n {
            self.insert(point, x, y);
        }
    }

    fn insert(&mut self, point: usize, x: &[f64], y: &[f64]) {
        let (px, py) = (x[point], y[point]);
        let mut at = 0usize;
        let mut depth = 0usize;
        loop {
            if self.leaf[at] {
                let other = self.head[at];
                if other == NONE {
                    self.head[at] = point as u32;
                    return;
                }
                let o = other as usize;
                if (x[o] == px && y[o] == py) || depth >= MAX_DEPTH {
                    self.next[point] = other;
                    self.head[at] = point as u32;
                    return;
                }
                // Split: the leaf's points go one level down, then this point carries on from here.
                self.leaf[at] = false;
                self.head[at] = NONE;
                let slot = self.slot(at, x[o], y[o]);
                let made = self.child(at, slot) as usize;
                self.head[made] = other;
                continue;
            }
            let slot = self.slot(at, px, py);
            let below = self.children[at * 4 + slot];
            if below == NONE {
                let made = self.child(at, slot) as usize;
                self.head[made] = point as u32;
                return;
            }
            at = below as usize;
            depth += 1;
        }
    }

    /// d3-force's accumulate; children always come after their parent, so a backwards pass is post-order.
    pub fn accumulate(&mut self, strength: f64, x: &[f64], y: &[f64]) {
        for at in (0..self.count()).rev() {
            if self.leaf[at] {
                let first = self.head[at];
                let mut value = 0.0;
                let mut point = first;
                while point != NONE {
                    value += strength;
                    point = self.next[point as usize];
                }
                self.value[at] = value;
                if first != NONE {
                    self.cx[at] = x[first as usize];
                    self.cy[at] = y[first as usize];
                }
                continue;
            }
            let (mut value, mut weight, mut sx, mut sy) = (0.0, 0.0, 0.0, 0.0);
            for k in 0..4 {
                let below = self.children[at * 4 + k];
                if below == NONE {
                    continue;
                }
                let below = below as usize;
                let magnitude = self.value[below].abs();
                if magnitude != 0.0 && !magnitude.is_nan() {
                    value += self.value[below];
                    weight += magnitude;
                    sx += magnitude * self.cx[below];
                    sy += magnitude * self.cy[below];
                }
            }
            self.value[at] = value;
            self.cx[at] = sx / weight;
            self.cy[at] = sy / weight;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{NONE, QuadTree};

    #[test]
    fn the_root_square_is_d3s() {
        let mut tree = QuadTree::new(3);
        tree.build(&[-0.5, 300.0, 10.0], &[2.5, 150.0, 10.0]);
        // d3-quadtree's cover: x0 = floor(-0.5) = -1, y0 = floor(2.5) = 2, side 1 doubled until 300 fits: 512.
        assert_eq!((tree.x0[0], tree.y0[0], tree.size[0]), (-1.0, 2.0, 512.0));
        let leaves = (0..tree.count())
            .filter(|&at| tree.leaf[at] && tree.head[at] != NONE)
            .count();
        assert_eq!(leaves, 3);
    }

    #[test]
    fn coincident_points_share_a_leaf_newest_first() {
        let mut tree = QuadTree::new(3);
        tree.build(&[4.0, 4.0, 4.0], &[1.0, 1.0, 1.0]);
        assert_eq!(tree.count(), 1);
        assert_eq!(tree.head[0], 2);
        assert_eq!(tree.next[2], 1);
        assert_eq!(tree.next[1], 0);
        assert_eq!(tree.next[0], NONE);
        tree.accumulate(-2.0, &[4.0, 4.0, 4.0], &[1.0, 1.0, 1.0]);
        assert_eq!(tree.value[0], -6.0);
    }
}
