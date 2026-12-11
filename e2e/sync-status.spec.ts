import { expect, test } from './fixtures';

async function setup(page: import('@playwright/test').Page, signedOut = false) {
  await page.addInitScript((signedOut) => {
    const listeners: Array<(state: unknown) => void> = [];
    const calls: string[] = [];
    (window as any).__statusCalls = calls;
    (window as any).__emitStatus = (state: unknown) => { for (const listener of listeners) listener(state); };
    (window as any).gumplySync = {
      onState(callback: (state: unknown) => void) { listeners.push(callback); return () => undefined; },
      async command(command: string) {
        calls.push(command);
        if (command === 'sync.state') return { ok: true, result: signedOut ? { phase: 'signed-out' } : { phase: 'ready', accountId: 'a', deviceName: 'Laptop' } };
        if (command === 'sync.listDevices') return { ok: true, result: [] };
        if (command === 'sync.brake.review') return { ok: true, result: { state: 'idle', vaultId: 'v', lastSyncedAt: '2026-12-08T10:00:00Z' } };
        if (command === 'sync.notes.list') return { ok: true, result: [{ key: '1-f1', fileId: 'f1', path: 'A.md', device: 'Laptop', seq: 1 }, { key: '1-f2', fileId: 'f2', path: 'B.md', device: 'Desk', seq: 1 }] };
        return { ok: true, result: { ok: true } };
      },
    };
  }, signedOut);
  await page.route('**/api/health', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ desktop: true, vaultPath: '/vault' }) }));
  await page.goto('/');
  await page.waitForFunction(() => Boolean((window as any).__emitStatus));
}

test('U-4: two notes toast once, persist in Recent notes, none after reload', async ({ page }) => {
  await setup(page);
  await page.getByTestId('sidebar-toggle').click();
  await page.evaluate(() => (window as any).__emitStatus({ kind: 'vault', vaultId: 'v', state: 'idle', notes: [
    { kind: 'came-back', fileId: 'f1', path: 'A.md', device: 'Laptop' },
    { kind: 'came-back', fileId: 'f2', path: 'B.md', device: 'Desk' },
  ] }));
  await expect(page.getByTestId('sync-toast')).toHaveCount(2);
  await page.getByTestId('sync-toasts').getByRole('button', { name: 'Close' }).first().click();
  await page.getByTestId('sync-toasts').getByRole('button', { name: 'Close' }).first().click();
  await expect(page.getByTestId('sync-toast')).toHaveCount(0);

  await page.reload();
  await page.waitForFunction(() => Boolean((window as any).__emitStatus));
  await expect(page.getByTestId('sync-toast')).toHaveCount(0);
  await page.getByTestId('sidebar-toggle').click();
  await page.getByTestId('sync-status').click();
  await expect(page.getByTestId('sync-recent-notes')).toContainText('A.md');
});

test('U-5: too-large line follows the last round', async ({ page }) => {
  await setup(page);
  await page.getByTestId('sync-status').click();
  await page.evaluate(() => (window as any).__emitStatus({ kind: 'vault', vaultId: 'v', state: 'idle', tooLarge: ['a.bin', 'b.bin', 'c.bin'] }));
  await expect(page.getByTestId('sync-too-large')).toContainText('3');
  await page.evaluate(() => (window as any).__emitStatus({ kind: 'vault', vaultId: 'v', state: 'idle', tooLarge: [] }));
  await expect(page.getByTestId('sync-too-large')).toHaveCount(0);
});

test('U-7: status labels each state and opens the dialog', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => (window as any).__emitStatus({ kind: 'vault', vaultId: 'v', state: 'paused' }));
  await expect(page.getByTestId('sidebar-footer').getByTestId('sync-status')).toContainText('Paused');
  await page.evaluate(() => (window as any).__emitStatus({ kind: 'vault', vaultId: 'v', state: 'offline' }));
  await expect(page.getByTestId('sync-status')).toContainText('Offline');
  await page.evaluate(() => (window as any).__emitStatus({ kind: 'vault', vaultId: 'v', state: 'brake' }));
  await expect(page.getByTestId('sync-status')).toContainText('Needs a look');
  await page.getByTestId('sync-status').click();
  await expect(page.getByTestId('vault-settings')).toBeVisible();
});

test('U-7: signed out, the vault says Not syncing and the account offers Sign in', async ({ page }) => {
  await setup(page, true);
  await expect(page.getByTestId('sync-status')).toHaveText('vault: Not syncing');
  await expect(page.getByTestId('sync-avatar')).toHaveText('Sign in');
  await page.getByTestId('sync-avatar').click();
  await expect(page.getByTestId('sync-sign-in')).toBeVisible();
});
