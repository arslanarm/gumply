import { expect, test } from './fixtures';

/**
 * #e6zd94ma: a render error must never blank the whole app. The test-only
 * `?__gumplyRenderCrash` hook throws once during render; the root boundary
 * shows the error name and Reload comes back to a working app. The desktop's
 * "Open logs" button stays hidden in the browser.
 */

test('a render error shows the root boundary, and Reload recovers', async ({ page }) => {
  // Explicit waitUntil: the app will not boot normally behind the forced error.
  await page.goto('/?__gumplyRenderCrash=1', { waitUntil: 'domcontentloaded' });

  const boundary = page.getByTestId('root-error');
  await boundary.waitFor();
  await expect(boundary).toContainText('Something went wrong');
  await expect(page.getByTestId('root-error-name')).toHaveText('Error');
  await expect(page.getByTestId('root-error-open-logs')).toHaveCount(0);

  // The hook took itself out of the address bar, so a reload is a normal start.
  expect(new URL(page.url()).searchParams.has('__gumplyRenderCrash')).toBe(false);

  await page.getByTestId('root-error-reload').click();
  await page.getByTestId('page-tree').waitFor();
  await expect(page.getByTestId('root-error')).toHaveCount(0);
  await expect(page.getByTestId('sidebar')).toBeVisible();
});
