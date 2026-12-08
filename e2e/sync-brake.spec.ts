import { expect, test } from './fixtures';

/** U2/U3: brake dialog and paused banner with a bridge double. */
async function setup(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    const calls: string[] = [];
    let rounds = 0;
    (window as any).__brakeCalls = calls;
    (window as any).gumplySync = {
      onState(callback: (state: unknown) => void) {
        (window as any).__emitBrake = callback;
        return () => undefined;
      },
      async command(command: string) {
        calls.push(command);
        if (command === 'sync.state') return { ok: true, result: { phase: 'ready', accountId: 'a', deviceName: 'Laptop' } };
        if (command === 'sync.listDevices') return { ok: true, result: [] };
        if (command === 'sync.brake.review') {
          rounds += 1;
          return { ok: true, result: { brake: rounds === 1
            ? [{ fileId: '1', path: 'A.md', action: 'move', device: 'Laptop' }, { fileId: '2', path: 'B.md', action: 'delete', device: 'Desk' }]
            : [{ fileId: '3', path: 'C.md', action: 'delete', device: 'Desk' }] } };
        }
        return { ok: true, result: { ok: true } };
      },
    };
  });
  await page.route('**/api/health', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ desktop: true, vaultPath: '/vault' }) }));
  await page.goto('/');
  await page.getByTestId('settings-button').click();
  await page.getByTestId('settings-sync').click();
  await expect(page.getByTestId('sync-dialog')).toBeVisible();
}

test('U-3: Review, Continue with a changed round, Stop, Resume', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => (window as any).__emitBrake({ kind: 'vault', vaultId: 'v', state: 'brake' }));
  await expect(page.getByTestId('sync-brake')).toBeVisible();
  await expect(page.getByTestId('sync-brake-move')).toContainText('A.md');
  await expect(page.getByTestId('sync-brake-delete')).toContainText('B.md');

  await page.getByTestId('sync-brake-continue').click();
  await expect(page.getByTestId('sync-brake')).toHaveCount(0);
  await page.evaluate(() => (window as any).__emitBrake({ kind: 'vault', vaultId: 'v', state: 'brake' }));
  await expect(page.getByTestId('sync-brake-delete')).toContainText('C.md');

  await page.getByTestId('sync-brake-stop').click();
  await expect(page.getByTestId('sync-brake')).toHaveCount(0);
  await page.evaluate(() => (window as any).__emitBrake({ kind: 'vault', vaultId: 'v', state: 'paused' }));
  await expect(page.getByTestId('sync-paused')).toBeVisible();
  await page.getByTestId('sync-resume').click();
  await expect.poll(() => page.evaluate(() => (window as any).__brakeCalls.includes('sync.resume'))).toBe(true);
  await page.evaluate(() => (window as any).__emitBrake({ kind: 'vault', vaultId: 'v', state: 'idle' }));
  await expect(page.getByTestId('sync-paused')).toHaveCount(0);
});
