import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

// The copy lives under crates/target (git-ignored) so cargo finds the same config
// files it does for the real build (a linker set above the checkout, say).
const scratchRoot = join(repo, "crates", "target", "build-wasm-test");
mkdirSync(scratchRoot, { recursive: true });
const copy = mkdtempSync(join(scratchRoot, "repo-"));

afterAll(() => rmSync(copy, { recursive: true, force: true }));

const MODULE = "apps/web/src/wasm/generated/gumply_graph_layout_wasm_bg.wasm";

function buildWasm(): Buffer {
  const result = spawnSync(process.execPath, [join(copy, "scripts", "build-wasm.mjs")], { cwd: copy, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return readFileSync(join(copy, MODULE));
}

describe("build-wasm", () => {
  it("rebuilds a crate whose source changed back to an older mtime, the module's own or a crate it uses (#w7jv4dwx, #tjyfch6t)", { timeout: 300_000 }, () => {
    const crates = join(repo, "crates");
    for (const entry of readdirSync(crates)) if (entry !== "target") cpSync(join(crates, entry), join(copy, "crates", entry), { recursive: true });
    cpSync(join(repo, "rust-toolchain.toml"), join(copy, "rust-toolchain.toml"));
    mkdirSync(join(copy, "scripts"));
    for (const file of ["build-wasm.mjs", "rust-lib.mjs"]) cpSync(join(repo, "scripts", file), join(copy, "scripts", file));
    const original = buildWasm();

    // The module crate (the WASM wrapper) and the workspace crate it wraps (the layout core).
    for (const [file, from, to] of [
      ["crates/gumply-graph-layout-wasm/src/lib.rs", "unwrap_or(0.0)", "unwrap_or(1.0)"],
      ["crates/gumply-graph-layout/src/lib.rs", "D3Random(1)", "D3Random(2)"],
    ] as const) {
      const lib = join(copy, file);
      const source = readFileSync(lib, "utf8");
      const { atime, mtime } = statSync(lib);

      // A changed crate gives a different module.
      expect(source).toContain(from);
      writeFileSync(lib, source.replaceAll(from, to));
      expect(buildWasm().equals(original), file).toBe(false);

      // Restored with its old mtime (mv of a backup, cp -p, tar -x): older than cargo's output,
      // so cargo alone would call the crate fresh and the changed module would be stamped as current.
      writeFileSync(lib, source);
      utimesSync(lib, atime, mtime);
      expect(buildWasm().equals(original), file).toBe(true);
    }
  });
});
