import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs helper without types
import * as rust from "./rust-lib.mjs";
// @ts-expect-error -- plain .mjs helper without types
import * as notices from "./notices-lib.mjs";

/** A `cargo metadata` shape: an app crate (cdylib) and its dependency graph. */
function metadata() {
  const pkg = (name: string, license: string | null, kinds: string[] = ["lib"]) => ({
    id: `registry+${name}#1.0.0`,
    name,
    version: "1.0.0",
    license,
    authors: [`${name} author <a@example.test>`],
    repository: `https://example.test/${name}`,
    manifest_path: `/registry/${name}-1.0.0/Cargo.toml`,
    targets: [{ kind: kinds }],
  });
  const app = { ...pkg("app", "MIT", ["cdylib", "rlib"]), id: "path+file:///repo/crates/app#0.0.0" };
  const tool = { ...pkg("tool", "MIT"), id: "path+file:///repo/crates/tool#0.0.0" };
  const packages = [
    app,
    tool,
    pkg("runtime", "MIT OR Apache-2.0"),
    pkg("runtime-dep", "MIT"),
    pkg("macro", "MIT", ["proc-macro"]),
    pkg("macro-only", "GPL-3.0"),
    pkg("build-only", "GPL-3.0"),
    pkg("dev-only", "GPL-3.0"),
    pkg("tool-dep", "GPL-3.0"),
  ];
  const id = (name: string) => packages.find((item) => item.name === name)!.id;
  const dep = (name: string, kind: string | null) => ({ pkg: id(name), dep_kinds: [{ kind, target: null }] });
  return {
    packages,
    workspace_members: [app.id, tool.id],
    resolve: {
      nodes: [
        { id: app.id, deps: [dep("runtime", null), dep("macro", null), dep("build-only", "build"), dep("dev-only", "dev")] },
        { id: tool.id, deps: [dep("tool-dep", null)] },
        { id: id("runtime"), deps: [dep("runtime-dep", null)] },
        { id: id("macro"), deps: [dep("macro-only", null)] },
      ],
    },
  };
}

describe("Rust build helpers (#w7jv4dwx)", () => {
  it("lists only what is linked into a shipped WASM module", () => {
    const crates = rust.shippedCrates(metadata());
    expect(crates.map((item: { name: string }) => item.name)).toEqual(["runtime", "runtime-dep"]);
    expect(crates[0]).toMatchObject({
      version: "1.0.0",
      license: "MIT OR Apache-2.0",
      authors: ["runtime author"],
      dir: "/registry/runtime-1.0.0",
    });
  });

  it("names the workspace's own crates, the ones a rebuild cleans, and no dependency (#tjyfch6t)", () => {
    expect(rust.workspaceMembers(metadata())).toEqual(["app", "tool"]);
  });

  it("a shipped crate with a licence we don't allow fails the notices check", () => {
    const data = metadata();
    data.packages.find((item) => item.name === "runtime-dep")!.license = "GPL-3.0";
    const crates = rust.shippedCrates(data).map((item: object) => ({ ...item, usedBy: ["web"] }));
    expect(notices.disallowed(crates).map((item: { name: string }) => item.name)).toEqual(["runtime-dep"]);
  });

  it("reads the one locked version of a crate", () => {
    const lock = [
      "version = 4",
      "",
      "[[package]]",
      'name = "wasm-bindgen"',
      'version = "0.2.130"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      "",
      "[[package]]",
      'name = "wasm-bindgen-shared"',
      'version = "0.2.130"',
      "",
    ].join("\n");
    expect(rust.lockedVersion(lock, "wasm-bindgen")).toBe("0.2.130");
    expect(() => rust.lockedVersion(lock, "serde")).toThrow(/0 versions of serde/);
    expect(() => rust.lockedVersion(`${lock}\n[[package]]\nname = "wasm-bindgen"\nversion = "0.2.99"\n`, "wasm-bindgen")).toThrow(/2 versions/);
  });

  it("finds cargo: $CARGO, then rustup's place, then PATH", () => {
    const home = mkdtempSync(join(tmpdir(), "gumply-rust-lib-"));
    try {
      const exe = process.platform === "win32" ? "cargo.exe" : "cargo";
      expect(rust.cargoCommand({ CARGO: "/opt/cargo" }, home)).toBe("/opt/cargo");
      expect(rust.cargoCommand({}, home)).toBe("cargo");
      mkdirSync(join(home, ".cargo", "bin"), { recursive: true });
      writeFileSync(join(home, ".cargo", "bin", exe), "");
      expect(rust.cargoCommand({}, home)).toBe(join(home, ".cargo", "bin", exe));
      expect(rust.cargoCommand({ CARGO_HOME: join(home, "elsewhere") }, home)).toBe("cargo");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("the inputs hash changes with crate sources and extra files, never with target/", () => {
    const repo = mkdtempSync(join(tmpdir(), "gumply-rust-inputs-"));
    try {
      mkdirSync(join(repo, "crates", "a", "src"), { recursive: true });
      mkdirSync(join(repo, "crates", "target", "release"), { recursive: true });
      writeFileSync(join(repo, "crates", "Cargo.lock"), "lock");
      writeFileSync(join(repo, "crates", "a", "src", "lib.rs"), "fn a() {}");
      writeFileSync(join(repo, "toolchain.toml"), "1.0");
      const extra = [join(repo, "toolchain.toml")];
      const first = rust.rustInputsHash(repo, extra);

      writeFileSync(join(repo, "crates", "target", "release", "out.wasm"), "build output");
      expect(rust.rustInputsHash(repo, extra)).toBe(first);

      writeFileSync(join(repo, "crates", "a", "src", "lib.rs"), "fn a() { }");
      const edited = rust.rustInputsHash(repo, extra);
      expect(edited).not.toBe(first);

      writeFileSync(join(repo, "crates", "Cargo.lock"), "lock 2");
      expect(rust.rustInputsHash(repo, extra)).not.toBe(edited);
      writeFileSync(join(repo, "crates", "Cargo.lock"), "lock");
      expect(rust.rustInputsHash(repo, extra)).toBe(edited);

      writeFileSync(join(repo, "toolchain.toml"), "2.0");
      expect(rust.rustInputsHash(repo, extra)).not.toBe(edited);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("keeps tools in one cache shared by every checkout", () => {
    expect(rust.toolsDir({ GUMPLY_TOOLS_DIR: "/t" }, "/home/u")).toBe("/t");
    expect(rust.toolsDir({ XDG_CACHE_HOME: "/c" }, "/home/u")).toBe(join("/c", "gumply", "tools"));
    expect(rust.toolsDir({}, "/home/u")).toBe(join("/home/u", ".cache", "gumply", "tools"));
  });
});
