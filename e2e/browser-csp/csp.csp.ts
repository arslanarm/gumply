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

  // Mermaid renders too.
  await page.goto(`/${SEED}#/Diagram`, { waitUntil: 'load' });
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });
  await page.locator('[data-testid="editor-content"] svg').first().waitFor({ state: 'attached', timeout: 30_000 });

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
