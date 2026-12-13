#!/usr/bin/env node
// `npm test` (#dzvty329): the unit tests in parallel, then the keystroke-budget tests
// (`*.budget.test.ts`, vitest.budget.config.ts) one file at a time, so a budget never shares the
// machine with the other test files. Both always run, so a red unit test never hides a budget
// result; the exit code is non-zero if either failed. Arguments (e.g. a file filter) go to both.
// #dfnytm9t: a filter may match files of only one step (`npm test -- <a budget file>`); the run
// fails only if neither step found a test file. Whether a step found files is read from vitest's
// own JSON report (its file count), never from the text a test prints.
//
// Usage: node scripts/test.mjs [vitest arguments]
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const args = process.argv.slice(2);
const reports = mkdtempSync(join(tmpdir(), "gumply-test-"));

/** How many test files the step's report lists; null when there is no readable report. */
function filesIn(report) {
  try {
    const parsed = JSON.parse(readFileSync(report, "utf8"));
    return Array.isArray(parsed.testResults) ? parsed.testResults.length : null;
  } catch {
    return null;
  }
}

/** Run one vitest step. `found` is false only when its report says it matched no file. */
function run(label, extra) {
  const report = join(reports, `${label.replace(/\W+/g, "-")}.json`);
  return new Promise((resolve) => {
    // --passWithNoTests: a step that matched nothing exits 0; the count below decides the run.
    const child = spawn(
      process.execPath,
      [vitest, "run", "--passWithNoTests", "--reporter=default", "--reporter=json", `--outputFile.json=${report}`, ...extra, ...args],
      { cwd: root, stdio: "inherit" },
    );
    child.on("error", (error) => {
      console.error(`[test] ${label}: vitest_spawn_failed: ${error.name}`);
      resolve({ label, found: true, ok: false });
    });
    child.on("close", (code, signal) => {
      // No readable report counts as found: the exit code alone decides, never a silent pass.
      const found = filesIn(report) !== 0;
      const ok = code === 0;
      if (!ok) console.error(`[test] ${label}: failed (exit ${code ?? signal})`);
      resolve({ label, found, ok });
    });
  });
}

let units;
let budgets;
try {
  units = await run("unit tests", []);
  budgets = await run("keystroke budgets", ["--config", "vitest.budget.config.ts", "--no-file-parallelism"]);
} finally {
  rmSync(reports, { recursive: true, force: true });
}
if (!units.found && !budgets.found) {
  console.error("[test] no_test_files: neither the unit tests nor the keystroke budgets matched");
  process.exit(1);
}
process.exit(units.ok && budgets.ok ? 0 : 1);
