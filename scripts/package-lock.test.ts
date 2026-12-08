import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * A pruned `package-lock.json` (for example after a hand-resolved conflict)
 * drops the platform optional packages of esbuild, which only breaks `npm ci`
 * on another OS. Check every optional dependency target is locked too.
 */
describe("package-lock.json optional packages", () => {
  it("locks the target of every optionalDependencies entry", () => {
    const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as {
      packages: Record<string, { optionalDependencies?: Record<string, string> }>;
    };
    const packages = lock.packages;
    const missing: string[] = [];
    for (const [path, entry] of Object.entries(packages)) {
      for (const name of Object.keys(entry.optionalDependencies ?? {})) {
        // Node resolves from the package's own node_modules up to the root.
        let dir = path;
        let found = false;
        for (;;) {
          const candidate = dir ? `${dir}/node_modules/${name}` : `node_modules/${name}`;
          if (packages[candidate]) {
            found = true;
            break;
          }
          if (!dir) break;
          const cut = dir.lastIndexOf("/node_modules/");
          dir = cut >= 0 ? dir.slice(0, cut) : dir.includes("/") ? "" : "";
          if (cut < 0) dir = "";
        }
        if (!found) missing.push(`${path || "<root>"} -> ${name}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
