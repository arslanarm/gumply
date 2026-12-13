#!/usr/bin/env node
// Build the Rust crates' WASM and their JS/TS bindings for the web app
// (#w7jv4dwx, docs/engineering.md §5). Runs before the web build, dev server,
// typecheck and unit tests, so a clean checkout needs no manual step beyond
// having rustup (CONTRIBUTING.md).
//
// 1. cargo builds each module crate for wasm32-unknown-unknown (release, --locked),
//    with the toolchain pinned in rust-toolchain.toml.
// 2. The wasm-bindgen CLI of exactly the version Cargo.lock resolves turns it into
//    an ES module + .wasm + .d.ts in apps/web/src/wasm/generated/ (not committed).
//    The CLI is installed once per version into a shared tools cache.
//
// Usage: node scripts/build-wasm.mjs
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cargoCommand, lockedVersion, rustInputsHash, toolsDir, workspaceMembers } from "./rust-lib.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const crates = join(repo, "crates");
const OUT = join(repo, "apps/web/src/wasm/generated");
const TARGET = "wasm32-unknown-unknown";

/** Crates that ship as WASM modules: the crate, and the file name its bindings get. */
const MODULES = [
  { crate: "gumply-wasm-smoke", file: "gumply_wasm_smoke" },
  { crate: "gumply-graph-layout-wasm", file: "gumply_graph_layout_wasm" },
];

const cargo = cargoCommand();
const exe = (name) => (process.platform === "win32" ? `${name}.exe` : name);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: crates, stdio: "inherit", ...options });
  if (result.error?.code === "ENOENT") {
    console.error(`[wasm] ${command} not found. Gumply's build needs Rust: see CONTRIBUTING.md ("Rust").`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[wasm] failed: ${command} ${args.join(" ")}`);
    process.exit(result.status ?? 1);
  }
}

function versionOf(binary) {
  const result = spawnSync(binary, ["--version"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim().split(/\s+/).pop() : null;
}

/** The wasm-bindgen CLI matching the crate Cargo.lock resolves, installed on first use. */
function wasmBindgen() {
  const version = lockedVersion(readFileSync(join(crates, "Cargo.lock"), "utf8"), "wasm-bindgen");
  const root = join(toolsDir(), `wasm-bindgen-${version}`);
  const binary = join(root, "bin", exe("wasm-bindgen"));
  if (versionOf(binary) === version) return binary;
  console.log(`[wasm] installing wasm-bindgen-cli ${version} into ${root} (once per version)…`);
  mkdirSync(root, { recursive: true });
  // No default features: only the `wasm-bindgen` binary is used, and the test
  // runner's TLS stack would need a C compiler.
  run(cargo, ["install", "wasm-bindgen-cli", "--version", `=${version}`, "--locked", "--no-default-features", "--root", root]);
  const installed = versionOf(binary);
  if (installed !== version) {
    console.error(`[wasm] wasm-bindgen CLI is ${installed ?? "missing"}, the crate is ${version}`);
    process.exit(1);
  }
  return binary;
}

/** rustc next to the cargo in use (rustup's proxies live side by side), else PATH. */
function rustcCommand() {
  const sibling = join(dirname(cargo), exe("rustc"));
  return cargo !== "cargo" && existsSync(sibling) ? sibling : "rustc";
}

/** Fail with one clear line if the toolchain has no wasm32 target (rustup adds it from rust-toolchain.toml). */
function requireWasmTarget() {
  const result = spawnSync(rustcCommand(), ["--print", "sysroot"], { cwd: crates, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.error?.code === "ENOENT") {
    console.error(`[wasm] rustc not found. Gumply's build needs Rust: see CONTRIBUTING.md ("Rust").`);
    process.exit(1);
  }
  const sysroot = result.stdout?.trim();
  if (result.status !== 0 || !sysroot || !existsSync(join(sysroot, "lib", "rustlib", TARGET))) {
    console.error(`[wasm] the Rust target ${TARGET} is missing: run \`rustup target add ${TARGET}\` (see CONTRIBUTING.md, "Rust").`);
    process.exit(1);
  }
}

/** The workspace's member crates, by name (cargo metadata). */
function workspaceCrates() {
  const result = spawnSync(cargo, ["metadata", "--no-deps", "--format-version", "1", "--locked"], { cwd: crates, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] });
  if (result.error?.code === "ENOENT") {
    console.error(`[wasm] ${cargo} not found. Gumply's build needs Rust: see CONTRIBUTING.md ("Rust").`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error("[wasm] failed: cargo metadata");
    process.exit(result.status ?? 1);
  }
  return workspaceMembers(JSON.parse(result.stdout));
}

// Up to date: same inputs as the last successful build, and every output there.
const STAMP = join(OUT, ".inputs-sha256");
const inputs = rustInputsHash(repo, [join(repo, "rust-toolchain.toml"), fileURLToPath(import.meta.url)]);
const outputs = MODULES.flatMap((module) => [`${module.file}.js`, `${module.file}.d.ts`, `${module.file}_bg.wasm`]);
if (existsSync(STAMP) && readFileSync(STAMP, "utf8") === inputs && outputs.every((file) => existsSync(join(OUT, file)))) {
  console.log("[wasm] up to date");
  process.exit(0);
}

requireWasmTarget();
const bindgen = wasmBindgen();
const targetDir = join(crates, "target");
const staging = `${OUT}.tmp-${process.pid}`;
rmSync(staging, { recursive: true, force: true });
// The inputs changed, but cargo judges freshness by mtime: a source put back with an
// older mtime (a restored backup, cp -p, tar -x) looks older than the last output, and
// the stale module would be stamped as current. Cleaning the workspace's own crates
// (every member: a module's core crate too) makes cargo compile them again; the
// registry dependencies stay cached.
run(cargo, ["clean", "--release", "--target", TARGET, ...workspaceCrates().flatMap((name) => ["-p", name])]);
for (const module of MODULES) {
  run(cargo, ["build", "--release", "--locked", "--target", TARGET, "-p", module.crate]);
  const wasm = join(targetDir, TARGET, "release", `${module.file}.wasm`);
  if (!existsSync(wasm)) {
    console.error(`[wasm] cargo produced no ${wasm}`);
    process.exit(1);
  }
  run(bindgen, ["--target", "web", "--out-dir", staging, "--out-name", module.file, wasm]);
}
// Swap the whole folder in at the end, so a failed build never leaves half a set;
// the stamp is written last, so only a complete set counts as up to date.
writeFileSync(join(staging, ".inputs-sha256.tmp"), inputs);
rmSync(OUT, { recursive: true, force: true });
renameSync(staging, OUT);
renameSync(join(OUT, ".inputs-sha256.tmp"), STAMP);
console.log(`[wasm] built ${MODULES.map((module) => module.crate).join(", ")} → ${OUT.slice(repo.length + 1)}`);
