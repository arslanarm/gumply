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
//! `sin`, `cos` and the argument reduction are ported from fdlibm 5.3
//! (`s_sin.c`, `s_cos.c`, `k_sin.c`, `k_cos.c`, `e_rem_pio2.c`, `k_rem_pio2.c`),
//! following V8's port of the same files (`src/base/ieee754.cc`). Their notice:
//!
//! ====================================================
//! Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
//!
//! Developed at SunPro, a Sun Microsystems, Inc. business.
//! Permission to use, copy, modify, and distribute this
//! software is freely granted, provided that this notice
//! is preserved.
//! ====================================================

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

/// fdlibm's __ieee754_rem_pio2: x = n * pi/2 + (y0 + y1), |y0 + y1| <= pi/4.
fn rem_pio2(x: f64) -> (i32, f64, f64) {
    let hx = high_word(x) as i32;
    let ix = (hx as u32) & 0x7fff_ffff;
    if ix <= 0x3fe9_21fb {
        return (0, x, 0.0);
    }
    if ix < 0x4002_d97c {
        // |x| < 3pi/4: n is +-1.
        return if hx > 0 {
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
        };
    }
    if ix > 0x4139_21fb {
        return rem_pio2_large(x, hx, ix);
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
    if hx < 0 { (-n, -y0, -y1) } else { (n, y0, y1) }
}

/// fdlibm's __ieee754_rem_pio2 for |x| > 2**19 * pi/2 (finite): x in three 24-bit pieces,
/// reduced by __kernel_rem_pio2 against 2/pi's bits.
fn rem_pio2_large(x: f64, hx: i32, ix: u32) -> (i32, f64, f64) {
    // z = scalbn(|x|, ilogb(x) - 23)
    let e0 = (ix >> 20) as i32 - 1046;
    let low = x.to_bits() & 0xffff_ffff;
    let mut z = f64::from_bits((u64::from(ix.wrapping_sub((e0 << 20) as u32)) << 32) | low);
    let mut tx = [0.0; 3];
    for piece in tx.iter_mut().take(2) {
        *piece = f64::from(z as i32);
        z = (z - *piece) * TWO24;
    }
    tx[2] = z;
    let mut nx = 3;
    while nx > 1 && tx[nx - 1] == 0.0 {
        nx -= 1;
    }
    let (n, y0, y1) = kernel_rem_pio2(&tx[..nx], e0);
    if hx < 0 { (-n, -y0, -y1) } else { (n, y0, y1) }
}

const TWO24: f64 = 16_777_216.0;
const TWON24: f64 = 5.960_464_477_539_062_5e-8;

/// 2/pi in 24-bit pieces (fdlibm's `ipio2`, the first 66): the binary digits of 2/pi.
const IPIO2: [i32; 66] = [
    0xA2F983, 0x6E4E44, 0x1529FC, 0x2757D1, 0xF534DD, 0xC0DB62, 0x95993C, 0x439041, 0xFE5163,
    0xABDEBB, 0xC561B7, 0x246E3A, 0x424DD2, 0xE00649, 0x2EEA09, 0xD1921C, 0xFE1DEB, 0x1CB129,
    0xA73EE8, 0x8235F5, 0x2EBB44, 0x84E99C, 0x7026B4, 0x5F7E41, 0x3991D6, 0x398353, 0x39F49C,
    0x845F8B, 0xBDF928, 0x3B1FF8, 0x97FFDE, 0x05980F, 0xEF2F11, 0x8B5A0A, 0x6D1F6D, 0x367ECF,
    0x27CB09, 0xB74F46, 0x3F669E, 0x5FEA2D, 0x7527BA, 0xC7EBE5, 0xF17B3D, 0x0739F7, 0x8A5292,
    0xEA6BFB, 0x5FB11F, 0x8D5D08, 0x560330, 0x46FC7B, 0x6BABF0, 0xCFBC20, 0x9AF436, 0x1DA9E3,
    0x91615E, 0xE61B08, 0x659985, 0x5F14A0, 0x68408D, 0xFFD880, 0x4D7327, 0x310606, 0x1556CA,
    0x73A8C9, 0x60E27B, 0xC08C6B,
];

/// pi/2 in 24-bit pieces (fdlibm's `PIo2`; each has a zero low word).
const PIO2: [f64; 8] = [
    f64::from_bits(0x3FF9_21FB_4000_0000),
    f64::from_bits(0x3E74_442D_0000_0000),
    f64::from_bits(0x3CF8_4698_8000_0000),
    f64::from_bits(0x3B78_CC51_6000_0000),
    f64::from_bits(0x39F0_1B83_8000_0000),
    f64::from_bits(0x387A_2520_4000_0000),
    f64::from_bits(0x36E3_8222_8000_0000),
    f64::from_bits(0x3569_F31D_0000_0000),
];

/// x * 2**n, exactly (as fdlibm's scalbn, for the normal range this reduction stays in).
fn scalbn(x: f64, n: i32) -> f64 {
    let mut y = x;
    let mut n = n;
    if n > 1023 {
        y *= f64::from_bits(0x7FE0_0000_0000_0000); // 2**1023
        n -= 1023;
        if n > 1023 {
            y *= f64::from_bits(0x7FE0_0000_0000_0000);
            n = (n - 1023).min(1023);
        }
    } else if n < -1022 {
        y *= f64::from_bits(0x0010_0000_0000_0000) * 9_007_199_254_740_992.0; // 2**-1022 * 2**53
        n += 1022 - 53;
        if n < -1022 {
            y *= f64::from_bits(0x0010_0000_0000_0000) * 9_007_199_254_740_992.0;
            n = (n + 1022 - 53).max(-1022);
        }
    }
    y * f64::from_bits(((0x3ff + n) as u64) << 52)
}

/// fdlibm's __kernel_rem_pio2 with prec 2 (53-bit results, as sin and cos use):
/// x (in 24-bit pieces, scaled by 2**-e0) = n * pi/2 + (y0 + y1).
fn kernel_rem_pio2(x: &[f64], e0: i32) -> (i32, f64, f64) {
    const JK: usize = 4; // init_jk[2]
    const JP: usize = JK;
    let jx = x.len() - 1;
    let jv = ((e0 - 3) / 24).max(0);
    let mut q0 = e0 - 24 * (jv + 1);
    let jv = jv as usize;

    // f[0..=jx+jk] = ipio2[jv-jx ..]
    let mut f = [0.0f64; 20];
    let m = jx + JK;
    for (i, slot) in f.iter_mut().enumerate().take(m + 1) {
        let j = jv as isize - jx as isize + i as isize;
        *slot = if j < 0 {
            0.0
        } else {
            f64::from(IPIO2[j as usize])
        };
    }
    let mut q = [0.0f64; 20];
    for i in 0..=JK {
        let mut fw = 0.0;
        for j in 0..=jx {
            fw += x[j] * f[jx + i - j];
        }
        q[i] = fw;
    }

    let mut jz = JK;
    let mut iq = [0i32; 20];
    let mut fq = [0.0f64; 20];
    let (mut z, mut n, mut ih);
    loop {
        // distill q[] into iq[] reversingly
        z = q[jz];
        let mut i = 0;
        let mut j = jz;
        while j > 0 {
            let fw = f64::from((TWON24 * z) as i32);
            iq[i] = (z - TWO24 * fw) as i32;
            z = q[j - 1] + fw;
            i += 1;
            j -= 1;
        }
        // compute n
        z = scalbn(z, q0);
        z -= 8.0 * (z * 0.125).floor();
        n = z as i32;
        z -= f64::from(n);
        ih = 0;
        if q0 > 0 {
            let i = iq[jz - 1] >> (24 - q0);
            n += i;
            iq[jz - 1] -= i << (24 - q0);
            ih = iq[jz - 1] >> (23 - q0);
        } else if q0 == 0 {
            ih = iq[jz - 1] >> 23;
        } else if z >= 0.5 {
            ih = 2;
        }
        if ih > 0 {
            // q > 0.5
            n += 1;
            let mut carry = 0;
            for value in iq.iter_mut().take(jz) {
                let j = *value;
                if carry == 0 {
                    if j != 0 {
                        carry = 1;
                        *value = 0x0100_0000 - j;
                    }
                } else {
                    *value = 0x00ff_ffff - j;
                }
            }
            if q0 > 0 {
                // rare case: chance is 1 in 12
                match q0 {
                    1 => iq[jz - 1] &= 0x007f_ffff,
                    2 => iq[jz - 1] &= 0x003f_ffff,
                    _ => {}
                }
            }
            if ih == 2 {
                z = 1.0 - z;
                if carry != 0 {
                    z -= scalbn(1.0, q0);
                }
            }
        }
        // check if recomputation is needed
        if z == 0.0 {
            let mut j = 0;
            for value in iq.iter().take(jz).skip(JK) {
                j |= *value;
            }
            if j == 0 {
                let mut k = 1;
                while k <= JK && iq[JK - k] == 0 {
                    k += 1; // k = no. of terms needed
                }
                for i in jz + 1..=jz + k {
                    f[jx + i] = f64::from(IPIO2[jv + i]);
                    let mut fw = 0.0;
                    for j in 0..=jx {
                        fw += x[j] * f[jx + i - j];
                    }
                    q[i] = fw;
                }
                jz += k;
                continue;
            }
        }
        break;
    }

    // chop off zero terms
    if z == 0.0 {
        jz -= 1;
        q0 -= 24;
        while iq[jz] == 0 {
            jz -= 1;
            q0 -= 24;
        }
    } else {
        // break z into 24-bit pieces if necessary
        z = scalbn(z, -q0);
        if z >= TWO24 {
            let fw = f64::from((TWON24 * z) as i32);
            iq[jz] = (z - TWO24 * fw) as i32;
            jz += 1;
            q0 += 24;
            iq[jz] = fw as i32;
        } else {
            iq[jz] = z as i32;
        }
    }

    // convert the integer "bit" chunks to floating-point values
    let mut fw = scalbn(1.0, q0);
    for i in (0..=jz).rev() {
        q[i] = fw * f64::from(iq[i]);
        fw *= TWON24;
    }
    // fq = PIo2[0..=jp] * q[jz..=0]
    for i in (0..=jz).rev() {
        let mut fw = 0.0;
        let mut k = 0;
        while k <= JP && k <= jz - i {
            fw += PIO2[k] * q[i + k];
            k += 1;
        }
        fq[jz - i] = fw;
    }
    // compress fq[] into y[] (prec 2)
    let mut fw = 0.0;
    for i in (0..=jz).rev() {
        fw += fq[i];
    }
    let y0 = if ih == 0 { fw } else { -fw };
    let mut fw = fq[0] - fw;
    for value in fq.iter().take(jz + 1).skip(1) {
        fw += *value;
    }
    let y1 = if ih == 0 { fw } else { -fw };
    (n & 7, y0, y1)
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
    let (n, y0, y1) = rem_pio2(x);
    match n & 3 {
        0 => kernel_sin(y0, y1, true),
        1 => kernel_cos(y0, y1),
        2 => -kernel_sin(y0, y1, true),
        _ => -kernel_cos(y0, y1),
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
    let (n, y0, y1) = rem_pio2(x);
    match n & 3 {
        0 => kernel_cos(y0, y1),
        1 => -kernel_sin(y0, y1, true),
        2 => -kernel_cos(y0, y1),
        _ => kernel_sin(y0, y1, true),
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
#[expect(clippy::unreadable_literal, reason = "generated vectors")]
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

    /// From `node scripts/fdlibm-vectors.mjs` (V8's Math.sin and Math.cos): regenerate it if the inputs change.
    // node v22.23.5: V8's Math.sin / Math.cos
    const EDGE: [(u64, u64, u64); 38] = [
        (0x0000000000000000, 0x0000000000000000, 0x3ff0000000000000),
        (0x8000000000000000, 0x8000000000000000, 0x3ff0000000000000),
        (0x0000000000000001, 0x0000000000000001, 0x3ff0000000000000),
        (0x8000000000000001, 0x8000000000000001, 0x3ff0000000000000),
        (0x000fffffffffffff, 0x000fffffffffffff, 0x3ff0000000000000),
        (0x0010000000000000, 0x0010000000000000, 0x3ff0000000000000),
        (0x3e3fffffffffffff, 0x3e3fffffffffffff, 0x3ff0000000000000),
        (0x3e40000000000000, 0x3e40000000000000, 0x3ff0000000000000),
        (0xbe40000000000000, 0xbe40000000000000, 0x3ff0000000000000),
        (0x3fd3333333333332, 0x3fd2e9cd95baba32, 0x3fee921dd42f09bb),
        (0x3fd3333333333334, 0x3fd2e9cd95baba34, 0x3fee921dd42f09ba),
        (0x3fe8ffffffffffff, 0x3fe6888a4e134b2e, 0x3fe6b898fa9efb5e),
        (0x3fe9000000000001, 0x3fe6888a4e134b2f, 0x3fe6b898fa9efb5c),
        (0x3fe921fb54442d18, 0x3fe6a09e667f3bcc, 0x3fe6a09e667f3bcd),
        (0x3fe921fb54442d19, 0x3fe6a09e667f3bcd, 0x3fe6a09e667f3bcc),
        (0xbfe921fb54442d18, 0xbfe6a09e667f3bcc, 0x3fe6a09e667f3bcd),
        (0x4002d97c7f3321d2, 0x3fe6a09e667f3bcd, 0xbfe6a09e667f3bcc),
        (0x4002d97c7f3321d3, 0x3fe6a09e667f3bca, 0xbfe6a09e667f3bcf),
        (0x3ff921fb54442d18, 0x3ff0000000000000, 0x3c91a62633145c07),
        (0x3ff921fb54442d19, 0x3ff0000000000000, 0xbca72cece675d1fd),
        (0x3ff921fb54442d17, 0x3ff0000000000000, 0x3cb469898cc51702),
        (0x400921fb54442d18, 0x3ca1a62633145c07, 0xbff0000000000000),
        (0x4012d97c7f3321d2, 0xbff0000000000000, 0xbcaa79394c9e8a0a),
        (0x401921fb54442d18, 0xbcb1a62633145c07, 0x3ff0000000000000),
        (0x404858eb79a20baf, 0xbff0000000000000, 0xbcf08c7a80bddc93),
        (0x404921fb54442d18, 0xbce1a62633145c07, 0x3ff0000000000000),
        (0x4049eb0b2ee64e81, 0x3ff0000000000000, 0x3cb19abb2567f739),
        (0x40988b2f704a9409, 0xbd469e20a6f0f0ef, 0x3ff0000000000000),
        (0x412921fb54442d18, 0xbdc1a62633145c07, 0x3ff0000000000000),
        (0x413921fb54442d18, 0xbdd1a62633145c07, 0x3ff0000000000000),
        (0x413921fc00000000, 0x3fe3e479a61836eb, 0x3fe910d18d26c0d4),
        (0x4415af1d78b58c40, 0xbfe4a5e605fd6450, 0x3fe872720fc60d3d),
        (0xc415af1d78b58c40, 0x3fe4a5e605fd6450, 0x3fe872720fc60d3d),
        (0x7fefffffffffffff, 0x3f7452fc98b34e97, 0xbfefffe62ecfab75),
        (0xffefffffffffffff, 0xbf7452fc98b34e97, 0xbfefffe62ecfab75),
        (0x7ff0000000000000, 0x7ff8000000000000, 0x7ff8000000000000),
        (0xfff0000000000000, 0x7ff8000000000000, 0x7ff8000000000000),
        (0x7ff8000000000000, 0x7ff8000000000000, 0x7ff8000000000000),
    ];
    const SEEDED_COUNT: usize = 200000;
    const SEEDED_HASH: u64 = 0xe5515c63c3e6c1ea;

    /// One NaN: engines may give any NaN's bits.
    fn bits(value: f64) -> u64 {
        if value.is_nan() {
            0x7ff8_0000_0000_0000
        } else {
            value.to_bits()
        }
    }

    /// The generator of scripts/fdlibm-inputs.mjs, in Rust: the same values in the same order.
    fn seeded_inputs(count: usize) -> Vec<f64> {
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let two = |n: i32| 2.0_f64.powi(n);
        (0..count)
            .map(|_| {
                let kind = next() % 5;
                let r = next();
                match kind {
                    0 => f64::from_bits(r),
                    1 => ((r >> 11) as f64 / two(53)) * two(21) - two(20),
                    2 => ((r >> 11) as f64 / two(53)) * 16.0 - 8.0,
                    3 => {
                        let k = (r % (1 << 20)) as f64;
                        let nudge = ((r >> 20) % 9) as i64 - 4;
                        let base = k * std::f64::consts::FRAC_PI_2;
                        if base == 0.0 {
                            0.0
                        } else {
                            f64::from_bits((base.to_bits() as i64 + nudge) as u64)
                        }
                    }
                    _ => {
                        let exponent = 1043 + ((r >> 52) % 1004);
                        f64::from_bits(((r >> 63) << 63) | (exponent << 52) | (r & ((1 << 52) - 1)))
                    }
                }
            })
            .collect()
    }

    fn fnv1a64(values: impl IntoIterator<Item = u64>) -> u64 {
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        for value in values {
            for byte in value.to_le_bytes() {
                hash ^= u64::from(byte);
                hash = hash.wrapping_mul(0x0100_0000_01b3);
            }
        }
        hash
    }

    #[test]
    fn the_edge_cases_are_v8s_bit_for_bit() {
        for (input, want_sin, want_cos) in EDGE {
            let x = f64::from_bits(input);
            assert_eq!(bits(sin(x)), want_sin, "sin({input:#018x})");
            assert_eq!(bits(cos(x)), want_cos, "cos({input:#018x})");
        }
    }

    #[test]
    fn a_large_seeded_set_is_v8s_bit_for_bit() {
        let inputs = seeded_inputs(SEEDED_COUNT);
        let hash = fnv1a64(
            inputs
                .iter()
                .flat_map(|&x| [bits(x), bits(sin(x)), bits(cos(x))]),
        );
        assert_eq!(
            hash, SEEDED_HASH,
            "apps/web/test/graph-layout-math.test.ts names the values that differ"
        );
    }
}
