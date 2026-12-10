import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBrowserApp } from "../../server/src/browser-app.js";
import { VaultStore } from "../../server/src/vault-store.js";
import { runScenario, type FetchApp, type ScenarioResult } from "../src/engine/dev/scenario.js";
import { fixtureFiles } from "../src/engine/storage/fixtures.js";
import { ROOT } from "../src/engine/storage/paths.js";

/**
 * B1-2: the same operations on the same invented vault give the same results
 * from the Node engine and from the browser shim engine (the Worker's Hono app +
 * VaultStore over the fs shims on an in-memory backend).
 *
 * The shim side runs in its own process (the shims replace `node:fs`, which the
 * test process needs for the real engine). `build-engine-worker.mjs --smoke`
 * builds it and prints its path.
 */

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const NOTES = 200;

let shimPath: string;
let shimResult: ScenarioResult;
let nodeResult: ScenarioResult;
let workDir: string;

async function runNodeEngine(): Promise<ScenarioResult> {
  workDir = mkdtempSync(join(tmpdir(), "gumply-parity-"));
  const vault = join(workDir, "vault");
  for (const entry of fixtureFiles(NOTES)) {
    const relative = entry.path.slice(ROOT.length + 1);
    const target = join(vault, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, entry.text);
  }
  const store = new VaultStore(vault, { instanceId: "parity-node-0001" });
  await store.init();
  const engine = createBrowserApp({ store });
  const app: FetchApp = { fetch: (request) => engine.fetch(request) };
  return runScenario(app);
}

beforeAll(async () => {
  shimPath = execFileSync(process.execPath, [join(repoRoot, "apps", "web", "scripts", "build-engine-worker.mjs"), "--smoke"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .pop()!;
  nodeResult = await runNodeEngine();
  shimResult = JSON.parse(execFileSync(process.execPath, [shimPath, String(NOTES)], { encoding: "utf8" })) as ScenarioResult;
}, 120_000);

afterAll(() => {
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe("browser engine parity (B1-2)", () => {
  it("lists the same pages, search hits, backlinks and graph", () => {
    expect(shimResult.listStatus).toBe(nodeResult.listStatus);
    expect(shimResult.pages).toEqual(nodeResult.pages);
    expect(shimResult.search).toEqual(nodeResult.search);
    expect(shimResult.backlinks).toEqual(nodeResult.backlinks);
    expect(shimResult.graph).toEqual(nodeResult.graph);
  });

  it("edits, keeps History, renames with a link rewrite, and Trashes the same way", () => {
    expect(shimResult.edit.status).toBe(nodeResult.edit.status);
    expect(shimResult.edit.persisted).toBe(true);
    expect(shimResult.edit.historyKeys).toEqual(nodeResult.edit.historyKeys);
    expect(shimResult.edit.historyCount).toBeGreaterThanOrEqual(1);
    expect(shimResult.edit.historyCount).toBe(nodeResult.edit.historyCount);

    expect(shimResult.rename).toEqual(nodeResult.rename);
    expect(shimResult.rename).toMatchObject({ hasNew: true, hasOld: false, rewroteLink: true, oldLinkGone: true });

    expect(shimResult.trash).toEqual(nodeResult.trash);
    expect(shimResult.trash.count).toBe(1);
  });

  it("answers the edit only after the bytes reached the backend", () => {
    expect(shimResult.persistedEdit).toBe(true);
  });

  it("ran on a 200-page invented vault", () => {
    expect(shimResult.pages).toHaveLength(NOTES + 1); // the pages plus "Big Vault"
  });
});
