import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect, api } from './fixtures';
import { API_URL, E2E_VAULT } from './support/env';
import { expectPageTitle } from './support/ui';

const svg = (label: string): Buffer =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="90"><rect width="120" height="90" fill="#4f46e5"/><text x="10" y="45">${label}</text></svg>`,
  );

async function upload(
  request: import('@playwright/test').APIRequestContext,
  name: string,
): Promise<string> {
  const response = await request.post(`${API_URL}/api/attachments`, {
    multipart: { file: { name, mimeType: 'image/svg+xml', buffer: svg(name) } },
  });
  expect(response.ok()).toBeTruthy();
  return ((await response.json()) as { path: string }).path;
}

test.describe('gallery (#6iqdzmnp)', () => {
  test('shows images from pages and opens the page at the clicked image', async ({ page, vault, request }) => {
    const alps = await upload(request, 'alps.svg');
    const desk = await upload(request, 'desk.svg');
    await vault.seed([
      { title: 'Trips', content: `![[${alps}]]\n` },
      { title: 'Work', content: `![[${desk}]]\n` },
    ]);

    await page.goto('/');
    await page.getByTestId('sidebar-gallery').click();

    await expect(page.getByTestId('gallery-view')).toBeVisible();
    const tiles = page.getByTestId('gallery-tile');
    await expect(tiles).toHaveCount(2);
    await expect(page.locator(`[data-testid="gallery-tile"][data-path="${alps}"]`)).toBeVisible();

    // Hover shows the page the image came from.
    const alpsTile = page.locator(`[data-testid="gallery-tile"][data-path="${alps}"]`);
    await alpsTile.hover();
    await expect(alpsTile.getByText('Trips')).toBeVisible();

    await alpsTile.locator('.gallery-tile-open').click();

    await expectPageTitle(page, 'Trips');
    const image = page.getByTestId('image-block-img').first();
    await expect(image).toHaveAttribute('src', /alps\.svg$/);
    await expect(image).toBeInViewport();
    expect(page.url()).toContain('image=');
  });

  test('an image inside a closed toggle opens the toggle, scrolls to it, and saves nothing', async ({
    page,
    vault,
    request,
  }) => {
    const alps = await upload(request, 'alps.svg');
    await vault.seed([{ title: 'Trips', content: `> [!note]- Photos\n> ![[${alps}]]\n` }]);
    const file = path.join(E2E_VAULT, 'Trips.md');
    const before = readFileSync(file, 'utf8');

    await page.goto('/');
    await page.getByTestId('sidebar-gallery').click();
    await page.locator(`[data-testid="gallery-tile"][data-path="${alps}"] .gallery-tile-open`).click();

    await expectPageTitle(page, 'Trips');
    const image = page.getByTestId('image-block-img').first();
    await expect(image).toBeVisible();
    await expect(image).toBeInViewport();
    // The foldable callout was closed; opening it is view state, so no save.
    await expect(page.locator('[data-testid="callout"]').first()).not.toHaveClass(/is-closed/);
    await page.waitForTimeout(600);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  test('the Cmd+K command opens it', async ({ page }) => {
    await page.goto('/');
    await page.keyboard.press('Control+k');
    const input = page.getByTestId('quick-switcher-input');
    await expect(input).toBeVisible();
    await input.fill('> gallery');
    await page.getByTestId('command-view.gallery').click();
    await expect(page.getByTestId('gallery-view')).toBeVisible();
  });

  test('an empty vault shows the empty state', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('sidebar-gallery').click();
    await expect(page.getByTestId('gallery-empty')).toBeVisible();
  });

  test('filters by search, folder and tag, and keeps them in the hash', async ({ page, vault, request }) => {
    const alps = await upload(request, 'alps.svg');
    const desk = await upload(request, 'desk.svg');
    await vault.seed([{ title: 'Trips' }]);
    const [, work] = await vault.seed([
      { title: 'Alps', parentId: 'Trips', content: `![[${alps}]]\n` },
      { title: 'Work', content: `![[${desk}]]\n` },
    ]);
    await api.updatePage(request, work!.id, { tags: ['travel'] });

    await page.goto('/');
    await page.getByTestId('sidebar-gallery').click();
    const tiles = page.getByTestId('gallery-tile');
    await expect(tiles).toHaveCount(2);

    // Search: the file name narrows the wall, and the filter lands in the URL.
    await page.getByRole('searchbox', { name: /search/i }).fill('desk');
    await expect(page.locator(`[data-testid="gallery-tile"][data-path="${desk}"]`)).toBeVisible();
    await expect(tiles).toHaveCount(1);
    await expect.poll(() => page.url()).toContain('q=desk');

    // Folder: pages under "Trips" (and below) only.
    await page.getByRole('button', { name: /clear/i }).click();
    await expect(tiles).toHaveCount(2);
    await page.getByRole('combobox', { name: /folder/i }).selectOption('Trips');
    await expect(page.locator(`[data-testid="gallery-tile"][data-path="${alps}"]`)).toBeVisible();
    await expect(tiles).toHaveCount(1);
    await expect.poll(() => page.url()).toContain('folder=Trips');

    // Tag: only pages carrying it.
    await page.getByRole('button', { name: /clear/i }).click();
    await page.getByRole('combobox', { name: /tag/i }).selectOption('travel');
    await expect(page.locator(`[data-testid="gallery-tile"][data-path="${desk}"]`)).toBeVisible();
    await expect(tiles).toHaveCount(1);

    // A filter that matches nothing has its own empty state and a way back.
    await page.getByRole('searchbox', { name: /search/i }).fill('no-such-image');
    await expect(page.getByTestId('gallery-no-match')).toBeVisible();
    await page.getByRole('button', { name: /clear/i }).first().click();
    await expect(tiles).toHaveCount(2);
  });

  test('filters survive a reload', async ({ page, vault, request }) => {
    const alps = await upload(request, 'alps.svg');
    const desk = await upload(request, 'desk.svg');
    await vault.seed([
      { title: 'Trips', content: `![[${alps}]]\n` },
      { title: 'Work', content: `![[${desk}]]\n` },
    ]);

    await page.goto('/#gallery?q=desk');
    await expect(page.getByRole('searchbox', { name: /search/i })).toHaveValue('desk');
    await expect(page.getByTestId('gallery-tile')).toHaveCount(1);
    await expect(page.locator(`[data-testid="gallery-tile"][data-path="${desk}"]`)).toBeVisible();
  });

  test('the keyboard moves by column and row, and Enter opens the page', async ({ page, vault, request }) => {
    const alps = await upload(request, 'alps.svg');
    const desk = await upload(request, 'desk.svg');
    const lake = await upload(request, 'lake.svg');
    const peak = await upload(request, 'peak.svg');
    await vault.seed([
      { title: 'Trips', content: `![[${alps}]]\n\n![[${desk}]]\n\n![[${lake}]]\n\n![[${peak}]]\n` },
    ]);

    // Three columns: 1,000 px wide minus the sidebar.
    await page.setViewportSize({ width: 1000, height: 720 });
    await page.goto('/');
    await page.getByTestId('sidebar-gallery').click();
    const tiles = page.getByTestId('gallery-tile');
    await expect(tiles).toHaveCount(4);

    const focusedPath = () =>
      page.evaluate(() => document.activeElement?.closest('[data-testid="gallery-tile"]')?.getAttribute('data-path') ?? null);
    const offsets = () =>
      page.evaluate(() => {
        const view = document.querySelector('[data-testid="gallery-view"]');
        if (!view) return {} as Record<string, [number, number]>;
        const viewRect = view.getBoundingClientRect();
        const out: Record<string, [number, number]> = {};
        for (const tile of Array.from(document.querySelectorAll('[data-testid="gallery-tile"]'))) {
          const rect = tile.getBoundingClientRect();
          out[tile.getAttribute('data-path') ?? ''] = [Math.round(rect.left - viewRect.left), Math.round(rect.top - viewRect.top)];
        }
        return out;
      });

    const first = page.locator('[data-testid="gallery-tile"] .gallery-tile-open').first();
    await first.focus();
    const firstPath = await focusedPath();
    const positions = await offsets();

    // Left/Right follow the item order: a different column.
    await page.keyboard.press('ArrowRight');
    const rightPath = await focusedPath();
    expect(rightPath).not.toBe(firstPath);
    expect(Math.abs(positions[rightPath!]![0] - positions[firstPath!]![0])).toBeGreaterThan(2);

    // Up/Down stay in the same column: with four equal tiles, column 0 holds the first and the fourth.
    await first.focus();
    await page.keyboard.press('ArrowDown');
    const downPath = await focusedPath();
    expect(downPath).not.toBe(firstPath);
    expect(Math.abs(positions[downPath!]![0] - positions[firstPath!]![0])).toBeLessThan(2);
    expect(positions[downPath!]![1]).toBeGreaterThan(positions[firstPath!]![1]);

    await page.keyboard.press('Enter');
    await expect(page.getByTestId('gallery-view')).toHaveCount(0);
    await expect(page.getByTestId('editor')).toBeVisible();
  });

  test('editing an existing page adds and removes its image without a reload', async ({ page, vault, request }) => {
    const [trips] = await vault.seed([{ title: 'Trips', content: 'No image yet\n' }]);
    await page.goto('/');
    await page.getByTestId('sidebar-gallery').click();
    await expect(page.getByTestId('gallery-empty')).toBeVisible();

    const alps = await upload(request, 'alps.svg');
    await api.updatePage(request, trips!.id, { content: `![[${alps}]]\n` });
    await expect(page.getByTestId('gallery-tile')).toHaveCount(1, { timeout: 10_000 });
    await expect(page.locator(`[data-testid="gallery-tile"][data-path="${alps}"]`)).toBeVisible();

    await api.updatePage(request, trips!.id, { content: 'No image yet\n' });
    await expect(page.getByTestId('gallery-tile')).toHaveCount(0, { timeout: 10_000 });
    await expect(page.getByTestId('gallery-empty')).toBeVisible();
  });

  test('a new page with an image appears without a reload', async ({ page, vault, request }) => {
    const alps = await upload(request, 'alps.svg');
    await vault.seed([{ title: 'Trips', content: `![[${alps}]]\n` }]);

    await page.goto('/');
    await page.getByTestId('sidebar-gallery').click();
    await expect(page.getByTestId('gallery-tile')).toHaveCount(1);

    const desk = await upload(request, 'desk.svg');
    await vault.seed([{ title: 'Work', content: `![[${desk}]]\n` }]);

    await expect(page.getByTestId('gallery-tile')).toHaveCount(2, { timeout: 10_000 });
    await expect(page.locator(`[data-testid="gallery-tile"][data-path="${desk}"]`)).toBeVisible();
  });
});
