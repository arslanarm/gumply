import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * The browser entry must not pull `node-platform` or any unresolved `node:`
 * import. The only one it would otherwise reach is sync-crypto's `node:crypto`
 * (used by its Node streaming hasher, which the browser replaces); B1's Worker
 * build already aliases that to its browser shim, so the test bundles with the
 * same alias and proves the result has no `node:` left.
 */
describe("browser bundle", () => {
  it("has no node: imports and does not pull node-platform", async () => {
    const result = await build({
      entryPoints: [here("../src/browser.ts")],
      bundle: true,
      write: false,
      platform: "browser",
      format: "esm",
      metafile: true,
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@gumply/sync-crypto": here("../../sync-crypto/src/index.ts"),
        "@gumply/core": here("../../core/src/index.ts"),
      },
    });
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs.filter((path) => path.startsWith("node:"))).toEqual([]);
    expect(inputs.some((path) => path.endsWith("sync-engine/src/node-platform.ts"))).toBe(false);
    const text = result.outputFiles[0]!.text;
    expect(text).not.toMatch(/["']node:/);

    // The engine's own modules must not depend on the app's inject-globals
    // (`Buffer`, `process`). Third-party code (yaml, noble, fflate) may feature-
    // detect them, so the check is over the package's own sources.
    const { readFileSync } = await import("node:fs");
    const engineSources = inputs.filter((path) => path.replace(/\\/g, "/").includes("packages/sync-engine/src/"));
    expect(engineSources.length).toBeGreaterThan(0);
    for (const path of engineSources) {
      const source = readFileSync(path, "utf8");
      expect(source, path).not.toMatch(/\bBuffer\./);
      expect(source, path).not.toMatch(/\bprocess\./);
    }
  });
});
