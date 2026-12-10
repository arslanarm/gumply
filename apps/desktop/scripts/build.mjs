// Build the desktop app: bundle the main process (server + core included) with
// esbuild into dist/main.mjs and copy the built web app to dist/web.
// Usage: node scripts/build.mjs   (from apps/desktop, or via npm scripts)
import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "..");
const repo = join(desktop, "..", "..");
const dist = join(desktop, "dist");
const require = createRequire(import.meta.url);

// npm may skip install scripts until approved; make sure Electron's binary is there.
try {
  require("electron");
} catch {
  console.log("[desktop] fetching the Electron binary…");
  execSync("node install.js", { cwd: dirname(require.resolve("electron/package.json")), stdio: "inherit" });
}

if (process.env.GUMPLY_DESKTOP_SKIP_WEB !== "1") {
  // The web app (and the sync engine it bundles) imports @gumply/sync-crypto
  // through its package entry, so its dist has to exist on a clean checkout.
  console.log("[desktop] building sync-crypto…");
  execSync("npm run build -w @gumply/sync-crypto", { cwd: repo, stdio: "inherit" });
  console.log("[desktop] building the web app…");
  execSync("npm run build -w @gumply/web", { cwd: repo, stdio: "inherit" });
}
if (!existsSync(join(repo, "apps/web/dist/index.html"))) throw new Error("apps/web/dist is missing");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// Resolve `@gumply/sync-engine` and its subpaths to package sources. The engine
// shims import named subpaths (e.g. `@gumply/sync-engine/loop`); a plain alias
// would rewrite the prefix and leave a bad path. A clean CI checkout has no
// packages/*/dist, so this must point at `src`.
const syncEngineSource = {
  name: "gumply-sync-engine-source",
  setup(build) {
    build.onResolve({ filter: /^@gumply\/sync-engine(\/.*)?$/ }, (args) => {
      const sub = args.path === "@gumply/sync-engine" ? "index" : args.path.slice("@gumply/sync-engine/".length);
      return { path: join(repo, "packages/sync-engine/src", `${sub}.ts`) };
    });
  },
};

await build({
  entryPoints: [join(desktop, "src/main.ts")],
  outfile: join(dist, "main.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["electron"],
  // spec/auto-update §8: CI's update tests build with GUMPLY_BUILD_TEST_FEED=1,
  // which keeps the `TEST_FEED:` block (GUMPLY_UPDATE_FEED points the app at a
  // 127.0.0.1 feed). Every other build drops it (the inspector checks).
  ...(process.env.GUMPLY_BUILD_TEST_FEED === "1" ? {} : { dropLabels: ["TEST_FEED"] }),
  // A map file for local debugging, but no `sourceMappingURL` in the shipped
  // bundle: the map itself is never packaged.
  sourcemap: "external",
  // Core, sync-crypto and server from source: no separate build step, one file
  // to ship. A clean CI checkout has no packages/*/dist, so every workspace
  // package the main process imports needs an alias here.
  alias: {
    "@gumply/core": join(repo, "packages/core/src/index.ts"),
    "@gumply/sync-crypto": join(repo, "packages/sync-crypto/src/index.ts"),
  },
  plugins: [syncEngineSource],
  // Bundled CommonJS dependencies may still call require().
  banner: { js: "import { createRequire as __gumplyRequire } from 'node:module'; const require = __gumplyRequire(import.meta.url);" },
  logLevel: "warning",
});
// The window bridges: the vault rail, and the sync dev bridge (C5/C3). Context-isolated and sandboxed.
await build({
  entryPoints: [join(desktop, "src/preload-desktop.ts")],
  outfile: join(dist, "preload-desktop.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron"],
  logLevel: "warning",
});
cpSync(join(repo, "apps/web/dist"), join(dist, "web"), { recursive: true });
console.log("[desktop] built dist/main.mjs, dist/preload-desktop.cjs and dist/web");
