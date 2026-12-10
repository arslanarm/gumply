import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { defineConfig, type Plugin, type ProxyOptions } from "vite";
import { markdownItAlias } from "./markdown-it-path";

/**
 * #mbim529b: write the list of bundled modules next to the build cache (not
 * into dist/), so `npm run notices:check -- --from-build` can check
 * THIRD_PARTY_NOTICES against this very build instead of building again.
 */
function bundledModulesManifest(): Plugin {
  return {
    name: "gumply-bundled-modules",
    apply: "build",
    generateBundle(_options, bundle) {
      const ids = new Set<string>();
      for (const item of Object.values(bundle)) {
        if (item.type === "chunk") for (const id of item.moduleIds) ids.add(id);
      }
      const out = fileURLToPath(new URL("../../node_modules/.cache/gumply-notices/web-modules.json", import.meta.url));
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify([...ids].sort()));
    },
  };
}

/**
 * Dev-server proxies. In the browser build the engine lives in a Worker and
 * answers `/api` in-process, so there must be **no** `/api` proxy: an escaped
 * request has to 404 instead of reaching a real Gumply server (e.g. 8787).
 */
export function serverProxy(env: NodeJS.ProcessEnv = process.env): Record<string, ProxyOptions> {
  const proxy: Record<string, ProxyOptions> = {
    // B9-2's Worker test reaches the in-process sync test server same-origin.
    "/__sync-test": {
      target: env.GUMPLY_SYNC_TEST_URL ?? "http://127.0.0.1:19857",
      changeOrigin: true,
      ws: true,
      rewrite: (path: string) => path.replace(/^\/__sync-test/, ""),
    },
    // B8 e2e: a test OIDC issuer, same-origin through this proxy so the
    // shipped CSP's `connect-src 'self'` holds.
    "/__auth": {
      target: env.GUMPLY_AUTH_TEST_URL ?? "http://127.0.0.1:19858",
      changeOrigin: false,
    },
  };
  if (env.VITE_GUMPLY_WORKER === "1") return proxy;
  proxy["/api"] = {
    // The API listens on loopback only (#rv57cvhm). Keep the browser's Host
    // (changeOrigin: false; the string shorthand would rewrite it): the
    // API accepts writes whose Origin matches that Host (#kmff9wkt), so the
    // app works on any Vite port and in `vite preview` without settings.
    target: `http://127.0.0.1:${env.GUMPLY_PORT ?? 8787}`,
    changeOrigin: false,
  };
  return proxy;
}

export default defineConfig({
  define: {
    // Test-only sign-in config override; production folds it to false.
    __GUMPLY_AUTH_OVERRIDES__: JSON.stringify(process.env.VITE_GUMPLY_E2E === "1"),
  },
  plugins: [react(), bundledModulesManifest()],
  // #g95wkd9y: the graph's layout worker imports d3-force-3d directly (before,
  // it only came inside react-force-graph's bundle). Pre-bundle it up front, or
  // the dev server finds it when the graph first opens, re-optimizes and
  // reloads the page mid-session.
  optimizeDeps: { include: ["d3-force-3d"] },
  resolve: {
    alias: [
      // Consume core sources directly so UI edits don't need a core rebuild.
      {
        find: "@gumply/core",
        replacement: fileURLToPath(new URL("../../packages/core/src/index.ts", import.meta.url)),
      },
      // One markdown-it in the bundle (#evh35bn7).
      markdownItAlias,
      // #u562uvmf: one KaTeX. Mermaid's own `import("katex")` would load its
      // nested 0.18 copy (a second ~256 kB chunk); it gets the app's KaTeX.
      // Only the bare name: `katex/dist/…` (our CSS) resolves as usual.
      {
        find: /^katex$/,
        replacement: fileURLToPath(new URL("../../node_modules/katex/dist/katex.mjs", import.meta.url)),
      },
      // F2: Mermaid's optional ELK layout pulls in elkjs (EPL-2.0 / GPL-3.0),
      // which Gumply doesn't ship: a stub that refuses takes its place.
      {
        find: /^elkjs\/lib\/elk\.bundled\.js$/,
        replacement: fileURLToPath(new URL("./src/lib/elk-stub.ts", import.meta.url)),
      },
    ],
  },
  build: {
    rollupOptions: {
      output: {
        // The code GraphView and LocalGraphPanel share (react-force-graph, d3)
        // is named after its first module; give it a readable name instead.
        // Naming only: which module lands in which chunk is unchanged.
        chunkFileNames: (chunk) =>
          chunk.moduleIds.some((id) => id.includes("/src/graph/GraphCanvas"))
            ? "assets/graph-[hash].js"
            : "assets/[name]-[hash].js",
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: serverProxy(),
  },
});
