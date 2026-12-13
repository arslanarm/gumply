import { expect, test, type Browser, type BrowserContext } from '@playwright/test';

/**
 * B7: the static browser build runs under the shipped CSP with zero violations.
 * Covers the B1-1 edit→save→reload path and pages that render KaTeX and Mermaid.
 */

const SEED = '?engine-seed=1&engine-fixture=csp';

/** A context that records every CSP violation in sessionStorage (it survives the test's reloads). */
async function recordingContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext();
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const cspEvent = event as SecurityPolicyViolationEvent;
      const list = JSON.parse(sessionStorage.getItem('__gumplyCsp') ?? '[]') as unknown[];
      list.push({
        directive: cspEvent.violatedDirective,
        blocked: cspEvent.blockedURI,
        source: cspEvent.sourceFile,
        line: cspEvent.lineNumber,
      });
      sessionStorage.setItem('__gumplyCsp', JSON.stringify(list));
    });
  });
  return context;
}

test('the built app boots, saves, and renders KaTeX/Mermaid with zero CSP violations', async ({ browser }) => {
  const context = await recordingContext(browser);
  const page = await context.newPage();

  await page.goto(`/${SEED}#/Math`, { waitUntil: 'load' });
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 60_000 });
  const editor = page.getByTestId('editor-content');
  await editor.waitFor({ state: 'visible', timeout: 60_000 });
  await page.locator('.katex').first().waitFor({ state: 'attached', timeout: 30_000 });

  // B1-1: edit, save, reload, the edit survives.
  const marker = `CSP-${Date.now()}`;
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(` ${marker}`);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });
  await page.reload({ waitUntil: 'load' });
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });
  expect(await page.getByTestId('editor-content').innerText()).toContain(marker);

  // Mermaid renders too: wait for a real diagram node, not the code-block bar's
  // chevron (an <svg> icon that exists before the lazy Mermaid chunk loads).
  await page.goto(`/${SEED}#/Diagram`, { waitUntil: 'load' });
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });
  await page.locator('[data-testid="mermaid-diagram"] svg g.node').first().waitFor({ state: 'attached', timeout: 30_000 });

  // worker-src lets the file Service Worker in: it must be registered and
  // controlling the page under the CSP.
  const controlled = await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    return Boolean(navigator.serviceWorker.controller);
  });
  expect(controlled).toBe(true);

  // The index carries the shipped policy.
  const response = await context.request.get('/');
  const csp = response.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("object-src 'none'");
  expect(response.headers()['cross-origin-opener-policy']).toBe('same-origin');
  expect(response.headers()['referrer-policy']).toBe('no-referrer');

  const violations = await page.evaluate(() => JSON.parse(sessionStorage.getItem('__gumplyCsp') ?? '[]'));
  expect(violations).toEqual([]);
  await context.close();
});

test('a big graph is laid out by the Rust layout (WASM, in its worker) under the shipped CSP (#tjyfch6t)', async ({ browser }) => {
  // 1,601 linked pages: over the worker threshold (1,500), so the layout runs as WASM in the
  // layout worker, which needs 'wasm-unsafe-eval' in the worker's policy too.
  test.setTimeout(180_000);
  const context = await recordingContext(browser);
  const page = await context.newPage();
  const failures: string[] = [];
  page.on('console', (message) => {
    if (/graph_layout_/.test(message.text())) failures.push(message.text());
  });
  await page.goto('/?engine-seed=1600', { waitUntil: 'load' });
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 60_000 });
  await page.getByTestId('sidebar-graph').click();
  const canvas = page.getByTestId('graph-canvas');
  await canvas.waitFor({ state: 'attached', timeout: 60_000 });
  await expect(canvas).toHaveAttribute('data-graph-layout', 'worker', { timeout: 60_000 });
  // "stopped" on the worker path comes only from the worker's own "done".
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 120_000 });
  await expect(page.getByTestId('graph-layout-failed')).toHaveCount(0);
  expect(failures).toEqual([]);
  const violations = await page.evaluate(() => JSON.parse(sessionStorage.getItem('__gumplyCsp') ?? '[]'));
  expect(violations).toEqual([]);
  await context.close();
});
