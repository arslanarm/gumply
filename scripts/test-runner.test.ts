import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * #dfnytm9t: `npm test` (scripts/test.mjs) decides whether a step found test files from vitest's own
 * report, never from what a test prints. Each case runs the real script on throwaway files in
 * apps/web/test, removed before the case ends.
 */
const root = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(new URL("./test.mjs", import.meta.url));
const tag = `zz-runner-probe-${process.pid}`;
const unitFile = `apps/web/test/${tag}.test.ts`;
const budgetFile = `apps/web/test/${tag}.budget.test.ts`;

function npmTest(files: Record<string, string>, filters: string[]): number | null {
  try {
    for (const [path, body] of Object.entries(files)) writeFileSync(`${root}${path}`, body);
    return spawnSync(process.execPath, [script, ...filters], { cwd: root, stdio: "ignore" }).status;
  } finally {
    for (const path of Object.keys(files)) rmSync(`${root}${path}`, { force: true });
  }
}

const passing = `import { expect, it } from "vitest";\nit("passes", () => { expect(1).toBe(1); });\n`;
const failingWithPhrase =
  `import { expect, it } from "vitest";\n` +
  `it("fails after printing the phrase", () => { console.log("No test files found"); expect(1).toBe(2); });\n`;

describe("npm test's exit code (scripts/test.mjs)", () => {
  it("a failing unit that prints \"No test files found\" still fails the run, with a budget file in the filter", () => {
    expect(npmTest({ [unitFile]: failingWithPhrase, [budgetFile]: passing }, [unitFile, budgetFile])).toBe(1);
  }, 120_000);

  it("a filter that matches only a budget file passes", () => {
    expect(npmTest({ [budgetFile]: passing }, [budgetFile])).toBe(0);
  }, 120_000);

  it("a filter that matches nothing fails", () => {
    expect(npmTest({}, [`${tag}-nothing`])).toBe(1);
  }, 120_000);
});
