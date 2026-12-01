import { expect, test } from './fixtures';

/**
 * #dymugmuk (P3): Turn into → Gallery / Carousel / Images is disabled (not a silent no-op) on a
 * block that holds no images.
 */
test('image-block Turn into entries are disabled on a text paragraph', async ({ page, vault }) => {
  await vault.seed([{ title: 'Plain', content: 'Before.\n' }]);
  await page.goto('/#/Plain');
  const body = page.getByTestId('editor-content');
  await body.getByText('Before.', { exact: true }).hover();
  await expect(page.getByTestId('block-gutter')).toBeVisible();
  await page.getByTestId('block-handle').click();
  await expect(page.getByTestId('block-menu')).toBeVisible();
  for (const kind of ['gallery', 'carousel', 'images']) {
    await expect(page.getByTestId(`block-turn-into-${kind}`)).toBeDisabled();
  }
  // A normal entry stays usable.
  await expect(page.getByTestId('block-turn-into-h1')).toBeEnabled();
});
