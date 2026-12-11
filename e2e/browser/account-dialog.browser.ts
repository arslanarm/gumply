import { expect, test } from '@playwright/test';

/**
 * #f8xv89dz: the browser "Gumply account" dialog.
 *
 * - Its header (and Close) stays where it is when the dialog grows. "Ready" shows before the
 *   device and vault lists load; when they arrive the dialog gets taller. Centred, its header
 *   moved, and a Close click aimed just before could land on the title (#8td66vfk, Firefox).
 * - Escape closes it.
 *
 * No account is needed: the signed-out dialog has the same frame. Growing its body by a list's
 * height stands in for the lists arriving.
 */
test.describe('Gumply account dialog', () => {
  test('Close stays put when the dialog grows, and Escape closes it', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto('/', { waitUntil: 'load' });
    await page.getByTestId('browser-start-demo').click();
    await page.getByTestId('browser-first-run-continue').click();
    await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });

    await page.getByTestId('settings-button').click();
    await page.getByTestId('settings-account').click();
    const dialog = page.getByTestId('browser-account');
    await expect(dialog).toBeVisible();
    const close = page.getByTestId('browser-account-close');

    // The dialog animates in: wait until Close is stable (a trial click waits for that) before
    // reading its box, and again after the dialog grows.
    await close.click({ trial: true });
    const before = await close.boundingBox();
    // The device and vault lists arriving: the dialog's content gets taller.
    await dialog.evaluate((element) => {
      const grown = document.createElement('div');
      grown.setAttribute('data-testid', 'grown-lists');
      grown.style.height = '320px';
      element.appendChild(grown);
    });
    await expect(page.getByTestId('grown-lists')).toBeAttached();
    await close.click({ trial: true });
    const after = await close.boundingBox();
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    // Centred, it would move up by half the growth (about 160 px); top-aligned it doesn't move.
    expect(Math.abs(after!.y - before!.y)).toBeLessThan(0.5);
    expect(Math.abs(after!.x - before!.x)).toBeLessThan(0.5);

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await context.close();
  });
});
