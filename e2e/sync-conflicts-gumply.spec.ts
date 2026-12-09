import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { APIRequestContext } from '@playwright/test';
import { expect, test } from './fixtures';
import { listPages } from './support/api';
import { API_URL, E2E_VAULT } from './support/env';

/**
 * plan/sync §13.3 U6: Gumply Sync's own conflict copies and `.gumply/conflicts/`
 * backups in the Conflicts view. Invented fixture files only.
 */

const GUMPLY = 'Note (Gumply sync conflict 2026-12-08 101500 Laptop)';
const ATTACHMENT = 'attachments/photo (Gumply sync conflict 2026-12-08 101500 Laptop).png';
const BACKUP = '.gumply/conflicts/settings-1765180800000.json';

// This spec's invented files don't reset with the vault's pages: remove them so no other spec sees them.
test.afterEach(async () => {
  await rm(path.join(E2E_VAULT, ATTACHMENT), { force: true });
  await rm(path.join(E2E_VAULT, 'attachments/photo.png'), { force: true });
  await rm(path.join(E2E_VAULT, BACKUP), { force: true });
  await rm(path.join(E2E_VAULT, '.gumply/conflicts'), { recursive: true, force: true });
  await rm(path.join(E2E_VAULT, '.trash'), { recursive: true, force: true });
});

const exists = (file: string) =>
  access(path.join(E2E_VAULT, file)).then(
    () => true,
    () => false,
  );

async function syncIn(request: APIRequestContext, files: Record<string, string>) {
  for (const [file, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(E2E_VAULT, file)), { recursive: true });
    await writeFile(path.join(E2E_VAULT, file), body, 'utf8');
  }
  const ids = Object.keys(files).filter((file) => file.endsWith('.md')).map((file) => file.replace(/\.md$/, ''));
  if (ids.length === 0) return;
  await expect
    .poll(async () => {
      const pages = await listPages(request);
      return ids.every((id) => pages.some((page) => page.id === id));
    }, { timeout: 10_000 })
    .toBe(true);
}

test('a Gumply Sync page copy: tool and device, Keep page works', async ({ page, vault, request }) => {
  const [note] = await vault.seed([{ title: 'Note', content: 'Mine.' }]);
  await syncIn(request, { [`${GUMPLY}.md`]: 'Theirs.\n' });
  await page.goto('/');
  await page.getByTestId('sidebar-conflicts').click();
  const view = page.getByTestId('conflicts-view');
  const row = view.getByTestId(`conflict-row-${GUMPLY}`);
  await expect(row).toContainText('Gumply Sync Laptop');
  await expect(row).toContainText('(UTC)');

  await row.getByTestId('conflict-row-keep-page').click();
  await expect(page.getByTestId('undo-toast')).toContainText('Kept the page. The copy is in the Trash.');
  await expect.poll(() => exists(`${GUMPLY}.md`)).toBe(false);
  await expect(row).toHaveCount(0);
  await expect(page.getByTestId(`page-item-${note!.id}`)).toBeVisible();
});

test('an attachment copy is listed and Delete copy moves it to .trash/ (ru)', async ({ page, vault, request }) => {
  await page.addInitScript(() => window.localStorage.setItem('gumply:language', 'ru'));
  await vault.seed([{ title: 'Note', content: 'Mine.' }]);
  await syncIn(request, { 'attachments/photo.png': 'png', [ATTACHMENT]: 'png2' });
  await page.goto('/');
  await page.getByTestId('sidebar-conflicts').click();
  const row = page.getByTestId('conflict-file').filter({ hasText: 'photo (Gumply sync conflict' });
  await expect(row).toContainText('Gumply Sync Laptop');
  await row.getByTestId('conflict-file-delete').click();
  await expect(page.getByTestId('undo-toast')).toContainText('Копия удалена. Она в Корзине.');
  await expect.poll(() => exists(ATTACHMENT)).toBe(false);
  await expect(row).toHaveCount(0);
  const entries = await readdir(path.join(E2E_VAULT, '.trash'));
  expect(entries.length).toBeGreaterThan(0);
  const meta = JSON.parse(await readFile(path.join(E2E_VAULT, '.trash', entries[0]!, 'meta.json'), 'utf8')) as { file: string };
  expect(meta.file).toBe(ATTACHMENT);
});

test('backups are listed with what they are and when (from <ms>), with Show in folder', async ({ page, vault, request }) => {
  await vault.seed([{ title: 'Note', content: 'Mine.' }]);
  await syncIn(request, { [BACKUP]: '{"settings":true}' });
  await page.goto('/');
  await page.getByTestId('sidebar-conflicts').click();
  const view = page.getByTestId('conflicts-view');
  const row = view.getByTestId(`conflict-backup-${BACKUP}`);
  await expect(row).toContainText('settings.json');
  await expect(row).toContainText('File');
  // The year comes from the `<ms>` in the name (1765180800000 = 2025-12-08), not the mtime.
  await expect(row).toContainText('2025');

  // In the browser there is no desktop hook, but the route still validates the path.
  const ok = await request.post(`${API_URL}/api/files/reveal`, { data: { path: BACKUP } });
  expect(ok.status()).toBe(200);
  expect((await ok.json()) as { revealed: boolean }).toMatchObject({ revealed: false });
  const outside = await request.post(`${API_URL}/api/files/reveal`, { data: { path: '../outside.png' } });
  expect(outside.status()).toBe(400);
});
