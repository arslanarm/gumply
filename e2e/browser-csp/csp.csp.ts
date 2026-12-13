import { expect, test } from '@playwright/test';

/**
 * B7: the static browser build runs under the shipped CSP with zero violations.
 * Covers the B1-1 edit→save→reload path and pages that render KaTeX and Mermaid.
 */

const SEED = '?engine-seed=1&engine-fixture=csp';

test('the built app boots, saves, and renders KaTeX/Mermaid with zero CSP violations', async ({ browser }) => {
  const context = await browser.newContext();
  await context.addInitScript(() => {
    // sessionStorage survives the reloads/navigations of this test.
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

  // #w7jv4dwx: the Rust smoke module ships in the build and compiles under
  // 'wasm-unsafe-eval' (no violation is logged below).
  const hashes = await page.evaluate(async () => {
    const smoke = (await (window as unknown as { __gumplyWasmSmoke: () => Promise<{ fnv1a32(bytes: Uint8Array): number }> }).__gumplyWasmSmoke());
    return [smoke.fnv1a32(new Uint8Array()), smoke.fnv1a32(new TextEncoder().encode('foobar'))];
  });
  expect(hashes).toEqual([0x811c9dc5, 0xbf9cf968]);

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
