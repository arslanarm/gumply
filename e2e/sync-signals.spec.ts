import { expect, test } from './fixtures';

/**
 * plan/sync-ux §2: what is wrong with this vault is said on the vault's line, what is wrong with the
 * account on the avatar, and never on both. A bridge double, as in sync-share.spec.ts.
 */
type Page = import('@playwright/test').Page;
const ACCOUNT = '33333333-3333-4333-8333-333333333333';
const VAULT = '11111111-1111-4111-8111-111111111111';
const INVITE = { id: '22222222-2222-4222-8222-222222222222', vaultId: '99999999-9999-4999-8999-999999999999', role: 'edit', inviterEmail: 'bob@example.test', code: { words: ['play', 'clock'], qr: 'gumply-member:v1:x' } };

async function setup(page: Page, state: Record<string, unknown>, invites: unknown[] = [], language = 'en') {
  await page.addInitScript(({ state, invites, language }) => {
    if (language !== 'en') localStorage.setItem('gumply:language', language);
    const listeners: Array<(event: unknown) => void> = [];
    // The app's own state follows, as a dialog opened later reads it again.
    (window as any).__emit = ({ kind, ...event }: Record<string, unknown>) => {
      Object.assign(state, event);
      for (const listener of [...listeners]) listener({ kind, ...event });
    };
    const answers: Record<string, unknown> = {
      'sync.state': state,
      'sync.invites.list': invites,
      'sync.listDevices': [],
      'sync.members.list': [{ accountId: (state as any).accountId, role: 'owner', state: 'active', email: 'ada@example.test' }],
      'sync.notes.list': [],
      'sync.brake.review': (state as any).state ? { state: (state as any).state, vaultId: (state as any).vaultId, lastSyncedAt: '2026-12-08T10:07:33Z' } : null,
    };
    (window as any).gumplySync = {
      onState(callback: (event: unknown) => void) { listeners.push(callback); return () => undefined; },
      async command(command: string) { return { ok: true, result: answers[command] ?? null }; },
    };
  }, { state, invites, language });
  await page.route('**/api/health', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ desktop: true, vaultPath: '/vaults/Home notes' }) }));
  await page.route('**/api/ui/state', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(language === 'en' ? {} : { 'gumply:language': language }) }));
  await page.goto('/');
}
const ready = { phase: 'ready', accountId: ACCOUNT, email: 'ada@example.test', deviceName: 'Laptop', vaultId: VAULT, state: 'idle', role: 'owner' };

test('signed in: the vault says when it synced, the avatar only who you are', async ({ page }) => {
  await setup(page, ready);
  await expect(page.getByTestId('sync-status')).toHaveText(/^Home notes: Synced at \d\d:07/);
  await expect(page.getByTestId('sync-avatar')).toHaveAttribute('data-mark', 'none');
  await expect(page.getByTestId('sync-avatar')).toContainText('ada@example.test');
  await expect(page.getByTestId('sync-avatar-badge')).toHaveCount(0);

  // Each line opens its own dialog, and each dialog holds only its own things.
  await page.getByTestId('sync-status').click();
  const vault = page.getByTestId('vault-settings');
  await expect(vault.getByRole('heading', { level: 2 })).toHaveText('This vault: Home notes');
  await expect(vault.getByTestId('sync-vault-turn-off')).toBeVisible();
  await expect(vault.getByTestId('sync-sign-out')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(vault).toHaveCount(0);
  await page.getByTestId('sync-avatar').click();
  const account = page.getByTestId('sync-dialog');
  await expect(account.getByTestId('sync-sign-out')).toBeVisible();
  await expect(account.getByTestId('sync-vault-linked')).toHaveCount(0);
});

test('the sign-in ran out: only the avatar asks for it', async ({ page }) => {
  await setup(page, { ...ready, phase: 'renew', state: 'offline' });
  await expect(page.getByTestId('sync-status')).toHaveText('Home notes: Not syncing');
  await expect(page.getByTestId('sync-avatar')).toContainText('Sign in again');
  await expect(page.getByTestId('sync-avatar-badge')).toHaveText('!');
  await page.getByTestId('sync-avatar').click();
  await expect(page.getByTestId('sync-sign-in-again')).toBeVisible();
  await page.keyboard.press('Escape');
  // Vault settings leads to the same place instead of a second sign-in.
  await page.getByTestId('sync-status').click();
  await page.getByTestId('vault-settings-account').click();
  await expect(page.getByTestId('vault-settings')).toHaveCount(0);
  await expect(page.getByTestId('sync-sign-in-again')).toBeVisible();
});

test('an invitation waits: the avatar has a dot, the vault line is unchanged', async ({ page }) => {
  await setup(page, ready, [INVITE]);
  await expect(page.getByTestId('sync-avatar')).toHaveAttribute('data-mark', 'invites');
  await expect(page.getByTestId('sync-avatar')).toContainText('1 invitation');
  await expect(page.getByTestId('sync-status')).toHaveText(/^Home notes: Synced at/);
  await page.getByTestId('sync-invite-toast').getByRole('button', { name: 'Open' }).click();
  await expect(page.getByTestId('sync-dialog').getByTestId('sync-invite-pending')).toBeVisible();
});

test('access was removed: only the vault says it', async ({ page }) => {
  await setup(page, ready);
  await expect(page.getByTestId('sync-status')).toContainText('Synced');
  await page.evaluate((vaultId) => (window as any).__emit({ kind: 'vault', vaultId, state: 'removed', error: 'removed' }), VAULT);
  await expect(page.getByTestId('sync-status')).toHaveText('Home notes: You no longer have access');
  await expect(page.getByTestId('sync-avatar')).toHaveAttribute('data-mark', 'none');
  await page.getByTestId('sync-status').click();
  await expect(page.getByTestId('vault-settings').getByRole('tabpanel').getByRole('button')).toHaveText(['Link again', 'Turn off']);
});

test('this device was removed: the vault only stops, the avatar says why', async ({ page }) => {
  await setup(page, ready);
  await expect(page.getByTestId('sync-status')).toContainText('Synced');
  await page.evaluate((vaultId) => (window as any).__emit({ kind: 'vault', vaultId, state: 'error', error: 'device_removed' }), VAULT);
  await expect(page.getByTestId('sync-status')).toHaveText('Home notes: Not syncing');
  await expect(page.getByTestId('sync-avatar')).toContainText('This device was removed');
});

test('signed out, a vault that is not synced: Sync off, and Sign in leads to Account from both', async ({ page }) => {
  await setup(page, { phase: 'signed-out' });
  await expect(page.getByTestId('sync-status')).toHaveText('Home notes: Sync off');
  await expect(page.getByTestId('sync-avatar')).toHaveText('Sign in');
  await page.getByTestId('sync-status').click();
  await page.getByRole('button', { name: 'Sign in to sync this vault' }).click();
  await expect(page.getByTestId('sync-dialog').getByTestId('sync-sign-in')).toBeVisible();
});

test('in Russian too', async ({ page }) => {
  await setup(page, { ...ready, phase: 'renew', state: 'offline' }, [], 'ru');
  await expect(page.getByTestId('sync-status')).toHaveText('Home notes: Не синхронизируется');
  await expect(page.getByTestId('sync-avatar')).toContainText('Войдите снова');
});

test('stopping sync asks first; Escape answers only the question', async ({ page }) => {
  await setup(page, ready);
  await page.getByTestId('sync-status').click();
  await page.getByTestId('sync-vault-turn-off').click();
  await expect(page.getByTestId('sync-turn-off-confirm')).toContainText('Home notes stops syncing on this computer. Your files stay here.');
  await expect(page.getByTestId('sync-turn-off-confirm-cancel')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('sync-turn-off-confirm')).toHaveCount(0);
  await expect(page.getByTestId('vault-settings')).toBeVisible();
});
