import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser } from '@playwright/test';
import { expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';
import { expectPageTitle } from './support/ui';

/**
 * Web embeds in the browser (format v1.7, D51, spec/web-embeds §3.1/§3.2).
 * `.invalid` is a reserved name, so the frame never reaches the internet.
 */
const URL = 'https://web-embed.invalid/page';

test('/web asks for a URL and inserts the canonical iframe line', async ({ page, vault }) => {
  await vault.seed([{ title: 'Sites', content: 'A page about sites.\n' }]);
  await page.goto('/#/Sites');
  await expectPageTitle(page, 'Sites');

  const editor = page.getByTestId('editor-content');
  await editor.getByText('A page about sites').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/web');
  await page.getByTestId('slash-menu-item-web-page').click();

  const dialog = page.getByTestId('web-embed-url-dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input').fill(URL);
  await dialog.locator('input').press('Enter');

  const embed = page.getByTestId('web-embed');
  await expect(embed).toBeVisible();
  const frame = embed.locator('iframe');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  await expect(frame).toHaveAttribute('allow', 'fullscreen');
  await expect(frame).toHaveAttribute('referrerpolicy', 'strict-origin');
  await expect(frame).toHaveAttribute('src', URL);

  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
  const text = await fs.readFile(path.join(E2E_VAULT, 'Sites.md'), 'utf8');
  expect(text).toContain(`<iframe src="${URL}" width="100%" height="400"></iframe>`);
});

test('the per-device switch shows a link card and loads no frame', async ({ page, vault }) => {
  await vault.seed([{ title: 'Off', content: `<iframe src="${URL}" width="100%" height="400"></iframe>\n` }]);
  await page.addInitScript(() => localStorage.setItem("gumply:webEmbeds", "off"));
  await page.goto('/#/Off');
  await expectPageTitle(page, 'Off');
  await expect(page.getByTestId('web-embed-off')).toBeVisible();
  await expect(page.locator('iframe[name^="gumply-embed-"]')).toHaveCount(0);
});

test('the resize handle rewrites only the height', async ({ page, vault }) => {
  await vault.seed([{ title: 'Tall', content: '<iframe src="https://web-embed.invalid/x" width="100%" height="400" sandbox="allow-popups"></iframe>\n' }]);
  await page.goto('/#/Tall');
  await expectPageTitle(page, 'Tall');
  const handle = page.locator('.web-embed-resize');
  await expect(handle).toBeVisible();
  await handle.focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
  const text = await fs.readFile(path.join(E2E_VAULT, 'Tall.md'), 'utf8');
  expect(text).toContain('<iframe src="https://web-embed.invalid/x" width="100%" height="440" sandbox="allow-popups"></iframe>');
});

test("a file's own iframe attributes are replaced by ours", async ({ page, vault }) => {
  await vault.seed([{ title: 'Unsafe', content: `<iframe src="${URL}" sandbox="allow-popups allow-top-navigation" allow="camera" name="x" width="50"></iframe>\n` }]);
  await page.goto('/#/Unsafe');
  await expectPageTitle(page, 'Unsafe');
  const frame = page.getByTestId('web-embed').locator('iframe');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  await expect(frame).toHaveAttribute('allow', 'fullscreen');
  await expect(frame).toHaveAttribute('name', /^gumply-embed-\d+$/);
  await expect(frame).not.toHaveAttribute('width', '50');
});

test('a pasted URL stays a link and offers Embed; Embed replaces it', async ({ page, vault }) => {
  await vault.seed([{ title: 'Paste', content: 'A page about pasting.\n' }]);
  await page.goto('/#/Paste');
  await expectPageTitle(page, 'Paste');
  const editor = page.getByTestId('editor-content');
  await editor.getByText('A page about pasting').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');

  await page.getByTestId('editor-content').evaluate((_element, url) => {
    const data = new DataTransfer();
    data.setData('text/plain', url);
    document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, URL);

  const chip = page.getByTestId('web-embed-paste-chip');
  await expect(chip).toBeVisible();
  // It is still a link until Embed is chosen.
  await expect(editor.locator('a', { hasText: URL })).toHaveCount(1);
  await chip.getByTestId('web-embed-paste-embed').click();
  await expect(page.getByTestId('web-embed')).toBeVisible();
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
  const text = await fs.readFile(path.join(E2E_VAULT, 'Paste.md'), 'utf8');
  expect(text).toContain(`<iframe src="${URL}" width="100%" height="400"></iframe>`);
  expect(text).not.toContain('](https://web-embed.invalid/page)');
});


test('search finds the embed by its URL', async ({ page, vault }) => {
  await vault.seed([{ title: 'Linkable', content: `<iframe src="${URL}/deep/page"></iframe>\n` }]);
  await page.goto('/');
  const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
  await page.keyboard.press(`${MOD}+k`);
  const input = page.getByTestId('quick-switcher-input');
  await expect(input).toBeFocused();
  await page.keyboard.type('web-embed.invalid');
  const row = page.getByTestId('search-result-Linkable');
  await expect(row).toBeVisible();
  // §3.7: only the URL is indexed, not the tag or attribute names.
  await input.fill('');
  await page.keyboard.type('sandbox');
  await expect(page.getByTestId('search-result-Linkable')).toHaveCount(0);
  await input.fill('');
  await page.keyboard.type('iframe');
  await expect(page.getByTestId('search-result-Linkable')).toHaveCount(0);
});

test('Tab leaves the embed frame', async ({ page, vault }) => {
  await vault.seed([{ title: 'Tabs', content: `<iframe src="${URL}"></iframe>\n` }]);
  await page.goto('/#/Tabs');
  await expectPageTitle(page, 'Tabs');
  const frame = page.getByTestId('web-embed').locator('iframe');
  await frame.focus();
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('IFRAME');
  await page.keyboard.press('Tab');
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe('IFRAME');
});

async function openOffline(browser: Browser, file: string) {
  const context = await browser.newContext({ offline: true });
  await context.route(/^(?!file:)/, (route) => route.abort());
  const viewer = await context.newPage();
  await viewer.goto(pathToFileURL(file).href);
  return { context, viewer };
}

test('the HTML export has the link card and no iframe', async ({ page, browser, vault }) => {
  await vault.seed([{ title: 'Export site', content: `<iframe src="${URL}"></iframe>\n` }]);
  await page.goto('/#/Export%20site');
  await expectPageTitle(page, 'Export site');
  await page.getByTestId('page-menu-button-Export site').click();
  await page.getByTestId('export-html-Export site').click();
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-confirm').click()]);
  const target = test.info().outputPath('Export site.html');
  await download.saveAs(target);
  const { context, viewer } = await openOffline(browser, target);
  try {
    const card = viewer.locator('.export-body .web-embed, .web-embed').first();
    await expect(card).toBeVisible();
    await expect(card.locator('a')).toHaveAttribute('href', URL);
    await expect(viewer.locator('iframe')).toHaveCount(0);
  } finally {
    await context.close();
  }
});


test("a frame that never loads shows the failed card", async ({ page, vault }) => {
  await page.addInitScript(() => {
    (window as unknown as { __gumplyWebEmbedLoadTimeout?: number }).__gumplyWebEmbedLoadTimeout = 600;
  });
  await page.route('**://timeout.web-embed.invalid/**', () => new Promise(() => undefined));
  await vault.seed([{ title: 'Slow', content: '<iframe src="https://timeout.web-embed.invalid/page"></iframe>\n' }]);
  await page.goto('/#/Slow');
  await expectPageTitle(page, 'Slow');
  await expect(page.getByTestId('web-embed-card')).toContainText("This page didn't load", { timeout: 10_000 });
});

test('dragging the bottom edge sets the height', async ({ page, vault }) => {
  await vault.seed([{ title: 'Drag', content: `<iframe src="${URL}" width="100%" height="400"></iframe>\n` }]);
  await page.goto('/#/Drag');
  await expectPageTitle(page, 'Drag');
  const handle = page.locator('.web-embed-resize');
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 80, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
  const text = await fs.readFile(path.join(E2E_VAULT, 'Drag.md'), 'utf8');
  expect(text).toMatch(/<iframe src="https:\/\/web-embed\.invalid\/page" width="100%" height="[45]\d\d"><\/iframe>/);
  expect(text).not.toContain('height="400"');
});

test('offline retries a failed embed once; a loaded frame is not remounted', async ({ page, vault }) => {
  const working = 'https://working.web-embed.invalid/x';
  const failing = 'https://failing.web-embed.invalid/x';
  await page.route('**://working.web-embed.invalid/**', (route) => route.fulfill({ contentType: 'text/html', body: '<p>ok</p>' }));
  let fails = 0;
  await page.route('**://failing.web-embed.invalid/**', () => {
    fails += 1;
    return new Promise(() => undefined);
  });
  await page.addInitScript(() => {
    (window as unknown as { __gumplyWebEmbedLoadTimeout?: number }).__gumplyWebEmbedLoadTimeout = 400;
  });
  await vault.seed([{ title: 'Mixed', content: `<iframe src="${working}"></iframe>\n\n<iframe src="${failing}"></iframe>\n` }]);
  await page.goto('/#/Mixed');
  await expectPageTitle(page, 'Mixed');
  // The working frame loaded; the failing one shows the card after the short timeout.
  await expect(page.getByTestId('web-embed-card')).toBeVisible({ timeout: 5000 });
  await page.evaluate(() => {
    (document.querySelector('iframe[name^="gumply-embed-"]') as unknown as { __marker: string }).__marker = 'keep';
  });

  await page.context().setOffline(true);
  const before = fails;
  await page.context().setOffline(false);
  await expect.poll(() => fails, { timeout: 5000 }).toBe(before + 1);
  await page.waitForTimeout(1200);
  expect(fails).toBe(before + 1);
  expect(await page.evaluate(() => (document.querySelector('iframe[name^="gumply-embed-"]') as unknown as { __marker?: string })?.__marker)).toBe('keep');
});

test('an iframe followed directly by text stays one raw block and round-trips', async ({ page, vault }) => {
  const content = `<iframe src="${URL}"></iframe>\ntext stays\n\nAnother paragraph.\n`;
  await vault.seed([{ title: 'Adjacent', content }]);
  await page.goto('/#/Adjacent');
  await expectPageTitle(page, 'Adjacent');
  // Not an embed: the two lines are one type-6 HTML block.
  await expect(page.getByTestId('web-embed')).toHaveCount(0);
  const editor = page.getByTestId('editor-content');
  await editor.getByText('Another paragraph').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' edited');
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
  const saved = await fs.readFile(path.join(E2E_VAULT, 'Adjacent.md'), 'utf8');
  expect(saved).toContain(`<iframe src="${URL}"></iframe>\ntext stays\n`);
  expect(saved).not.toContain(`</iframe>\n\ntext stays`);
});

test('an off-screen lazy embed is not failed before it loads', async ({ page, vault }) => {
  const long = Array.from({ length: 150 }, (_, index) => `Paragraph ${index}.`).join('\n\n');
  await page.route('**://lazy.web-embed.invalid/**', (route) => route.fulfill({ contentType: 'text/html', body: '<p>ok</p>' }));
  await page.addInitScript(() => {
    (window as unknown as { __gumplyWebEmbedLoadTimeout?: number }).__gumplyWebEmbedLoadTimeout = 400;
  });
  await vault.seed([{ title: 'Lazy', content: `${long}\n\n<iframe src="https://lazy.web-embed.invalid/x"></iframe>\n` }]);
  await page.goto('/#/Lazy');
  await expectPageTitle(page, 'Lazy');

  // Far below the fold: no load, and no "didn't load" card either.
  await page.waitForTimeout(1200);
  await expect(page.getByTestId('web-embed-card')).toHaveCount(0);

  const embed = page.getByTestId('web-embed');
  await embed.scrollIntoViewIfNeeded();
  await expect(embed.locator('iframe')).toBeVisible();
  await page.waitForTimeout(800);
  await expect(page.getByTestId('web-embed-card')).toHaveCount(0);
});

test('New website page creates gumply-web and the switch shows the notes', async ({ page, vault }) => {
  await page.goto('/');
  await page.getByTestId('new-website-button').click();
  const dialog = page.getByTestId('web-embed-url-dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input').fill('https://site.web-embed.invalid/page');
  await dialog.locator('input').press('Enter');

  await expect(page.getByTestId('website-page')).toBeVisible();
  // The new page's host title opens for naming; commit it before using the bar.
  // Wait for that input: under load a blind Enter can still hit the sidebar's
  // "New website page" button and reopen the empty URL dialog instead.
  const titleInput = page.getByTestId('page-title-input');
  await titleInput.waitFor();
  await expect(titleInput).toBeFocused();
  await titleInput.press('Enter');
  const file = path.join(E2E_VAULT, 'site.web-embed.invalid.md');
  await expect.poll(async () => fs.readFile(file, 'utf8').catch(() => '')).toContain('gumply-web: https://site.web-embed.invalid/page');

  await page.getByTestId('website-page-mode-notes').click();
  const editor = page.getByTestId('editor-content');
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.type('Notes about the site.');
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
  const saved = await fs.readFile(file, 'utf8');
  expect(saved).toContain('gumply-web: https://site.web-embed.invalid/page');
  expect(saved).toContain('Notes about the site.');
  void vault;
});

test('a slow New website creation does not hand focus back to the button or reopen the dialog', async ({ page }) => {
  // Hold the create open on a promise the test controls, so the focus hand-back window is deterministic.
  let releaseCreate!: () => void;
  const heldCreate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  await page.route('**/api/pages', async (route) => {
    if (route.request().method() === 'POST') await heldCreate;
    await route.continue();
  });
  await page.goto('/');
  await page.getByTestId('new-website-button').click();
  const dialog = page.getByTestId('web-embed-url-dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input').fill('https://site.web-embed.invalid/slow');
  await dialog.locator('input').press('Enter');
  await expect(dialog).toHaveCount(0);

  // One frame after the dialog closed: its fallback microtask has run, the page
  // is still not created (the POST is held). Read focus once, don't poll.
  const active = await page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        requestAnimationFrame(() => {
          const element = document.activeElement;
          resolve(element instanceof HTMLElement ? (element.dataset.testid ?? element.tagName) : "");
        });
      }),
  );
  // The trigger must not get focus back, and keyboard focus must not be stranded on <body> (#fw97pkjh).
  expect(active).not.toBe('new-website-button');
  expect(active).not.toBe('BODY');

  // Enter while the POST is still held must not re-open the URL dialog.
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);

  releaseCreate();
  await expect(page.getByTestId('website-page')).toBeVisible();
  await expect(page.getByTestId('page-title-input')).toBeFocused();
});

test('a failed New website creation still moves focus into the main region, never body', async ({ page }) => {
  await page.route('**/api/pages', async (route) => {
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) });
      return;
    }
    await route.continue();
  });
  await page.goto('/');
  await page.getByTestId('new-website-button').click();
  const dialog = page.getByTestId('web-embed-url-dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input').fill('https://site.web-embed.invalid/fail');
  await dialog.locator('input').press('Enter');
  await expect(dialog).toHaveCount(0);
  const active = () =>
    page.evaluate(() => {
      const element = document.activeElement;
      return element instanceof HTMLElement ? (element.dataset.testid ?? element.tagName) : "";
    });
  await expect(page.getByRole('alert')).toBeVisible();
  await expect.poll(active).not.toBe('BODY');
});

test('Show a website adds one gumply-web line and Show as normal restores the bytes', async ({ page, vault }) => {
  void vault;
  const original = '---\n# keep this comment\nzz-custom: 1\n---\nBody text.\n';
  const file = path.join(E2E_VAULT, 'Host.md');
  await fs.writeFile(file, original);
  await page.goto('/#/Host');
  await expectPageTitle(page, 'Host');

  await page.getByTestId('page-more-button').click();
  await page.getByTestId('page-show-website').click();
  const dialog = page.getByTestId('web-embed-url-dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('input').fill('https://site.web-embed.invalid/x');
  await dialog.locator('input').press('Enter');
  const addedExpected = original.replace('\n---\n', '\ngumply-web: https://site.web-embed.invalid/x\n---\n');
  await expect.poll(async () => fs.readFile(file, 'utf8').catch(() => ''), { timeout: 15_000 }).toBe(addedExpected);
  expect(await fs.readFile(file, 'utf8')).toBe(addedExpected);

  await page.getByTestId('page-more-button').click();
  await page.getByTestId('page-show-normal').click();
  await expect.poll(async () => fs.readFile(file, 'utf8').catch(() => ''), { timeout: 15_000 }).toBe(original);
});

test('a website page exports the title, a link card and the notes, with no iframe', async ({ page, browser, vault }) => {
  void vault;
  const file = path.join(E2E_VAULT, 'Export site.md');
  await fs.writeFile(file, '---\ngumply-web: https://site.web-embed.invalid/x\n---\nNotes for the export.\n');
  await page.goto('/');
  await expect(page.getByTestId('page-item-Export site')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('page-item-Export site').click();
  await expectPageTitle(page, 'Export site');
  await page.getByTestId('page-menu-button-Export site').click();
  await page.getByTestId('export-html-Export site').click();
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-confirm').click()]);
  const target = test.info().outputPath('Export site page.html');
  await download.saveAs(target);
  const { context, viewer } = await openOffline(browser, target);
  try {
    await expect(viewer.locator('.export-title')).toHaveText('Export site');
    const card = viewer.locator('.web-embed').first();
    await expect(card).toContainText('site.web-embed.invalid');
    await expect(card.locator('a')).toHaveAttribute('href', 'https://site.web-embed.invalid/x');
    await expect(viewer.locator('.export-body')).toContainText('Notes for the export.');
    await expect(viewer.locator('iframe')).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('a preview of a website page shows its notes, never a frame', async ({ page, vault }) => {
  await vault.seed([
    { title: 'Site', content: '---\ngumply-web: https://site.web-embed.invalid/x\n---\nSite notes here.\n' },
    { title: 'Host', content: 'Before.\n\n![[Site]]\n\nAfter.\n' },
  ]);
  await page.goto('/#/Host');
  await expectPageTitle(page, 'Host');
  await expect(page.getByText('Site notes here.')).toBeVisible();
  await expect(page.locator('.website-page')).toHaveCount(0);
  await expect(page.locator('iframe[name^="gumply-embed-"]')).toHaveCount(0);
});
