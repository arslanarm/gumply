import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const script = "apps/web/scripts/build-engine-worker.mjs";
const output = "apps/web/public/sync-engine-worker.js";

/**
 * B9b must not ship its test Worker in the production site. `prebuild` runs
 * `build-engine-worker.mjs` without `GUMPLY_BUILD_SYNC_WORKER`, so the file must
 * not appear in `public/` (and therefore not in `vite build`'s dist).
 */
describe("sync test worker build gate", () => {
  it("is built only when GUMPLY_BUILD_SYNC_WORKER=1", () => {
    rmSync(output, { force: true });
    const env = { ...process.env };
    delete env.GUMPLY_BUILD_SYNC_WORKER;

    const production = spawnSync(process.execPath, [script], { cwd: repo, env, stdio: "ignore" });
    expect(production.status).toBe(0);
    expect(existsSync(output)).toBe(false);

    const test = spawnSync(process.execPath, [script], { cwd: repo, env: { ...env, GUMPLY_BUILD_SYNC_WORKER: "1" }, stdio: "ignore" });
    expect(test.status).toBe(0);
    expect(existsSync(output)).toBe(true);

    rmSync(output, { force: true });
  });
});
