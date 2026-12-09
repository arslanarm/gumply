import { expect, test, type Page } from '@playwright/test';

/**
 * B1 acceptance tests (plan/web-app §8). The app is served with
 * VITE_GUMPLY_WORKER=1: the Hono engine runs in a Worker over OPFS (or the
 * IndexedDB fallback with ?engine-opfs=0). The vault is invented; no server,
 * no real user files.
 */

const PAGE = 'Page 1';
const PAGE_HASH = `#/${encodeURIComponent(PAGE)}`;

async function boot(page: Page, query: string): Promise<void> {
  await page.goto(`/${query}${PAGE_HASH}`, { waitUntil: 'load' });
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 60_000 });
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });
}

async function appendMarker(page: Page, marker: string): Promise<void> {
  const editor = page.getByTestId('editor-content');
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(` ${marker}`);
}

async function waitSaved(page: Page): Promise<void> {
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 20_000 });
}

async function editorText(page: Page): Promise<string> {
  return page.getByTestId('editor-content').innerText();
}

test.describe('B1: the engine in a Worker', () => {
  test('B1-1 and B1-5: open, edit, save, reload, edit survives (OPFS and IndexedDB)', async ({ browser, browserName }) => {
    for (const [label, query] of [
      ['opfs', `?engine-seed=200`],
      ['indexeddb', `?engine-seed=200&engine-opfs=0`],
    ] as const) {
      const context = await browser.newContext();
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(String(error)));

      await boot(page, query);
      const marker = `B1-${label}-${browserName}-${Date.now()}`;
      await appendMarker(page, marker);
      await waitSaved(page);
      expect(await editorText(page)).toContain(marker);

      await page.reload({ waitUntil: 'load' });
      await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });
      expect(await editorText(page)).toContain(marker);

      // The second edit after the reload also persists.
      const second = `${marker}-again`;
      await appendMarker(page, second);
      await waitSaved(page);
      await page.reload({ waitUntil: 'load' });
      await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });
      expect(await editorText(page)).toContain(second);
      expect(errors).toEqual([]);

      await context.close();
    }
  });

  test('B1-3: no /api/ request reaches the network', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const apiRequests: string[] = [];
    const workerRequests: string[] = [];
    page.on('request', (request) => {
      const url = request.url();
      const pathname = new URL(url).pathname;
      if (pathname === '/api' || pathname.startsWith('/api/')) apiRequests.push(url);
      if (url.endsWith('/engine-worker.js')) workerRequests.push(url);
    });

    await boot(page, '?engine-seed=50');
    await appendMarker(page, `B1-3-${Date.now()}`);
    await waitSaved(page);

    expect(workerRequests.length).toBeGreaterThan(0);
    expect(apiRequests).toEqual([]);
    await context.close();
  });

  // Smoke test only: it reloads inside the autosave window and checks the
  // vault still opens on a complete page. The deterministic crash proof (a
  // write that flushes a temp then fails before the move, leaving the old
  // complete file) is the unit test `engine-opfs.test.ts`.
  test('B1-4: a reload mid-autosave reopens on a complete page (smoke)', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await boot(page, '?engine-seed=50');

    const saved = `B1-4-saved-${Date.now()}`;
    await appendMarker(page, saved);
    await waitSaved(page);

    // Insert a long marker in one input event and reload inside the autosave
    // window. The vault must reopen on the saved marker, and any in-flight
    // marker must be whole — never a truncated one.
    const start = `B1-4-START-${Date.now()}`;
    const inFlight = `${start}-${'x'.repeat(400)}-B1-4-END`;
    const editor = page.getByTestId('editor-content');
    await editor.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText(` ${inFlight}`);
    await page.waitForTimeout(80);
    await page.reload({ waitUntil: 'load' });
    await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });

    const text = await editorText(page);
    expect(text).toContain(saved);
    if (text.includes(start)) expect(text).toContain('B1-4-END'); // never partial

    // The vault is still usable after the reload.
    await appendMarker(page, 'B1-4-after');
    await waitSaved(page);
    await context.close();
  });
});

/**
 * B2 measurement: the Worker's own JS heap at 10k invented notes, after open,
 * a search and backlinks, with the graph closed. Chromium only (the Worker's
 * `performance.memory` is non-standard); the target is < 400 MB (Q5).
 */
test('B2: heap at 10k notes stays under 400 MB with the graph closed', async ({ browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'the worker-heap CDP measurement needs Chromium');
  test.setTimeout(240_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  await boot(page, '?engine-seed=10000');

  // B2 latency: median and p95 in the Worker for search, backlinks and
  // mentions (each lazy search/mentions scans every page, so this is the real
  // cost). The first run of each is a warm-up and is dropped.
  const raw = await page.evaluate(async () => {
    const engineFetch = (globalThis as { __gumplyEngineFetch?: (url: string, init?: RequestInit) => Promise<Response> }).__gumplyEngineFetch!;
    async function timed(url: string, runs: number): Promise<{ times: number[]; status: number }> {
      const times: number[] = [];
      let status = 0;
      for (let index = 0; index < runs; index += 1) {
        const started = performance.now();
        const response = await engineFetch(url);
        status = response.status;
        await response.text(); // include the body work
        times.push(performance.now() - started);
      }
      return { times, status };
    }
    return {
      search: await timed('/api/search?q=Page%2042&limit=20', 9),
      backlinks: await timed('/api/pages/Page%201/backlinks', 9),
      mentions: await timed('/api/pages/Page%201/mentions', 9),
    };
  });
  for (const value of Object.values(raw)) expect(value.status).toBe(200);

  function stats(times: number[]): { median: number; p95: number } {
    const sorted = [...times.slice(1)].sort((a, b) => a - b);
    const median = sorted[Math.floor((sorted.length - 1) / 2)]!;
    const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
    return { median: Math.round(median), p95: Math.round(p95) };
  }
  const latency = { search: stats(raw.search.times), backlinks: stats(raw.backlinks.times), mentions: stats(raw.mentions.times) };
  test.info().annotations.push({ type: 'latency', description: JSON.stringify(latency) });
  console.log('[B2 latency ms]', JSON.stringify(latency));
  expect(latency.search.p95).toBeLessThanOrEqual(500);

  // The Worker's own V8 heap, via CDP `Runtime.getHeapUsage` on the worker
  // target (in-page `performance.memory` does not cover a Worker isolate).
  const cdp = await browser.newBrowserCDPSession();
  const targetInfos = (await cdp.send("Target.getTargets" as never)).targetInfos as Array<{ targetId: string; type: string; url: string }>;
  const worker = targetInfos.find((target) => target.type === "worker" && target.url.includes("engine-worker.js"));
  expect(worker).toBeTruthy();
  const { sessionId } = (await cdp.send("Target.attachToTarget" as never, { targetId: worker!.targetId, flatten: false } as never)) as { sessionId: string };
  let childMessageId = 0;
  const childCall = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const id = (childMessageId += 1);
    return new Promise((resolve, reject) => {
      const onMessage = (event: { sessionId: string; message: string }) => {
        if (event.sessionId !== sessionId) return;
        const data = JSON.parse(event.message) as { id: number; result?: Record<string, unknown>; error?: { message: string } };
        if (data.id !== id) return;
        cdp.off("Target.receivedMessageFromTarget", onMessage as never);
        if (data.error) reject(new Error(data.error.message));
        else resolve(data.result ?? {});
      };
      cdp.on("Target.receivedMessageFromTarget", onMessage as never);
      void cdp.send("Target.sendMessageToTarget" as never, { sessionId, message: JSON.stringify({ id, method, params }) } as never);
    });
  };
  await childCall("Runtime.enable");

  // Take the largest of a few reads (the heap lags a little).
  let used = 0;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const heap = (await childCall("Runtime.getHeapUsage")) as { usedSize?: number };
    expect(typeof heap.usedSize).toBe("number");
    used = Math.max(used, heap.usedSize ?? 0);
    await page.waitForTimeout(200);
  }
  test.info().annotations.push({ type: "heap", description: `${Math.round(used / 1024 / 1024)} MB used` });
  console.log("[B2 worker heap MB]", Math.round(used / 1024 / 1024));
  expect(used).toBeLessThan(400 * 1024 * 1024);

  await cdp.detach();
  await context.close();
});
