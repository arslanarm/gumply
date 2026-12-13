//! Phase 0 of the Rust plan (#w7jv4dwx): one small, real function that every
//! build turns into WASM, so the web and desktop builds, the Node tests and the
//! browser tests all prove the Rust → WASM → TypeScript path before any port.
//!
//! The function is FNV-1a (32-bit): a byte slice goes in, a number comes out,
//! and the answers are known on both sides.

use wasm_bindgen::prelude::*;

const FNV_OFFSET: u32 = 0x811c_9dc5;
const FNV_PRIME: u32 = 0x0100_0193;

/// The 32-bit FNV-1a hash of `bytes`.
#[wasm_bindgen]
#[must_use]
pub fn fnv1a32(bytes: &[u8]) -> u32 {
    bytes.iter().fold(FNV_OFFSET, |hash, &byte| {
        (hash ^ u32::from(byte)).wrapping_mul(FNV_PRIME)
    })
}

#[cfg(test)]
mod tests {
    use super::fnv1a32;

    #[test]
    fn matches_the_published_fnv1a_vectors() {
        assert_eq!(fnv1a32(b""), 0x811c_9dc5);
        assert_eq!(fnv1a32(b"a"), 0xe40c_292c);
        assert_eq!(fnv1a32(b"foobar"), 0xbf9c_f968);
    }

    #[test]
    fn hashes_every_byte_value() {
        let all: Vec<u8> = (0..=255).collect();
        assert_ne!(fnv1a32(&all), fnv1a32(&all[1..]));
    }
}
