// Build the mobile spike's engine worker: apps/server's Hono app + VaultStore
// bundled for a browser Worker, with `node:*` aliased to the in-memory shims.
//
//   node apps/web/scripts/build-spike-worker.mjs
//
// Output: apps/web/public/engine-worker.js (served by Vite in dev and build).

import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, "..");
const repoRoot = resolve(webRoot, "..", "..");
const engine = resolve(webRoot, "spike", "engine");

const shims = {
  "node:fs": resolve(engine, "fs-sync.ts"),
  "node:fs/promises": resolve(engine, "fs-promises.ts"),
  "node:path": resolve(engine, "path.ts"),
  "node:crypto": resolve(engine, "crypto.ts"),
  "node:url": resolve(engine, "url.ts"),
  "node:os": resolve(engine, "os.ts"),
  "node:http": resolve(engine, "network-stubs.ts"),
  "node:https": resolve(engine, "network-stubs.ts"),
  "node:dns": resolve(engine, "network-stubs.ts"),
  "node:net": resolve(engine, "network-stubs.ts"),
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
      path: resolve(repoRoot, "packages/core/src/index.ts"),
    }));
  },
};

const smoke = process.argv.includes("--smoke");

await build({
  entryPoints: [smoke ? resolve(webRoot, "spike", "engine-smoke.mts") : resolve(engine, "entry.ts")],
  outfile: smoke ? "/tmp/gumply-spike-smoke.cjs" : resolve(webRoot, "public", "engine-worker.js"),
  bundle: true,
  format: smoke ? "cjs" : "iife",
  platform: smoke ? "node" : "browser",
  target: smoke ? ["node20"] : ["es2020"],
  sourcemap: !smoke,
  logLevel: "info",
  inject: [resolve(engine, smoke ? "inject-buffer.js" : "inject-globals.js")],
  plugins: [nodeShimPlugin],
  define: { "process.env.NODE_ENV": '"production"' },
});
