#!/usr/bin/env node
/**
 * Guard the browser build artifact (B7): the engine Worker and the headers file
 * must be present, the e2e-only sync test Worker and the test fetch hook must
 * not ship.
 *
 *   node scripts/check-web-dist.mjs apps/web/dist
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const dist = resolve(process.argv[2] ?? "apps/web/dist");
const fail = (message) => {
  console.error(`check-web-dist: ${message}`);
  process.exit(1);
};
const must = (file) => {
  if (!existsSync(join(dist, file))) fail(`missing ${file}`);
};

must("index.html");
must("engine-worker.js");
must("_headers");
must("theme-boot.js");

const headers = readFileSync(join(dist, "_headers"), "utf8");
if (!/Content-Security-Policy:\s*default-src 'self'/.test(headers)) fail("_headers has no default-src 'self' CSP");

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else out.push(path);
  }
  return out;
}
const files = walk(dist);

if (files.some((file) => file.endsWith("sync-engine-worker.js"))) fail("the e2e-only sync test Worker is in the build");
// #w7jv4dwx: the Rust crates' WebAssembly is part of every build.
if (!files.some((file) => /[\\/]assets[\\/]gumply_graph_layout_wasm_bg-[\w-]+\.wasm$/.test(file))) fail("the Rust WASM module (gumply_graph_layout_wasm) is missing");
for (const file of files.filter((f) => f.endsWith(".js"))) {
  const source = readFileSync(file, "utf8");
  if (source.includes("__gumplyEngineFetch")) fail(`test fetch hook leaked into ${file.slice(dist.length + 1)}`);
}
console.log(`check-web-dist: ok (${files.length} files)`);
