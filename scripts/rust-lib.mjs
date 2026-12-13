// Shared, testable parts of the Rust build (#w7jv4dwx): finding cargo, the
// wasm-bindgen version Cargo.lock resolves, where tools are cached, and which
// crates end up inside the shipped WASM (for THIRD_PARTY_NOTICES.md).
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";

const exe = (name) => (process.platform === "win32" ? `${name}.exe` : name);

/** cargo: `$CARGO`, else rustup's default place if it isn't on PATH, else plain `cargo` (PATH). */
export function cargoCommand(env = process.env, home = homedir()) {
  if (env.CARGO) return env.CARGO;
  const rustup = join(env.CARGO_HOME ?? join(home, ".cargo"), "bin", exe("cargo"));
  return existsSync(rustup) ? rustup : "cargo";
}

/** Where build tools (the wasm-bindgen CLI) are installed once per version, shared by every checkout. */
export function toolsDir(env = process.env, home = homedir()) {
  return env.GUMPLY_TOOLS_DIR ?? join(env.XDG_CACHE_HOME ?? join(home, ".cache"), "gumply", "tools");
}

/**
 * A hash of everything the WASM build reads: every file under `crates/`
 * except cargo's `target/`, plus `extra` files (the toolchain file, the build
 * script). Same hash → the generated bindings are still current.
 */
export function rustInputsHash(repo, extra = []) {
  const crates = join(repo, "crates");
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!(dir === crates && entry.name === "target")) walk(path);
      } else if (entry.isFile()) files.push(path);
    }
  };
  walk(crates);
  files.push(...extra);
  const hash = createHash("sha256");
  for (const file of files.map((path) => [relative(repo, path).replace(/\\/g, "/"), path]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    hash.update(`${file[0]}\0`);
    hash.update(readFileSync(file[1]));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** The version of `name` in a Cargo.lock; throws if the lock has none or several. */
export function lockedVersion(lockText, name) {
  const versions = [];
  for (const block of String(lockText).split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const pkg = /^name = "([^"]+)"$/m.exec(block)?.[1];
    const version = /^version = "([^"]+)"$/m.exec(block)?.[1];
    if (pkg === name && version) versions.push(version);
  }
  if (versions.length !== 1) throw new Error(`Cargo.lock has ${versions.length} versions of ${name}; expected exactly 1`);
  return versions[0];
}

/**
 * The third-party crates linked into the shipped WASM, from `cargo metadata`:
 * every normal (non-dev, non-build) dependency reachable from a workspace
 * member that builds a `cdylib`. Proc-macros run in the compiler and are not
 * shipped, so neither they nor what only they use are listed. Workspace
 * members are Gumply's own code.
 *
 * Returns [{ name, version, license, dir }] sorted by name.
 */
export function shippedCrates(metadata) {
  const byId = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const members = new Set(metadata.workspace_members);
  const isProcMacro = (pkg) => pkg.targets.some((target) => target.kind.includes("proc-macro"));
  const roots = [...members].filter((id) => byId.get(id)?.targets.some((target) => target.kind.includes("cdylib")));

  const seen = new Set();
  const stack = [...roots];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dep of nodes.get(id)?.deps ?? []) {
      if (!dep.dep_kinds.some((kind) => kind.kind === null)) continue;
      const pkg = byId.get(dep.pkg);
      if (!pkg || isProcMacro(pkg)) continue;
      stack.push(dep.pkg);
    }
  }
  return [...seen]
    .filter((id) => !members.has(id))
    .map((id) => byId.get(id))
    .map((pkg) => ({
      name: pkg.name,
      version: pkg.version,
      license: pkg.license ?? null,
      authors: (pkg.authors ?? []).map((author) => author.replace(/\s*<[^>]*>/, "").trim()).filter(Boolean),
      repository: pkg.repository ?? "",
      dir: pkg.manifest_path.replace(/[\\/]Cargo\.toml$/, ""),
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** The names of the workspace's own crates, from `cargo metadata`, sorted. */
export function workspaceMembers(metadata) {
  const members = new Set(metadata.workspace_members);
  return metadata.packages.filter((pkg) => members.has(pkg.id)).map((pkg) => pkg.name).sort();
}
