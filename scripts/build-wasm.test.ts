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

function buildWasm(): Buffer {
  const result = spawnSync(process.execPath, [join(copy, "scripts", "build-wasm.mjs")], { cwd: copy, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return readFileSync(join(copy, "apps/web/src/wasm/generated/gumply_wasm_smoke_bg.wasm"));
}

describe("build-wasm", () => {
  it("rebuilds a crate whose source changed back to an older mtime (#w7jv4dwx)", { timeout: 300_000 }, () => {
    const crates = join(repo, "crates");
    for (const entry of readdirSync(crates)) if (entry !== "target") cpSync(join(crates, entry), join(copy, "crates", entry), { recursive: true });
    cpSync(join(repo, "rust-toolchain.toml"), join(copy, "rust-toolchain.toml"));
    mkdirSync(join(copy, "scripts"));
    for (const file of ["build-wasm.mjs", "rust-lib.mjs"]) cpSync(join(repo, "scripts", file), join(copy, "scripts", file));

    const lib = join(copy, "crates/gumply-wasm-smoke/src/lib.rs");
    const source = readFileSync(lib, "utf8");
    const { atime, mtime } = statSync(lib);
    const original = buildWasm();

    // A changed crate gives a different module.
    expect(source).toContain("0x0100_0193");
    writeFileSync(lib, source.replace("0x0100_0193", "0x0100_0195"));
    const changed = buildWasm();
    expect(changed.equals(original)).toBe(false);

    // Restored with its old mtime (mv of a backup, cp -p, tar -x): older than cargo's output,
    // so cargo alone would call the crate fresh and the changed module would be stamped as current.
    writeFileSync(lib, source);
    utimesSync(lib, atime, mtime);
    expect(buildWasm().equals(original)).toBe(true);
  });
});
