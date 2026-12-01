import { expect, test } from './fixtures';
import { API_URL } from './support/env';
import { expectPageTitle } from './support/ui';

/**
 * #dymugmuk (P2): a gallery block's tiles open the in-app viewer at that image, and the block's
 * images are part of the page's ←/→ sequence in the block's own order (not the masonry order).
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
  await expect(tiles).toHaveCount(3);
  const viewer = page.getByTestId('image-viewer');
  await expect(viewer).toBeHidden();

  // Click the second tile: the viewer opens on that image, with the block's order and count.
  await tiles.nth(1).getByRole('button', { name: nameOf(two) }).click();
  await expect(viewer).toBeVisible();
  await expect(page.getByTestId('image-viewer-position')).toHaveText('2 of 3');
  await expect(page.getByTestId('image-viewer-name')).toHaveText(nameOf(two));

  // ←/→ stay inside the block.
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
