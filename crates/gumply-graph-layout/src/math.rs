//! The layout's `sin`, `cos` and `hypot`, the same on every host (#tjyfch6t).
//!
//! Rust's own `sin`/`cos`/`hypot` come from the platform's libm natively and from
//! a musl port in WASM: each can be one ulp away from another, and the layout
//! is chaotic enough that one ulp in d3's starting spiral moves a 5,000-page
//! graph by a hundred pixels after 180 ticks. These are the functions the
//! browsers' JavaScript engines use for `Math.sin`, `Math.cos` and `Math.hypot`
//! (fdlibm 5.3, as in V8's `src/base/ieee754.cc`; V8's Kahan-summed hypot), so
//! the layout is the same natively, in WASM, and as d3 computes it in V8.
//!
//! sin/cos/rem_pio2 are from fdlibm:
//! Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
//! Developed at SunPro, a Sun Microsystems, Inc. business.
//! Permission to use, copy, modify, and distribute this software is freely
//! granted, provided that this notice is preserved.

// fdlibm's constants exactly as published (each is the f64 in fdlibm's hex comment).
#![expect(
    clippy::excessive_precision,
    reason = "fdlibm's published constants, kept verbatim"
)]

fn high_word(x: f64) -> u32 {
    (x.to_bits() >> 32) as u32
}

fn with_high_word(high: u32) -> f64 {
    f64::from_bits(u64::from(high) << 32)
}

const S1: f64 = -1.666_666_666_666_663_243_48e-1;
const S2: f64 = 8.333_333_333_322_489_461_24e-3;
const S3: f64 = -1.984_126_982_985_794_931_34e-4;
const S4: f64 = 2.755_731_370_707_006_767_89e-6;
const S5: f64 = -2.505_076_025_340_686_341_95e-8;
const S6: f64 = 1.589_690_995_211_550_102_21e-10;

/// fdlibm's __kernel_sin on [-pi/4, pi/4]; `y` is the tail of `x`, `tail` says whether it is used.
fn kernel_sin(x: f64, y: f64, tail: bool) -> f64 {
    let ix = high_word(x) & 0x7fff_ffff;
    if ix < 0x3e40_0000 && x as i32 == 0 {
        return x; // |x| < 2**-27: sin(x) is x.
    }
    let z = x * x;
    let v = z * x;
    let r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
    if tail {
        x - ((z * (0.5 * y - v * r) - y) - v * S1)
    } else {
        x + v * (S1 + z * r)
    }
}

const C1: f64 = 4.166_666_666_666_660_190_37e-2;
const C2: f64 = -1.388_888_888_887_410_957_49e-3;
const C3: f64 = 2.480_158_728_947_672_941_78e-5;
const C4: f64 = -2.755_731_435_139_066_330_35e-7;
const C5: f64 = 2.087_572_321_298_174_827_90e-9;
const C6: f64 = -1.135_964_755_778_819_482_65e-11;

/// fdlibm's __kernel_cos on [-pi/4, pi/4]; `y` is the tail of `x`.
fn kernel_cos(x: f64, y: f64) -> f64 {
    let ix = high_word(x) & 0x7fff_ffff;
    if ix < 0x3e40_0000 && x as i32 == 0 {
        return 1.0; // |x| < 2**-27: cos(x) is 1.
    }
    let z = x * x;
    let r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
    if ix < 0x3fd3_3333 {
        return 1.0 - (0.5 * z - (z * r - x * y)); // |x| < 0.3
    }
    let qx = if ix > 0x3fe9_0000 {
        0.28125
    } else {
        with_high_word(ix - 0x0020_0000)
    };
    let hz = 0.5 * z - qx;
    let a = 1.0 - qx;
    a - (hz - (z * r - x * y))
}

const NPIO2_HW: [u32; 32] = [
    0x3ff9_21fb,
    0x4009_21fb,
    0x4012_d97c,
    0x4019_21fb,
    0x401f_6a7a,
    0x4022_d97c,
    0x4025_fdbb,
    0x4029_21fb,
    0x402c_463a,
    0x402f_6a7a,
    0x4031_475c,
    0x4032_d97c,
    0x4034_6b9c,
    0x4035_fdbb,
    0x4037_8fdb,
    0x4039_21fb,
    0x403a_b41b,
    0x403c_463a,
    0x403d_d85a,
    0x403f_6a7a,
    0x4040_7e4c,
    0x4041_475c,
    0x4042_106c,
    0x4042_d97c,
    0x4043_a28c,
    0x4044_6b9c,
    0x4045_34ac,
    0x4045_fdbb,
    0x4046_c6cb,
    0x4047_8fdb,
    0x4048_58eb,
    0x4049_21fb,
];
/// 2/pi: fdlibm's invpio2 (0x3FE45F30_6DC9C883) is exactly this constant.
const INVPIO2: f64 = std::f64::consts::FRAC_2_PI;
const PIO2_1: f64 = 1.570_796_326_734_125_614_17;
const PIO2_1T: f64 = 6.077_100_506_506_192_249_32e-11;
const PIO2_2: f64 = 6.077_100_506_303_965_976_60e-11;
const PIO2_2T: f64 = 2.022_266_248_795_950_631_54e-21;
const PIO2_3: f64 = 2.022_266_248_711_166_455_80e-21;
const PIO2_3T: f64 = 8.478_427_660_368_899_569_97e-32;

/// fdlibm's __ieee754_rem_pio2 for |x| up to 2**19 * pi/2: x = n * pi/2 + (y0 + y1).
/// None for larger arguments (fdlibm's multi-precision path is not carried over).
fn rem_pio2(x: f64) -> Option<(i32, f64, f64)> {
    let hx = high_word(x) as i32;
    let ix = (hx as u32) & 0x7fff_ffff;
    if ix <= 0x3fe9_21fb {
        return Some((0, x, 0.0));
    }
    if ix < 0x4002_d97c {
        // |x| < 3pi/4: n is +-1.
        return Some(if hx > 0 {
            let mut z = x - PIO2_1;
            if ix == 0x3ff9_21fb {
                z -= PIO2_2;
                let y0 = z - PIO2_2T;
                (1, y0, (z - y0) - PIO2_2T)
            } else {
                let y0 = z - PIO2_1T;
                (1, y0, (z - y0) - PIO2_1T)
            }
        } else {
            let mut z = x + PIO2_1;
            if ix == 0x3ff9_21fb {
                z += PIO2_2;
                let y0 = z + PIO2_2T;
                (-1, y0, (z - y0) + PIO2_2T)
            } else {
                let y0 = z + PIO2_1T;
                (-1, y0, (z - y0) + PIO2_1T)
            }
        });
    }
    if ix > 0x4139_21fb {
        return None;
    }
    let t = x.abs();
    let n = (t * INVPIO2 + 0.5) as i32;
    let f = f64::from(n);
    let mut r = t - f * PIO2_1;
    let mut w = f * PIO2_1T; // 1st round, good to 85 bits
    let mut y0 = r - w;
    // One round is enough unless x is close to a multiple of pi/2 (fdlibm's table, then the exponent test).
    let quick = (1..32).contains(&n) && ix != NPIO2_HW[(n - 1) as usize];
    if !quick {
        let j = (ix >> 20) as i32;
        let exponent = |v: f64| ((high_word(v) >> 20) & 0x7ff) as i32;
        if j - exponent(y0) > 16 {
            // 2nd iteration, good to 118 bits
            let t = r;
            w = f * PIO2_2;
            r = t - w;
            w = f * PIO2_2T - ((t - r) - w);
            y0 = r - w;
            if j - exponent(y0) > 49 {
                // 3rd iteration, 151 bits
                let t = r;
                w = f * PIO2_3;
                r = t - w;
                w = f * PIO2_3T - ((t - r) - w);
                y0 = r - w;
            }
        }
    }
    let y1 = (r - y0) - w;
    Some(if hx < 0 { (-n, -y0, -y1) } else { (n, y0, y1) })
}

/// fdlibm's sin.
#[must_use]
pub fn sin(x: f64) -> f64 {
    let ix = high_word(x) & 0x7fff_ffff;
    if ix <= 0x3fe9_21fb {
        return kernel_sin(x, 0.0, false);
    }
    if ix >= 0x7ff0_0000 {
        return f64::NAN; // Infinite or NaN
    }
    match rem_pio2(x) {
        Some((n, y0, y1)) => match n & 3 {
            0 => kernel_sin(y0, y1, true),
            1 => kernel_cos(y0, y1),
            2 => -kernel_sin(y0, y1, true),
            _ => -kernel_cos(y0, y1),
        },
        None => x.sin(),
    }
}

/// fdlibm's cos.
#[must_use]
pub fn cos(x: f64) -> f64 {
    let ix = high_word(x) & 0x7fff_ffff;
    if ix <= 0x3fe9_21fb {
        return kernel_cos(x, 0.0);
    }
    if ix >= 0x7ff0_0000 {
        return f64::NAN; // Infinite or NaN
    }
    match rem_pio2(x) {
        Some((n, y0, y1)) => match n & 3 {
            0 => kernel_cos(y0, y1),
            1 => -kernel_sin(y0, y1, true),
            2 => -kernel_cos(y0, y1),
            _ => kernel_sin(y0, y1, true),
        },
        None => x.cos(),
    }
}

/// JavaScript's `Math.max` for two numbers: NaN if either is, and +0 over -0.
#[must_use]
pub fn max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b || (a == b && a.is_sign_positive()) {
        a
    } else {
        b
    }
}

/// JavaScript's `Math.min` for two numbers: NaN if either is, and -0 under +0.
#[must_use]
pub fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b || (a == b && a.is_sign_negative()) {
        a
    } else {
        b
    }
}

/// V8's `Math.hypot` for two numbers: normalised by the larger, Kahan-summed.
#[must_use]
pub fn hypot(a: f64, b: f64) -> f64 {
    let (a, b) = (a.abs(), b.abs());
    let max = if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    };
    if a == f64::INFINITY || b == f64::INFINITY {
        return f64::INFINITY;
    }
    if max.is_nan() {
        return f64::NAN;
    }
    if max == 0.0 {
        return 0.0;
    }
    let mut sum = 0.0;
    let mut compensation = 0.0;
    for value in [a, b] {
        let n = value / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sum.sqrt() * max
}

#[cfg(test)]
mod tests {
    use super::{cos, hypot, max, min, sin};

    #[test]
    fn max_and_min_as_javascript() {
        assert!(max(0.0, -0.0).is_sign_positive() && max(-0.0, 0.0).is_sign_positive());
        assert!(min(0.0, -0.0).is_sign_negative() && min(-0.0, 0.0).is_sign_negative());
        assert!(max(f64::NAN, 1.0).is_nan() && min(1.0, f64::NAN).is_nan());
        assert_eq!((max(2.0, 3.0), min(2.0, 3.0)), (3.0, 2.0));
    }

    #[test]
    fn exact_values() {
        assert_eq!(sin(0.0), 0.0);
        assert_eq!(cos(0.0), 1.0);
        assert!(sin(f64::NAN).is_nan() && cos(f64::INFINITY).is_nan());
        assert_eq!(hypot(3.0, 4.0), 5.0);
        assert_eq!(hypot(-0.0, 0.0), 0.0);
        assert_eq!(hypot(f64::NAN, f64::INFINITY), f64::INFINITY);
        assert!(hypot(f64::NAN, 1.0).is_nan());
    }

    #[test]
    fn within_an_ulp_of_the_platform() {
        for i in 0..20_000 {
            let x = f64::from(i) * 2.399_963_229_728_653 - 7.0;
            for (ours, theirs) in [(sin(x), x.sin()), (cos(x), x.cos())] {
                assert!(
                    (ours - theirs).abs()
                        <= 2.0 * f64::EPSILON * theirs.abs().max(f64::MIN_POSITIVE),
                    "{x}: {ours} vs {theirs}"
                );
            }
        }
    }
}
