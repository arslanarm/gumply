import { test, expect } from './fixtures';

/**
 * #ci6y7ke3: deleting a page takes its whole subtree, so the dialog must count
 * every descendant. It used to count direct children only (`childCount`), so a
 * page with 2 direct children, one of which has 3 of its own, said "2" while 5
 * went to the Trash.
 */
test('the delete dialog counts every sub-page, not only direct children', async ({ page, vault }) => {
  await vault.seed([
    { title: 'Parent' },
    { title: 'Child A', parentId: 'Parent' },
    { title: 'Child B', parentId: 'Parent' },
    { title: 'A1', parentId: 'Parent/Child A' },
    { title: 'A2', parentId: 'Parent/Child A' },
    { title: 'A3', parentId: 'Parent/Child A' },
  ]);
  await page.goto('/#/Parent');
  await page.getByTestId('page-menu-button-Parent').click();
  await page.getByTestId('delete-page-Parent').click();
  const dialog = page.getByTestId('delete-confirm-dialog');
  await expect(dialog).toContainText('Its 5 sub-pages will be deleted too.');
  await page.getByTestId('delete-cancel').click();
  await expect(dialog).toHaveCount(0);
  // Nothing was deleted by merely asking.
  await expect(page.getByTestId('page-item-Parent/Child A/A1')).toHaveCount(1);
});
