import { test, expect } from './fixtures';
import { API_URL } from './support/env';
import { expectPageTitle } from './support/ui';

const svg = (label: string, fill: string): Buffer =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="90"><rect width="120" height="90" fill="${fill}"/><text x="10" y="45">${label}</text></svg>`,
  );

async function upload(
  request: import('@playwright/test').APIRequestContext,
  name: string,
  fill: string,
): Promise<string> {
  const response = await request.post(`${API_URL}/api/attachments`, {
    multipart: { file: { name, mimeType: 'image/svg+xml', buffer: svg(name, fill) } },
  });
  expect(response.ok()).toBeTruthy();
  return ((await response.json()) as { path: string }).path;
}

/** The attachments folder is not wiped between tests, so the server may have renamed the file. */
const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** #tefrwj7j: images open large in the in-app viewer, not the system image app. */
test.describe('in-app image viewer (#tefrwj7j)', () => {
  test('opens from the Gallery in its filtered order, zooms, steps and returns focus on Escape', async ({
    page,
    vault,
    request,
  }) => {
    const harbour = await upload(request, 'harbour.svg', '#2563eb');
    const meadow = await upload(request, 'meadow.svg', '#16a34a');
    await vault.seed([
      { title: 'Trips', content: `![[${harbour}]]\n\n![[${meadow}]]\n` },
    ]);

    await page.goto('/');
    await page.getByTestId('sidebar-gallery').click();
    const viewer = page.getByTestId('image-viewer');
    await expect(viewer).toBeHidden();

    const opener = page.locator(`[data-testid="gallery-tile"][data-path="${harbour}"] [data-testid="gallery-open-image"]`);
    await opener.click();

    await expect(viewer).toBeVisible();
    await expect(viewer).toHaveAttribute('role', 'dialog');
    await expect(viewer).toHaveAttribute('aria-modal', 'true');
    await expect(page.getByTestId('image-viewer-name')).toHaveText(nameOf(harbour));
    // The Gallery handed over its two filtered tiles.
    await expect(page.getByTestId('image-viewer-position')).toHaveText(/\d+ of 2/);

    // Zoom in, then fit again with 0.
    const image = page.getByTestId('image-viewer-img');
    await image.hover();
    await page.mouse.wheel(0, -120);
    await expect(image).not.toHaveAttribute('style', /scale\(1\)/);
    await page.keyboard.press('0');
    await expect(image).toHaveAttribute('style', /scale\(1\)/);

    // Arrow to the next image in the same order.
    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('image-viewer-name')).toHaveText(nameOf(meadow));

    // Escape closes it and gives focus back to the button that opened it.
    await page.keyboard.press('Escape');
    await expect(viewer).toBeHidden();
    await expect(opener).toBeFocused();
  });

  test('opens from a page by double-click, steps through its images and Esc closes it', async ({
    page,
    vault,
    request,
  }) => {
    const harbour = await upload(request, 'harbour.svg', '#2563eb');
    const meadow = await upload(request, 'meadow.svg', '#16a34a');
    await vault.seed([{ title: 'Trips', content: `![[${harbour}]]\n\n![[${meadow}]]\n` }]);

    await page.goto('/#/Trips');
    await expectPageTitle(page, 'Trips');
    const blocks = page.getByTestId('image-block-img');
    await expect(blocks).toHaveCount(2);

    await blocks.first().dblclick();
    const viewer = page.getByTestId('image-viewer');
    await expect(viewer).toBeVisible();
    await expect(page.getByTestId('image-viewer-name')).toHaveText(nameOf(harbour));

    await page.getByTestId('image-viewer-zoom-in').click();
    await expect(page.getByTestId('image-viewer-img')).toHaveAttribute('style', /scale\(1\.25\)/);

    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('image-viewer-name')).toHaveText(nameOf(meadow));
    // A page image has no Gallery page to go to.
    await expect(page.getByTestId('image-viewer-go-to-page')).toHaveCount(0);

    await page.keyboard.press('Escape');
    await expect(viewer).toBeHidden();
    // Focus is not left on <body>.
    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');
  });
});
