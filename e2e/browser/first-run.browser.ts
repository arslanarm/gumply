import { expect, test, type BrowserContext } from '@playwright/test';

/**
 * B4: a fresh browser profile offers the empty/demo choice, both paths reach
 * an editor, and the 7-day export reminder appears (and not for a synced
 * vault). No account, no network after the static files.
 */

async function freshProfile(context: BrowserContext): Promise<void> {
  // Each test gets a new context: a genuinely first visit (no localStorage/OPFS).
  await context.clearCookies();
}

test.describe('B4: anonymous start', () => {
  test('a fresh profile shows the choice; empty reaches an editor', async ({ browser }) => {
    const context = await browser.newContext();
    await freshProfile(context);
    const page = await context.newPage();
    await page.goto('/', { waitUntil: 'load' });

    await expect(page.getByTestId('browser-first-run')).toBeVisible();
    await expect(page.getByTestId('browser-start-empty')).toBeVisible();
    await expect(page.getByTestId('browser-start-demo')).toBeVisible();

    await page.getByTestId('browser-start-empty').click();
    await expect(page.getByTestId('browser-persist-result')).toBeVisible();
    await page.getByTestId('browser-first-run-continue').click();

    await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 60_000 });
    await expect(page.getByTestId('empty-state')).toBeVisible({ timeout: 30_000 });

    // The empty path still reaches an editor: create the first page and type.
    await page.getByTestId('empty-new-page').click();
    const editor = page.getByTestId('editor-content');
    await editor.waitFor({ state: 'visible', timeout: 60_000 });
    await editor.click();
    await page.keyboard.type('B4 empty page works');
    await expect(editor).toContainText('B4 empty page works');
    await context.close();
  });

  test('the demo path seeds the demo vault and opens a page', async ({ browser }) => {
    const context = await browser.newContext();
    await freshProfile(context);
    const page = await context.newPage();
    await page.goto('/', { waitUntil: 'load' });

    await page.getByTestId('browser-start-demo').click();
    await expect(page.getByTestId('browser-persist-result')).toBeVisible();
    await page.getByTestId('browser-first-run-continue').click();

    await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 60_000 });
    await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });
    // Prove it is the demo, not just any editor: the demo's Welcome page.
    await expect(page.getByTestId('page-tree')).toContainText(/Welcome|Добро пожаловать/);
    await context.close();
  });

  test('a refused persist() shows the warning', async ({ browser }) => {
    const context = await browser.newContext();
    // Force the browser's answer to "no" (the real one varies by environment).
    await context.addInitScript(() => {
      try {
        Object.defineProperty(navigator.storage, 'persist', { value: async () => false, configurable: true });
      } catch {
        // ignore: the test then relies on the environment's answer
      }
    });
    const page = await context.newPage();
    await page.goto('/', { waitUntil: 'load' });
    await page.getByTestId('browser-start-empty').click();
    await expect(page.getByTestId('browser-persist-result')).toContainText(/refused|clear|хранить/i);
    await context.close();
  });

  test('the export reminder appears after 7 days, and not for a synced vault', async ({ browser }) => {
    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const context = await browser.newContext();
    // Pass the timestamp in: an init script's closure variables are not serialized.
    await context.addInitScript((firstSeen: number) => {
      localStorage.setItem('gumply:browser-started', '1');
      localStorage.setItem('gumply:first-seen', String(firstSeen));
    }, eightDaysAgo);
    const page = await context.newPage();
    await page.goto('/?engine-seed=2', { waitUntil: 'load' });
    await expect(page.getByTestId('export-reminder')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('export-reminder-text')).toContainText(/never|не выполнялся/i);
    await page.getByTestId('export-reminder-dismiss').click();
    await expect(page.getByTestId('export-reminder')).toHaveCount(0);
    // Dismissal is a snooze and survives a reload (until 7 days pass).
    await page.reload({ waitUntil: 'load' });
    await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 60_000 });
    await expect(page.getByTestId('export-reminder')).toHaveCount(0);
    await context.close();

    const syncedContext = await browser.newContext();
    await syncedContext.addInitScript(() => {
      localStorage.setItem('gumply:browser-started', '1');
      localStorage.setItem('gumply:first-seen', String(Date.now() - 8 * 24 * 60 * 60 * 1000));
      localStorage.setItem('gumply:browser-synced', '1');
    });
    const synced = await syncedContext.newPage();
    await synced.goto('/?engine-seed=2', { waitUntil: 'load' });
    await synced.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 60_000 });
    await expect(synced.getByTestId('export-reminder')).toHaveCount(0);
    await syncedContext.close();
  });
});
