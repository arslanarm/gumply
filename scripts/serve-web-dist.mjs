#!/usr/bin/env node
/**
 * Serve the built browser app (`apps/web/dist`) with the headers shipped in
 * `dist/_headers`, for the B7 CSP smoke test and for a local look at the
 * static build. Not the owner's deployment: Caddy applies the same file there.
 *
 *   node scripts/serve-web-dist.mjs apps/web/dist 5491
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";

const root = resolve(process.argv[2] ?? "apps/web/dist");
const port = Number(process.argv[3] ?? 5491);

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
};

async function headers() {
  const file = join(root, "_headers");
  if (!existsSync(file)) return {};
  const out = {};
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    const match = /^\s+([A-Za-z-]+):\s*(.+)$/.exec(line);
    if (match) out[match[1]] = match[2];
  }
  return out;
}

const common = await headers();
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    let pathname = decodeURIComponent(url.pathname);
    if (pathname.endsWith("/")) pathname += "index.html";
    const target = normalize(join(root, pathname));
    if (target !== root && !target.startsWith(root + sep)) {
      res.writeHead(403).end();
      return;
    }
    let file = target;
    if (!existsSync(file) || file === root) file = join(root, "index.html");
    const body = await readFile(file);
    // Only content-addressed assets are immutable; index.html, the Workers and
    // theme-boot.js must revalidate so an upgrade never mixes an old engine
    // with a new UI (same rule as the Caddy doc).
    const immutable = pathname.startsWith("/assets/");
    res.writeHead(200, {
      ...common,
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});
server.listen(port, "127.0.0.1", () => {
  console.log(`serving ${root} at http://127.0.0.1:${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
