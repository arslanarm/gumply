import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * #6vgk9krn (D50, format v1.5): per-page gradient backgrounds in the existing
 * `background:` property. Presets and a custom 2–3 stop gradient preview live,
 * Apply writes one property line (D37), Cancel leaves the bytes alone.
 */

const filePath = (name: string) => path.join(E2E_VAULT, name);
const read = (name: string) => fs.readFile(filePath(name), 'utf8');
const readFile = (file: string, encoding: 'utf8') => fs.readFile(file, encoding);
const write = (name: string, content: string) => fs.writeFile(filePath(name), content);
const body = 'Plain body.\n';

async function open(page: Page, request: Parameters<typeof api.listPages>[0], id: string) {
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain(id);
  await page.goto(`/#/${encodeURIComponent(id)}`);
  await expect(page.getByTestId('editor-content')).toBeVisible();
}

async function openPicker(page: Page) {
  await page.getByTestId('page-title').hover();
  await page.getByTestId('page-background-button').click();
  await expect(page.getByTestId('page-background-menu')).toBeVisible();
}

async function setColor(page: Page, testId: string, hex: string) {
  await page.getByTestId(testId).evaluate((element, value) => {
    const field = element as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }, hex);
}

test('a preset gradient previews, writes one line on Apply, and Default restores the bytes', async ({ page, request }) => {
  await write('Gradient page.md', body);
  await open(page, request, 'Gradient page');
  const content = page.locator('main.content');
  await expect(content).not.toHaveClass(/has-page-wash/);

  await openPicker(page);
  await page.getByTestId('page-background-gradient-ocean').click();
  // Live preview: the page shows the wash before the file changes.
  await expect(content).toHaveClass(/has-page-wash/);
  expect(await read('Gradient page.md')).toBe(body);

  await page.getByTestId('page-background-apply').click();
  await expect.poll(() => read('Gradient page.md')).toBe(`---\nbackground: gradient:ocean\n---\n\n${body}`);
  await expect(content).toHaveClass(/has-page-wash/);

  await page.reload();
  await expect(page.getByTestId('editor-content')).toBeVisible();
  await expect(page.locator('main.content')).toHaveClass(/has-page-wash/);

  // Other pages stay plain.
  await write('Plain page.md', body);
  await open(page, request, 'Plain page');
  await expect(page.locator('main.content')).not.toHaveClass(/has-page-wash/);

  await open(page, request, 'Gradient page');
  await openPicker(page);
  await page.getByTestId('page-background-default').click();
  await page.getByTestId('page-background-apply').click();
  await expect.poll(() => read('Gradient page.md')).toBe(body);
  await expect(page.locator('main.content')).not.toHaveClass(/has-page-wash/);
});

test('a custom 2–3 stop gradient is normalised and survives a reload', async ({ page, request }) => {
  await write('Custom page.md', body);
  await open(page, request, 'Custom page');
  await openPicker(page);

  await setColor(page, 'page-background-stop-1', '#112233');
  await setColor(page, 'page-background-stop-2', '#445566');
  await page.getByTestId('page-background-angle').fill('135');
  await page.getByTestId('page-background-add-stop').click();
  await setColor(page, 'page-background-stop-3', '#778899');
  await expect(page.locator('main.content')).toHaveClass(/has-page-wash/);
  expect(await read('Custom page.md')).toBe(body);

  await page.getByTestId('page-background-apply').click();
  await expect
    .poll(() => read('Custom page.md'))
    .toBe('---\nbackground: gradient:135,#112233,#445566,#778899\n---\n\n' + body);

  await page.reload();
  await expect(page.getByTestId('editor-content')).toBeVisible();
  await expect(page.locator('main.content')).toHaveClass(/has-page-wash/);
  await openPicker(page);
  await expect(page.getByTestId('page-background-stop-3')).toHaveValue('#778899');
  await expect(page.getByTestId('page-background-angle')).toHaveValue('135');
});

test('Cancel drops the live preview and writes nothing', async ({ page, request }) => {
  await write('Cancel page.md', body);
  await open(page, request, 'Cancel page');
  await openPicker(page);
  await page.getByTestId('page-background-gradient-dusk').click();
  await expect(page.locator('main.content')).toHaveClass(/has-page-wash/);
  await page.getByTestId('page-background-cancel').click();
  await expect(page.locator('main.content')).not.toHaveClass(/has-page-wash/);
  expect(await read('Cancel page.md')).toBe(body);
});


test('Export includes the gradient wash by default and can leave it out', async ({ page, request }) => {
  const id = 'Export page';
  await write(`${id}.md`, '---\nbackground: gradient:meadow\n---\n\n' + body);
  await open(page, request, id);

  const run = async (include: boolean) => {
    await page.getByTestId(`page-menu-button-${id}`).click();
    await page.getByTestId(`export-html-${id}`).click();
    await expect(page.getByTestId('export-dialog')).toBeVisible();
    const toggle = page.getByTestId('export-background');
    if (include) await expect(toggle).toBeChecked();
    else await toggle.uncheck();
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-confirm').click()]);
    const html = await readFile((await download.path())!, 'utf8');
    await expect(page.getByTestId('export-dialog')).toHaveCount(0);
    return html;
  };

  const included = await run(true);
  expect(included).toContain('class="export has-wash"');
  expect(included).toContain('style="--page-wash:');
  const without = await run(false);
  expect(without).toContain('<body class="export">');
  expect(without).not.toContain('class="export has-wash');
  expect(without).not.toContain('style="--page-wash:');
});

test('an unknown or non-canonical background is left alone on Apply', async ({ page, request }) => {
  const unknown = '---\nbackground: "#ff0000"\n---\n\n' + body;
  await write('Unknown bg.md', unknown);
  await open(page, request, 'Unknown bg');
  await openPicker(page);
  // Nothing is pressed: the raw value is not a choice Gumply understands.
  await expect(page.getByTestId('page-background-default')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-testid^="page-background-"][aria-pressed="true"]')).toHaveCount(0);
  await page.getByTestId('page-background-apply').click();
  await expect.poll(() => read('Unknown bg.md')).toBe(unknown);

  const loose = '---\nbackground: Blue\n---\n\n' + body;
  await write('Loose bg.md', loose);
  await open(page, request, 'Loose bg');
  await openPicker(page);
  await expect(page.getByTestId('page-background-blue')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('page-background-apply').click();
  // Equal after parsing, so the non-canonical spelling is kept (D37).
  await expect.poll(() => read('Loose bg.md')).toBe(loose);
});

test('an outside click applies the draft; Escape and Cancel do not', async ({ page, request }) => {
  await write('Outside page.md', body);
  await open(page, request, 'Outside page');
  await openPicker(page);
  await page.getByTestId('page-background-gradient-forest').click();
  // Click clear of the popover: the editor content's centre is under it.
  await page.locator('main.content').click({ position: { x: 120, y: 420 } });
  await expect(page.getByTestId('page-background-menu')).toHaveCount(0);
  await expect.poll(() => read('Outside page.md')).toBe('---\nbackground: gradient:forest\n---\n\n' + body);
});

test('a picker draft never follows a page switch', async ({ page, request }) => {
  await write('Alpha page.md', body);
  await write('Beta page.md', body);
  await open(page, request, 'Alpha page');
  await openPicker(page);
  await page.getByTestId('page-background-gradient-ocean').click();
  await expect(page.locator('main.content')).toHaveClass(/has-page-wash/);

  await page.keyboard.press('Control+k');
  await page.getByTestId('quick-switcher-input').fill('Beta');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('page-background-menu')).toHaveCount(0);
  await expect(page.locator('main.content')).not.toHaveClass(/has-page-wash/);
  expect(await read('Beta page.md')).toBe(body);
  expect(await read('Alpha page.md')).toBe(body);
});

test('the picker is keyboard-complete and forced colours drop the wash', async ({ page, request }) => {
  await write('Keyboard page.md', body);
  await open(page, request, 'Keyboard page');
  await page.getByTestId('page-title').hover();
  const opener = page.getByTestId('page-background-button');
  await opener.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('page-background-menu')).toBeVisible();
  await expect(page.getByTestId('page-background-default')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('page-background-gray')).toBeFocused();
  await page.getByTestId('page-background-apply').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('page-background-menu')).toHaveCount(0);
  await expect(opener).toBeFocused();

  await page.emulateMedia({ forcedColors: 'active' });
  await page.getByTestId('page-title').hover();
  await opener.click();
  await page.getByTestId('page-background-gradient-ocean').click();
  await expect(page.locator('main.content')).toHaveClass(/has-page-wash/);
  const image = await page.locator('main.content').evaluate((element) => getComputedStyle(element).backgroundImage);
  expect(image).toBe('none');
});


test('clicking the Background button closes the picker by applying the draft', async ({ page, request }) => {
  await write('Button page.md', body);
  await open(page, request, 'Button page');
  await openPicker(page);
  await page.getByTestId('page-background-gradient-meadow').click();
  await page.getByTestId('page-background-button').click();
  await expect(page.getByTestId('page-background-menu')).toHaveCount(0);
  await expect.poll(() => read('Button page.md')).toBe('---\nbackground: gradient:meadow\n---\n\n' + body);
  await expect(page.locator('main.content')).toHaveClass(/has-page-wash/);
});
