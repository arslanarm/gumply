#!/usr/bin/env node
// `npm test` (#dzvty329): the unit tests in parallel, then the keystroke-budget tests
// (`*.budget.test.ts`, vitest.budget.config.ts) one file at a time, so a budget never shares the
// machine with the other test files. Both always run, so a red unit test never hides a budget
// result; the exit code is non-zero if either failed. Arguments (e.g. a file filter) go to both.
// #dfnytm9t: a filter may match files of only one step (`npm test -- <a budget file>`); the run
// fails only if neither step found a test file.
//
// Usage: node scripts/test.mjs [vitest arguments]
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const args = process.argv.slice(2);
const NO_FILES = "No test files found";

/** Run one vitest step, passing its output through. `found` is false when it matched no file. */
function run(label, extra) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    // The output is piped (to see whether files were found), so keep the terminal's colours.
    if (process.stdout.isTTY && env.FORCE_COLOR === undefined) env.FORCE_COLOR = "1";
    const child = spawn(process.execPath, [vitest, "run", ...extra, ...args], { cwd: root, env, stdio: ["inherit", "pipe", "pipe"] });
    let found = true;
    let tail = "";
    const pass = (chunk, out) => {
      out.write(chunk);
      // Kept across chunks, so a line split between two chunks is still seen.
      tail = (tail + chunk.toString()).slice(-200);
      if (tail.includes(NO_FILES)) found = false;
    };
    child.stdout.on("data", (chunk) => pass(chunk, process.stdout));
    child.stderr.on("data", (chunk) => pass(chunk, process.stderr));
    child.on("error", (error) => {
      console.error(`[test] ${label}: vitest_spawn_failed: ${error.name}`);
      resolve({ label, found: true, ok: false });
    });
    child.on("close", (code, signal) => {
      const ok = code === 0 || (!found && code === 1);
      if (!ok) console.error(`[test] ${label}: failed (exit ${code ?? signal})`);
      resolve({ label, found, ok });
    });
  });
}

const units = await run("unit tests", []);
const budgets = await run("keystroke budgets", ["--config", "vitest.budget.config.ts", "--no-file-parallelism"]);
if (!units.found && !budgets.found) {
  console.error("[test] no_test_files: neither the unit tests nor the keystroke budgets matched");
  process.exit(1);
}
process.exit(units.ok && budgets.ok ? 0 : 1);
