import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * #g2zntfs8: a file deleted outside Gumply and re-created at the same path
 * must come back on the next refresh, as an edit does, instead of leaving the
 * open page on "This page doesn't exist" while the sidebar lists it. Synthetic
 * vault; a plain folder (C1) and a single file (D1) from the hunt.
 */

const notFound = (page: import('@playwright/test').Page) => page.getByTestId('page-not-found');

test('#g2zntfs8: a single file deleted outside and re-created at the same path loads again', async ({ page, vault }) => {
  const [plan] = await vault.seed([{ title: 'Plan', content: 'Original body.\n' }]);
  await page.goto(`/#/${plan.id}`);
  await expect(page.getByTestId('editor-content')).toContainText('Original body.');

  rmSync(path.join(E2E_VAULT, 'Plan.md'));
  await expect(notFound(page)).toBeVisible({ timeout: 10_000 });
  await expect(notFound(page)).toContainText("This page doesn't exist.");

  writeFileSync(path.join(E2E_VAULT, 'Plan.md'), 'Recreated by the other device.\n');
  await expect(page.getByTestId('editor-content')).toContainText('Recreated by the other device.', { timeout: 10_000 });
  await expect(notFound(page)).toHaveCount(0);
});

test('#g2zntfs8: a folder deleted outside and re-made with its file loads again', async ({ page, vault }) => {
  await vault.seed([{ title: 'Anchor' }]);
  mkdirSync(path.join(E2E_VAULT, 'D1Notes'), { recursive: true });
  writeFileSync(path.join(E2E_VAULT, 'D1Notes', 'Plan.md'), 'Folder plan.\n');
  await page.goto('/#/D1Notes%2FPlan');
  await expect(page.getByTestId('editor-content')).toContainText('Folder plan.', { timeout: 10_000 });

  rmSync(path.join(E2E_VAULT, 'D1Notes'), { recursive: true, force: true });
  await expect(notFound(page)).toBeVisible({ timeout: 10_000 });

  mkdirSync(path.join(E2E_VAULT, 'D1Notes'), { recursive: true });
  writeFileSync(path.join(E2E_VAULT, 'D1Notes', 'Plan.md'), 'Folder re-made by the other device.\n');
  await expect(page.getByTestId('editor-content')).toContainText('Folder re-made by the other device.', { timeout: 10_000 });
});
