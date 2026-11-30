import { test, expect } from './fixtures';
import { API_URL } from './support/env';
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

    await alpsTile.getByRole('button', { name: /alps\.svg/ }).click();

    await expectPageTitle(page, 'Trips');
    const image = page.getByTestId('image-block-img').first();
    await expect(image).toHaveAttribute('src', /alps\.svg$/);
    await expect(image).toBeInViewport();
    expect(page.url()).toContain('image=');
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
});
