import { expect, test } from './fixtures';
import { API_URL } from './support/env';
import { expectPageTitle } from './support/ui';

/**
 * #dymugmuk (P2): a gallery tile double-click opens the in-app viewer at that
 * image, and the block's images are part of the page's ←/→ sequence in page
 * order (the block's own order, not the masonry order). A single click selects
 * the block, as a carousel slide does.
 */

const svg = (label: string, fill: string): Buffer =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="120" height="90"><rect width="120" height="90" fill="${fill}"/><text x="10" y="45">${label}</text></svg>`);

async function upload(request: import('@playwright/test').APIRequestContext, name: string, fill: string): Promise<string> {
  const response = await request.post(`${API_URL}/api/attachments`, {
    multipart: { file: { name, mimeType: 'image/svg+xml', buffer: svg(name, fill) } },
  });
  expect(response.ok()).toBeTruthy();
  return ((await response.json()) as { path: string }).path;
}

const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

test('a gallery tile opens the viewer at its image and the block joins the page sequence', async ({ page, vault, request }) => {
  const one = await upload(request, 'one.svg', '#2563eb');
  const two = await upload(request, 'two.svg', '#16a34a');
  const three = await upload(request, 'three.svg', '#d97706');
  await vault.seed([{ title: 'Wall', content: `> [!gallery] Wall\n> ![[${one}]]\n> ![[${two}]]\n> ![[${three}]]\n` }]);
  await page.goto('/#/Wall');
  await expectPageTitle(page, 'Wall');

  const tiles = page.getByTestId('gallery-block-tile');
  const gallery = page.getByTestId('image-gallery');
  await expect(tiles).toHaveCount(3);
  const viewer = page.getByTestId('image-viewer');
  await expect(viewer).toBeHidden();

  // A single click selects the block (as a carousel slide does); it does not open the viewer.
  await tiles.nth(1).getByRole('button', { name: nameOf(two) }).click();
  await expect(gallery).toHaveClass(/is-selected/);
  await expect(viewer).toBeHidden();

  // A double-click opens the viewer on that image, with the block's order and count.
  await tiles.nth(1).getByRole('button', { name: nameOf(two) }).dblclick();
  await expect(viewer).toBeVisible();
  await expect(page.getByTestId('image-viewer-position')).toHaveText('2 of 3');
  await expect(page.getByTestId('image-viewer-name')).toHaveText(nameOf(two));

  // ←/→ follow page order.
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('image-viewer-name')).toHaveText(nameOf(three));
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('image-viewer-name')).toHaveText(nameOf(two));
  await page.keyboard.press('Escape');

  // The right-click menu offers Open image, and it opens the same sequence at that tile.
  await tiles.nth(2).click({ button: 'right' });
  await expect(page.getByTestId('editor-context-menu')).toBeVisible();
  await page.getByTestId('context-open-image').click();
  await expect(viewer).toBeVisible();
  await expect(page.getByTestId('image-viewer-position')).toHaveText('3 of 3');
  await expect(page.getByTestId('image-viewer-name')).toHaveText(nameOf(three));
});

test('a duplicate image opens at the clicked tile, not the first image with that source', async ({ page, vault, request }) => {
  const red = await upload(request, 'red.svg', '#dc2626');
  const green = await upload(request, 'green.svg', '#16a34a');
  const blue = await upload(request, 'blue.svg', '#2563eb');
  const gold = await upload(request, 'gold.svg', '#ca8a04');
  const content = [
    'Top.',
    `![[${red}]]`,
    '',
    '> [!gallery] Wall',
    `> ![[${green}]]`,
    `> ![[${red}]]`,
    `> ![[${blue}]]`,
    '',
    '> [!carousel] Strip',
    `> ![[${gold}]]`,
    `> ![[${red}]]`,
    '',
  ].join('\n');
  await vault.seed([{ title: 'Dupes', content }]);
  await page.goto('/#/Dupes');
  await expectPageTitle(page, 'Dupes');

  const tiles = page.getByTestId('gallery-block-tile');
  await expect(tiles).toHaveCount(3);
  // Page order: standalone red, then green, red, blue, then gold, red.
  await tiles.nth(1).getByRole('button', { name: nameOf(red) }).dblclick();
  const viewer = page.getByTestId('image-viewer');
  await expect(viewer).toBeVisible();
  await expect(page.getByTestId('image-viewer-position')).toHaveText('3 of 6');
  await expect(page.getByTestId('image-viewer-name')).toHaveText(nameOf(red));
});
