// Build the browser engine Worker: apps/server's Hono app + VaultStore, bundled
// for a browser Worker with `node:*` aliased to the maintained shims under
// apps/web/src/engine/shims (plan/web-app §2, B1).
//
//   node apps/web/scripts/build-engine-worker.mjs
//
// Output: apps/web/public/engine-worker.js (served by Vite in dev and build;
// gitignored, so it is always built from source).
//
// `--smoke` builds the same shim engine for Node instead (a parity check the
// unit suite runs; see `apps/web/test/engine-parity.test.ts`).

import { build } from "esbuild";
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, "..");
const repoRoot = resolve(webRoot, "..", "..");
const engine = resolve(webRoot, "src", "engine");

const shims = {
  "node:fs": resolve(engine, "storage", "fs-sync.ts"),
  "node:fs/promises": resolve(engine, "storage", "fs-promises.ts"),
  "node:path": resolve(engine, "shims", "path.ts"),
  "node:crypto": resolve(engine, "shims", "crypto.ts"),
  "node:url": resolve(engine, "shims", "url.ts"),
  "node:os": resolve(engine, "shims", "os.ts"),
  "node:http": resolve(engine, "shims", "network-stubs.ts"),
  "node:https": resolve(engine, "shims", "network-stubs.ts"),
  "node:dns": resolve(engine, "shims", "network-stubs.ts"),
  "node:net": resolve(engine, "shims", "network-stubs.ts"),
};

const nodeShimPlugin = {
  name: "node-shim",
  setup(buildApi) {
    buildApi.onResolve({ filter: /^node:/ }, (args) => {
      const shim = shims[args.path];
      if (!shim) return null;
      return { path: shim };
    });
    buildApi.onResolve({ filter: /^@gumply\/core$/ }, () => ({
      path: resolve(repoRoot, "packages", "core", "src", "index.ts"),
    }));
    buildApi.onResolve({ filter: /^@gumply\/sync-crypto$/ }, () => ({
      path: resolve(repoRoot, "packages", "sync-crypto", "src", "index.ts"),
    }));
    // Root and subpaths (core, browser, platform-fs, ...) from source.
    buildApi.onResolve({ filter: /^@gumply\/sync-engine(\/.*)?$/ }, (args) => {
      const sub = args.path === "@gumply/sync-engine" ? "index" : args.path.slice("@gumply/sync-engine/".length);
      return { path: resolve(repoRoot, "packages", "sync-engine", "src", `${sub}.ts`) };
    });
  },
};

const smoke = process.argv.includes("--smoke");
// Shipped builds (`prebuild`, the desktop app) carry no source map and no
// `sourceMappingURL`: the installer inspection refuses them. Dev keeps maps.
const devMaps = process.env.npm_lifecycle_event === "predev";
// #rhvuk939: the kill switch for live editing in the browser, as on the desktop.
const liveEditing = JSON.stringify(process.env.GUMPLY_LIVE_EDITING !== "0");
const outfile = smoke ? resolve(repoRoot, "node_modules", ".cache", "gumply-engine-smoke.cjs") : resolve(webRoot, "public", "engine-worker.js");

await build({
  entryPoints: [smoke ? resolve(engine, "dev", "shim-harness.ts") : resolve(engine, "entry.ts")],
  outfile,
  bundle: true,
  format: smoke ? "cjs" : "iife",
  platform: smoke ? "node" : "browser",
  target: smoke ? ["node20"] : ["es2020"],
  sourcemap: !smoke && devMaps,
  logLevel: "info",
  inject: [resolve(engine, "shims", smoke ? "inject-buffer.js" : "inject-globals.js")],
  plugins: [nodeShimPlugin],
  define: { "process.env.NODE_ENV": '"production"', __GUMPLY_LIVE_EDITING__: liveEditing },
});
// A map left over from an earlier dev build must not be copied into a shipped dist.
if (!smoke && !devMaps) rmSync(`${outfile}.map`, { force: true });

const syncWorkerOut = resolve(webRoot, "public", "sync-engine-worker.js");
if (!smoke && process.env.GUMPLY_BUILD_SYNC_WORKER === "1") {
  // B9-2: the sync engine in a Worker, same shims. Test/e2e only — never in the
  // production site (`prebuild`/`predev` do not set the flag).
  await build({
    entryPoints: [resolve(engine, "sync-worker.ts")],
    outfile: syncWorkerOut,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["es2020"],
    sourcemap: true,
    logLevel: "info",
    inject: [resolve(engine, "shims", "inject-globals.js")],
    plugins: [nodeShimPlugin],
    define: { "process.env.NODE_ENV": '"production"', __GUMPLY_LIVE_EDITING__: liveEditing },
  });
} else if (!smoke) {
  // A previous e2e run may have left it in public/; never let that reach a
  // production build's dist.
  rmSync(syncWorkerOut, { force: true });
  rmSync(`${syncWorkerOut}.map`, { force: true });
}

if (smoke) console.log(outfile);
