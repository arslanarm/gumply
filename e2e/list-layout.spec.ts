import fs from 'node:fs/promises';
import path from 'node:path';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * #h5s68fvz: a to-do lines up with a bulleted item: its text starts at the same x, also nested,
 * and its rows are as tall as a bullet's. An open to-do under a done one isn't struck through.
 */
test('to-do text lines up with bullet text, at the same row height', async ({ page, request, vault }) => {
  void vault;
  await fs.writeFile(
    path.join(E2E_VAULT, 'Layout.md'),
    '- bullet one\n- bullet two\n  - nested bullet\n\n- [ ] task one\n- [x] task two\n  - [ ] nested task\n',
  );
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Layout');
  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto('/#/Layout');
  const body = page.getByTestId('editor-content');
  await expect(body.getByText('nested task')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('lists.png') });
  // A done to-do is struck through; an open one nested under it isn't.
  const decoration = (text: string) => body.locator('p', { hasText: new RegExp(`^${text}$`) }).evaluate((p) => getComputedStyle(p).textDecorationLine);
  expect(await decoration('task two')).toBe('line-through');
  expect(await decoration('nested task')).toBe('none');
  const box = async (text: string) => (await body.locator('p', { hasText: new RegExp(`^${text}$`) }).boundingBox())!;
  const [b1, b2, nb, t1, t2, nt] = await Promise.all(
    ['bullet one', 'bullet two', 'nested bullet', 'task one', 'task two', 'nested task'].map(box),
  );
  expect(Math.abs(t1.x - b1.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(nt.x - nb.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(t1.height - b1.height)).toBeLessThanOrEqual(1);
  expect(Math.abs((t2.y - t1.y) - (b2.y - b1.y))).toBeLessThanOrEqual(1);
  // The checkbox sits on the first line of its text, not above or below it.
  const check = (await body.getByRole('checkbox').first().boundingBox())!;
  expect(check.y).toBeGreaterThanOrEqual(t1.y);
  expect(check.y + check.height).toBeLessThanOrEqual(t1.y + t1.height);
});
