// Headless iPhone-15 run of the mobile spike: open, edit, save, reload, search,
// backlinks, the graph, and the numbers on a generated vault. WebKit by default
// (the real target); SPIKE_BROWSER=chromium for the local fallback.
//
//   SPIKE_BROWSER=chromium node apps/web/spike/measure.mjs <notes> [baseUrl] [shotsDir]
//
// Expects the app served with VITE_GUMPLY_WORKER=1 (vite dev, or vite preview).

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, devices, webkit } from "playwright";

const engineName = process.env.SPIKE_BROWSER === "chromium" ? "chromium" : "webkit";
const notes = Number(process.argv[2] ?? 1000);
const baseUrl = process.argv[3] ?? "http://127.0.0.1:16610";
const shotsDir = process.argv[4] ?? "/tmp/gumply-mobile-spike";
mkdirSync(shotsDir, { recursive: true });

const PAGE = "Page 1";
const pageHash = `#/${encodeURIComponent(PAGE)}`;
const url = `${baseUrl}/?notes=${notes}${pageHash}`;

const browserType = engineName === "chromium" ? chromium : webkit;
const browser = await browserType.launch({ headless: true });
const context = await browser.newContext({ ...devices["iPhone 15"] });
const page = await context.newPage();
const consoleErrors = [];
page.on("console", (message) => {
  if (message.type() === "error") consoleErrors.push(message.text());
});
page.on("pageerror", (error) => consoleErrors.push(String(error)));
page.on("response", (response) => {
  if (response.status() >= 400) consoleErrors.push(`${response.status()} ${response.url()}`);
});

const result = { engine: engineName, label: `${engineName === "webkit" ? "WebKit" : "Chromium, not WebKit"} / iPhone 15`, notes, url, steps: {} };

async function shot(name) {
  await page.screenshot({ path: join(shotsDir, `${notes}-${name}.png`), fullPage: false });
}

async function bootAndOpen() {
  await page.goto(url, { waitUntil: "load" });
  // On a phone the sidebar is an overlay and starts collapsed: attached, not visible.
  await page.waitForSelector('[data-testid="page-tree"]', { state: "attached", timeout: 60_000 });
  await page.waitForSelector('[data-testid="editor-content"]', { state: "visible", timeout: 60_000 });
}

try {
  const started = Date.now();
  await bootAndOpen();
  result.steps.coldStartMs = Math.round((await page.evaluate(() => performance.now())));
  result.steps.gotoWallMs = Date.now() - started;
  result.steps.workerTimings = await page.evaluate(() => globalThis.__gumplySpikeTimings ?? null);
  await shot("open");

  // Edit and save.
  const editor = page.locator('[data-testid="editor-content"]');
  await editor.click();
  await page.keyboard.press("Control+End");
  const marker = `SPIKE-MARKER-${Date.now()}`;
  await page.keyboard.type(`\n\n${marker}`);
  // The label is hidden below 600 px, so wait on the state attribute, not visibility.
  await page.waitForFunction(
    () => document.querySelector('[data-testid="save-status"]')?.getAttribute("data-state") === "saved",
    undefined,
    { timeout: 30_000 },
  );
  result.steps.editSaved = true;
  await shot("saved");

  // Reload: the edit must still be there (IndexedDB-backed in-memory fs).
  const reloadStart = Date.now();
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector('[data-testid="editor-content"]', { state: "visible", timeout: 60_000 });
  result.steps.reloadWallMs = Date.now() - reloadStart;
  result.steps.reloadToEditorMs = Math.round(await page.evaluate(() => performance.now()));
  await page.waitForFunction((text) => document.body.innerText.includes(text), marker, { timeout: 20_000 });
  result.steps.editSurvivedReload = true;
  result.steps.workerTimingsAfterReload = await page.evaluate(() => globalThis.__gumplySpikeTimings ?? null);
  await shot("reloaded");

  // Search through the worker's own API (round trip incl. postMessage).
  result.steps.searchApiMs = Math.round(
    await page.evaluate(async () => {
      const started = performance.now();
      const response = await globalThis.__gumplySpikeFetch("/api/search?q=Page%2042&limit=20");
      await response.json();
      return performance.now() - started;
    }),
  );

  // The search UI opens with results.
  const searchStart = Date.now();
  await page.keyboard.press("Control+k");
  await page.waitForSelector('[data-testid="quick-switcher"]', { state: "visible", timeout: 15_000 });
  await page.locator('[data-testid="quick-switcher-input"]').fill("Page 42");
  await page.waitForSelector('[data-testid="search-result-Page 42"]', { state: "visible", timeout: 15_000 });
  result.steps.searchUiMs = Date.now() - searchStart;
  await shot("search");
  await page.keyboard.press("Escape");

  // Backlinks under the editor.
  await page.waitForSelector('[data-testid="backlinks-panel"]', { state: "visible", timeout: 20_000 });
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid^="backlink-"]').length > 0,
    undefined,
    { timeout: 20_000 },
  );
  result.steps.backlinks = await page.locator('[data-testid^="backlink-"]').count();

  // Graph view.
  const graphStart = Date.now();
  await page.evaluate(() => {
    window.location.hash = "#graph";
  });
  await page.waitForSelector('[data-testid="graph-canvas"]', { state: "visible", timeout: 60_000 });
  result.steps.graphOpenMs = Date.now() - graphStart;
  await page.waitForTimeout(1500);
  await shot("graph");

  // Memory, where the engine exposes it (WebKit usually does not).
  result.steps.memory = await page.evaluate(() => {
    const memory = performance.memory;
    return memory ? { usedJSHeapSize: memory.usedJSHeapSize, totalJSHeapSize: memory.totalJSHeapSize } : null;
  });

  result.consoleErrors = consoleErrors;
  result.ok = true;
} catch (error) {
  result.ok = false;
  result.error = String(error?.stack ?? error);
  result.consoleErrors = consoleErrors;
  try {
    await shot("failure");
  } catch {
    // no screenshot
  }
} finally {
  writeFileSync(join(shotsDir, `${notes}-result.json`), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  await browser.close();
}

process.exit(result.ok ? 0 : 1);
