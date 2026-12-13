#!/usr/bin/env node
// `npm test` (#dzvty329): the unit tests in parallel, then the keystroke-budget tests
// (`*.budget.test.ts`, vitest.budget.config.ts) one file at a time, so a budget never shares the
// machine with the other test files. Both always run, so a red unit test never hides a budget
// result; the exit code is non-zero if either failed. Arguments (e.g. a file filter) go to both;
// a filter that matches no budget file is fine.
//
// Usage: node scripts/test.mjs [vitest arguments]
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const args = process.argv.slice(2);

function run(label, extra) {
  const result = spawnSync(process.execPath, [vitest, "run", ...extra, ...args], { cwd: root, stdio: "inherit" });
  if (result.error) {
    console.error(`[test] ${label}: vitest_spawn_failed: ${result.error.name}`);
    return 1;
  }
  if (result.status !== 0) console.error(`[test] ${label}: failed (exit ${result.status ?? result.signal})`);
  return result.status ?? 1;
}

const units = run("unit tests", []);
const budgets = run("keystroke budgets", ["--config", "vitest.budget.config.ts", "--no-file-parallelism", "--passWithNoTests"]);
process.exit(units !== 0 || budgets !== 0 ? 1 : 0);
