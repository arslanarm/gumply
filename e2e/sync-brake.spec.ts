import { expect, test } from './fixtures';

/** U2/U3: brake dialog and paused banner with a bridge double. */
async function setup(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    const calls: string[] = [];
    let rounds = 0;
    let continued = false;
    (window as any).__brakeCalls = calls;
    const listeners: Array<(state: unknown) => void> = [];
    (window as any).__emitBrake = (state: unknown) => { for (const listener of listeners) listener(state); };
    (window as any).gumplySync = {
      onState(callback: (state: unknown) => void) {
        listeners.push(callback);
        return () => { const index = listeners.indexOf(callback); if (index >= 0) listeners.splice(index, 1); };
      },
      async command(command: string) {
        calls.push(command);
        if (command === 'sync.state') return { ok: true, result: { phase: 'ready', accountId: 'a', deviceName: 'Laptop' } };
        if (command === 'sync.listDevices') return { ok: true, result: [] };
        if (command === 'sync.brake.review') {
          rounds += 1;
          return { ok: true, result: { brake: !continued
            ? [{ fileId: '1', path: 'A.md', action: 'move', device: 'Laptop' }, { fileId: '2', path: 'B.md', action: 'delete', device: 'Desk' }]
            : [{ fileId: '3', path: 'C.md', action: 'delete', device: 'Desk' }] } };
        }
        if (command === 'sync.brake.continue') continued = true;
        return { ok: true, result: { ok: true } };
      },
    };
  });
  await page.route('**/api/health', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ desktop: true, vaultPath: '/vault' }) }));
  await page.goto('/');
}

test('U-3: Review, Continue with a changed round, Stop, Resume', async ({ page }) => {
  await setup(page);
  await page.waitForFunction(() => Boolean((window as any).__emitBrake));
  await page.evaluate(() => (window as any).__emitBrake({ kind: 'vault', vaultId: 'v', state: 'brake' }));
  await expect(page.getByTestId('sync-brake')).toBeVisible();
  await expect(page.getByTestId('sync-brake-move')).toContainText('A.md');
  await expect(page.getByTestId('sync-brake-delete')).toContainText('B.md');

  await page.getByTestId('sync-brake-continue').click();
  await expect.poll(() => page.evaluate(() => (window as any).__brakeCalls.includes('sync.brake.continue'))).toBe(true);
  await expect(page.getByTestId('sync-brake-delete')).toContainText('C.md');

  await page.getByTestId('sync-brake-stop').click();
  await expect(page.getByTestId('sync-brake')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__brakeCalls.includes('sync.brake.stop'))).toBe(true);
  await page.waitForTimeout(100);
  await page.evaluate(() => (window as any).__emitBrake({ kind: 'vault', vaultId: 'v', state: 'paused' }));
  await expect(page.getByTestId('sync-paused')).toBeVisible();
  await page.getByTestId('sync-resume').click();
  await expect.poll(() => page.evaluate(() => (window as any).__brakeCalls.includes('sync.resume'))).toBe(true);
  await page.evaluate(() => (window as any).__emitBrake({ kind: 'vault', vaultId: 'v', state: 'idle' }));
  await expect(page.getByTestId('sync-paused')).toHaveCount(0);
});
