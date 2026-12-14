import { expect, type Page } from '@playwright/test';

/**
 * The page title is rendered either as a read-only heading (`page-title`) or as
 * an always-editable input (`page-title-input`) depending on the milestone/UX
 * state. Tests shouldn't care which, so assert on whichever is in the DOM.
 */
export async function expectPageTitle(page: Page, title: string, options: { timeout?: number } = {}): Promise<void> {
  const heading = page.getByTestId('page-title');
  const input = page.getByTestId('page-title-input');

  await expect(heading.or(input).first()).toBeVisible(options);
  if ((await input.count()) > 0) {
    await expect(input).toHaveValue(title, options);
  } else {
    await expect(heading).toHaveText(title, options);
  }
}

/**
 * Delete the open page from the header: its Delete moved into the "…" menu
 * (#zm263czx), so open that first. The Trash + Undo flow is unchanged.
 */
export async function deletePageFromHeader(page: Page): Promise<void> {
  await page.getByTestId('page-more-button').click();
  await page.getByTestId('delete-page-button-page').click();
}
