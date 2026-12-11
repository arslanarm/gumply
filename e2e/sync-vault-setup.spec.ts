import { expect, test } from './fixtures';

/**
 * U1/U2: turning sync on and linking, with a bridge double injected into the
 * browser page. No keys or tokens cross this double.
 */
async function setup(page: import('@playwright/test').Page, scenario: Record<string, unknown>, options: { desktop?: boolean } = {}) {
  await page.addInitScript((value) => {
    const calls: Array<{ command: string; args?: unknown }> = [];
    (window as any).__syncCalls = calls;
    (window as any).__syncScenario = value;
    const listeners: Array<(state: unknown) => void> = [];
    (window as any).__syncEmit = (state: unknown) => { for (const listener of listeners) listener(state); };
    (window as any).gumplySync = {
      onState(callback: (state: unknown) => void) {
        listeners.push(callback);
        return () => { const index = listeners.indexOf(callback); if (index >= 0) listeners.splice(index, 1); };
      },
      async command(command: string, args?: unknown) {
        calls.push({ command, args });
        const s = (window as any).__syncScenario;
        if (command === 'sync.state') return { ok: true, result: { phase: 'ready', accountId: 'acct', deviceName: 'Laptop' } };
        if (command === 'sync.listDevices') return { ok: true, result: [] };
        if (command === 'sync.vault.detect') return { ok: true, result: s.detection ?? null };
        if (command === 'sync.vault.list') {
          if (s.listError) return { error: s.listError };
          return { ok: true, result: s.vaults ?? [] };
        }
        if (command === 'sync.vault.previewLink') return { ok: true, result: s.preview };
        if (command === 'sync.brake.review') return { ok: true, result: { tooLarge: s.tooLarge ?? [] } };
        if (command === 'sync.vault.turnOn') {
          if (s.turnOnError) return { error: s.turnOnError.code, ...(s.turnOnError.vaultId ? { vaultId: s.turnOnError.vaultId } : {}) };
          return { ok: true, result: {} };
        }
        if (command === 'sync.vault.confirmLink') {
          if (s.delayConfirm) await new Promise((resolve) => setTimeout(resolve, 300));
          return { ok: true, result: { ok: true } };
        }
        return { ok: true, result: null };
      },
    };
  }, scenario);
  await page.route('**/api/health', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ desktop: options.desktop !== false, vaultPath: '/vault' }) }));
}

async function openSync(page: import('@playwright/test').Page) {
  await page.getByTestId('settings-button').click();
  await page.getByTestId('settings-sync').click();
  await expect(page.getByTestId('sync-dialog')).toBeVisible();
}

test('U-1: a folder with no sync tool shows both choices', async ({ page }) => {
  await setup(page, {});
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-vault-start').click();
  await expect(page.getByTestId('sync-vault-new')).toBeVisible();
  await expect(page.getByTestId('sync-vault-link')).toBeVisible();
});

test('U-1: block has no way forward', async ({ page }) => {
  await setup(page, { detection: { tool: 'syncthing', level: 'block', at: '/vault' } });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-vault-start').click();
  await expect(page.getByTestId('sync-vault-blocked')).toBeVisible();
  await expect(page.getByTestId('sync-vault-new')).toHaveCount(0);
});

test('U-1: warn needs the not-synced tick', async ({ page }) => {
  await setup(page, { detection: { tool: 'dropbox', level: 'warn', at: '/vault' } });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-vault-start').click();
  await expect(page.getByTestId('sync-vault-warn')).toBeVisible();
  await expect(page.getByTestId('sync-vault-new')).toHaveCount(0);
  await page.getByTestId('sync-vault-not-synced').check();
  await expect(page.getByTestId('sync-vault-new')).toBeVisible();
});

test('U-2: link chooser rows, preview, Continue once and Cancel', async ({ page }) => {
  await setup(page, {
    vaults: [
      { vaultId: 'v1', readable: true, deviceName: 'Laptop', createdAt: '2026-12-03T10:00:00Z', fileCount: 1204 },
      { vaultId: 'v2', readable: true, deviceName: 'Desk', createdAt: '2026-12-04T10:00:00Z' },
      { vaultId: 'v3', readable: false },
    ],
    preview: { previewId: 'p1', summary: '1,204 the same, 12 will download, 3 will upload, 5 differ (kept as copies)', files: ['A.md', 'B.md'] },
  });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-vault-start').click();
  await page.getByTestId('sync-vault-link').click();
  await expect(page.getByTestId('sync-vault-v1')).toContainText('1,204 files');
  await expect(page.getByTestId('sync-vault-v2')).not.toContainText('files');
  await expect(page.getByTestId('sync-vault-v3')).toBeDisabled();
  await page.getByTestId('sync-vault-v1').click();
  await expect(page.getByTestId('sync-vault-preview')).toContainText('the same');
  await page.getByTestId('sync-vault-toggle-files').click();
  await expect(page.getByTestId('sync-vault-files')).toContainText('A.md');
  await page.getByTestId('sync-vault-continue').click();
  await expect.poll(() => page.evaluate(() => (window as any).__syncCalls.filter((call: { command: string }) => call.command === 'sync.vault.confirmLink').length)).toBe(1);
});

test('U-2: Cancel leaves no confirm call', async ({ page }) => {
  await setup(page, {
    vaults: [{ vaultId: 'v1', readable: true, deviceName: 'Laptop', createdAt: '2026-12-03T10:00:00Z', fileCount: 12 }],
    preview: { previewId: 'p1', summary: '12 the same', files: ['A.md'] },
  });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-vault-start').click();
  await page.getByTestId('sync-vault-link').click();
  await page.getByTestId('sync-vault-v1').click();
  await page.getByTestId('sync-vault-cancel').click();
  await expect(page.getByTestId('sync-vault-preview')).toHaveCount(0);
  const confirms = await page.evaluate(() => (window as any).__syncCalls.filter((call: { command: string }) => call.command === 'sync.vault.confirmLink').length);
  expect(confirms).toBe(0);
});

test('U-2b: linking files to a vault someone else shares warns first, and Enter does not confirm', async ({ page }) => {
  await setup(page, {
    vaults: [{ vaultId: 'v1', readable: true, deviceName: 'Laptop', createdAt: '2026-12-03T10:00:00Z', fileCount: 12 }],
    preview: { previewId: 'p1', summary: '1 will download, 2 will upload', files: ['Diary.md', 'Plan.md', 'Theirs.md'], sharing: { owner: 'ada@example.test', files: ['Diary.md', 'Plan.md'] } },
  });
  const confirms = () => page.evaluate(() => (window as any).__syncCalls.filter((call: { command: string }) => call.command === 'sync.vault.confirmLink').length);
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-vault-start').click();
  await page.getByTestId('sync-vault-link').click();
  await page.getByTestId('sync-vault-v1').click();
  const warning = page.getByTestId('sync-vault-share-warning');
  await expect(warning).toContainText('2 files from this folder will be uploaded to a vault shared by ada@example.test. Everyone in that vault will see them.');
  await expect(page.getByTestId('sync-vault-cancel')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('sync-vault-preview')).toHaveCount(0);
  expect(await confirms()).toBe(0);

  // From the keyboard alone as well: the list row again, then Enter twice.
  await page.getByTestId('sync-vault-v1').focus();
  await page.keyboard.press('Enter');
  await expect(warning).toBeVisible();
  await expect(page.getByTestId('sync-vault-cancel')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(warning).toHaveCount(0);
  expect(await confirms()).toBe(0);

  // Uploading takes its own button.
  await page.getByTestId('sync-vault-v1').click();
  await page.getByRole('button', { name: 'Upload 2 files' }).click();
  await expect.poll(confirms).toBe(1);
});

test('U-2: progress and needs_linking', async ({ page }) => {
  await setup(page, {
    delayConfirm: true,
    turnOnError: { code: 'needs_linking', vaultId: 'v1' },
    vaults: [{ vaultId: 'v1', readable: true, deviceName: 'Laptop', createdAt: '2026-12-03T10:00:00Z', fileCount: 2 }],
    preview: { previewId: 'p1', summary: '2 the same' },
  });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-vault-start').click();
  await page.getByTestId('sync-vault-new').click();
  await expect(page.getByTestId('sync-vault-preview')).toBeVisible();
  await page.getByTestId('sync-vault-continue').click();
  await page.evaluate(() => (window as any).__syncEmit?.({ kind: 'vault', vaultId: 'v1', state: 'syncing', progress: { done: 1, total: 2 } }));
  await expect(page.getByTestId('sync-vault-progress')).toContainText('1 of 2');
  await expect.poll(() => page.evaluate(() => (window as any).__syncCalls.filter((call: { command: string }) => call.command === 'sync.vault.confirmLink').length)).toBe(1);
});

test('U-1: offline list error', async ({ page }) => {
  await setup(page, { listError: 'offline' });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-vault-start').click();
  await page.getByTestId('sync-vault-link').click();
  await expect(page.getByTestId('sync-vault-error')).toContainText('offline');
});

test('U-1: signed-out list error', async ({ page }) => {
  await setup(page, { listError: 'signed_out' });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-vault-start').click();
  await page.getByTestId('sync-vault-link').click();
  await expect(page.getByTestId('sync-vault-error')).toBeVisible();
  await expect(page.getByTestId('sync-vault-error')).not.toContainText('offline');
});

test('U-5b: each too-large file has Show in folder, which calls reveal with that path', async ({ page }) => {
  const revealed: string[] = [];
  await page.route('**/api/files/reveal', async (route) => {
    const body = route.request().postDataJSON() as { path: string };
    revealed.push(body.path);
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ revealed: true, path: body.path }) });
  });
  await setup(page, { tooLarge: ['attachments/huge.bin', '.gumply/graph.json'] });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-too-large').getByRole('button').first().click();
  const rows = page.getByTestId('sync-too-large-list').locator('li');
  await expect(rows).toHaveCount(2);
  await expect(rows.getByTestId('sync-too-large-reveal')).toHaveCount(2);
  await rows.filter({ hasText: 'attachments/huge.bin' }).getByTestId('sync-too-large-reveal').click();
  await expect.poll(() => revealed).toEqual(['attachments/huge.bin']);
});

test('U-5b: outside the desktop app the Sync panel (and so Show in folder) is not offered', async ({ page }) => {
  await setup(page, { tooLarge: ['attachments/huge.bin'] }, { desktop: false });
  await page.goto('/');
  await page.getByTestId('settings-button').click();
  await expect(page.getByTestId('settings-sync')).toHaveCount(0);
  await expect(page.getByTestId('sync-too-large-reveal')).toHaveCount(0);
});

test('U-5b: a refused reveal shows the generic error and keeps the panel', async ({ page }) => {
  await page.route('**/api/files/reveal', (route) =>
    route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: "Path is outside the vault's files" }) }),
  );
  await setup(page, { tooLarge: ['.gumply/graph.json'] });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-too-large').getByRole('button').first().click();
  await page.getByTestId('sync-too-large-list').getByTestId('sync-too-large-reveal').click();
  await expect(page.getByTestId('sync-vault-error')).toBeVisible();
  await expect(page.getByTestId('sync-vault-setup')).toBeVisible();
});
