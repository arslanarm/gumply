//! The native side of the benchmark: `layout-native <graph.bin> <out.bin> [runs]`.
//! graph.bin (little-endian, written by bench/bench.mjs): u32 n, u32 link values, 11 × f64 params,
//! n × f64 x, n × f64 y, then the link values (u32). out.bin: the settled x then y (f64).
use std::time::Instant;

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
}

fn f64_at(bytes: &[u8], at: usize) -> f64 {
    f64::from_le_bytes(bytes[at..at + 8].try_into().unwrap())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let bytes = std::fs::read(&args[1]).expect("graph.bin");
    let runs: usize = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(3);
    let n = u32_at(&bytes, 0) as usize;
    let link_values = u32_at(&bytes, 4) as usize;
    let mut at = 8;
    let params: Vec<f64> = (0..11).map(|i| f64_at(&bytes, at + i * 8)).collect();
    at += 11 * 8;
    let x0: Vec<f64> = (0..n).map(|i| f64_at(&bytes, at + i * 8)).collect();
    at += n * 8;
    let y0: Vec<f64> = (0..n).map(|i| f64_at(&bytes, at + i * 8)).collect();
    at += n * 8;
    let links: Vec<u32> = (0..link_values).map(|i| u32_at(&bytes, at + i * 4)).collect();
    let mut out = Vec::new();
    for run in 0..runs {
        let (mut x, mut y) = (x0.clone(), y0.clone());
        let started = Instant::now();
        let ticks = gumply_layout_spike::run(&mut x, &mut y, &links, gumply_layout_spike::Params::from_slice(&params));
        println!("{{\"run\":{},\"ticks\":{},\"ms\":{:.1}}}", run + 1, ticks, started.elapsed().as_secs_f64() * 1000.0);
        if run == 0 {
            for value in x.iter().chain(y.iter()) {
                out.extend_from_slice(&value.to_le_bytes());
            }
        }
    }
    std::fs::write(&args[2], out).expect("out.bin");
}
