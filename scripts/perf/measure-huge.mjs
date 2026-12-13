#!/usr/bin/env node
/**
 * The big-page editor path (#acx8dmzx, dev/performance-budget): open time and key latency on
 * "Perf Huge" (1 MB, 25,000 blocks).
 *
 *   node scripts/perf/measure-huge.mjs http://127.0.0.1:<web port> [--runs 3] [--keys 40] [--json out.json]
 *
 * Point it at `vite preview` (a production build) whose /api proxy reaches a server started on a
 * vault made with `node scripts/perf/make-vault.mjs <dir> --huge 1`, as for measure-web.mjs. Each
 * run is a fresh browser context, no CPU throttling. It reports per run and the median of:
 *   - open: the hash route a tree click takes → the page's last block (HUGE-END) in the editor and
 *     one frame painted;
 *   - heapOpen: the JS heap right after;
 *   - key median / p95: `--keys` single keys typed at the end of the third block, 60 ms apart;
 *     each is keydown → the next frame painted (rAF, then a task);
 *   - heapTyped: the JS heap after typing.
 * Synthetic vault data only; nothing is written to the vault except the typed keys (the page
 * saves them; delete the vault afterwards).
 */
import { writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";

const args = process.argv.slice(2);
const url = (args.find((arg) => !arg.startsWith("--")) ?? "http://127.0.0.1:5440").replace(/\/+$/, "");
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : fallback;
};
const runs = Number(option("runs", "3"));
const keys = Number(option("keys", "40"));
const jsonOut = option("json", "");

const EDITOR = '.ProseMirror[data-testid="editor-content"], [data-testid="editor-content"] .ProseMirror';
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};

async function run() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const heap = async () => {
      const { metrics } = await cdp.send("Performance.getMetrics");
      return Math.round(metrics.find((metric) => metric.name === "JSHeapUsedSize").value / 1e6);
    };
    await page.goto(`${url}/`);
    await page.waitForSelector('[data-testid="editor-content"]', { timeout: 120_000 });
    await page.waitForTimeout(2000);

    const open = await page.evaluate(
      (selector) =>
        new Promise((resolve, reject) => {
          const start = performance.now();
          location.hash = `#/${encodeURIComponent("Perf Huge")}`;
          const check = () => {
            if (performance.now() - start > 300_000) return reject(new Error("measure_huge_open_timeout"));
            if (document.querySelector(selector)?.lastElementChild?.textContent?.includes("HUGE-END")) {
              requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - start)));
            } else setTimeout(check, 50);
          };
          check();
        }),
      EDITOR,
    );
    const heapOpen = await heap();

    await page.waitForTimeout(3000);
    await page.locator(EDITOR).locator("> *").nth(2).click();
    await page.keyboard.press("End");
    await page.evaluate(() => {
      window.__keyLatency = [];
      document.addEventListener(
        "keydown",
        () => {
          const start = performance.now();
          requestAnimationFrame(() => setTimeout(() => window.__keyLatency.push(performance.now() - start)));
        },
        true,
      );
    });
    await page.waitForTimeout(1000);
    for (let i = 0; i < keys; i += 1) {
      await page.keyboard.type(String.fromCharCode(97 + (i % 26)));
      await page.waitForTimeout(60);
    }
    await page.waitForTimeout(1500);
    const latency = (await page.evaluate(() => window.__keyLatency)).sort((a, b) => a - b);
    const at = (p) => latency[Math.min(latency.length - 1, Math.floor(latency.length * p))];
    return { open: Math.round(open), heapOpen, keyMedian: Math.round(at(0.5)), keyP95: Math.round(at(0.95)), heapTyped: await heap() };
  } finally {
    await browser.close();
  }
}

const results = [];
for (let i = 0; i < runs; i += 1) {
  const result = await run();
  results.push(result);
  console.log(`run ${i + 1}: ${JSON.stringify(result)}`);
}
const summary = Object.fromEntries(Object.keys(results[0]).map((key) => [key, median(results.map((result) => result[key]))]));
console.log(`median: ${JSON.stringify(summary)}`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ url, runs: results, median: summary }, null, 2));
