import { expect, test } from './fixtures';

/** U8: sharing with a bridge double; no keys or tokens cross it. */
async function setup(page: import('@playwright/test').Page, scenario: Record<string, unknown>) {
  await page.addInitScript((value) => {
    const calls: Array<{ command: string; args?: unknown }> = [];
    (window as any).__syncCalls = calls;
    (window as any).gumplySync = {
      onState() { return () => undefined; },
      async command(command: string, args?: unknown) {
        calls.push({ command, args });
        const s = (window as any).__shareScenario;
        if (command === 'sync.state') return { ok: true, result: { phase: 'ready', accountId: 'acct', deviceName: 'Laptop', vaultId: 'vault-1' } };
        if (command === 'sync.listDevices') return { ok: true, result: [] };
        if (command === 'sync.brake.review') return { ok: true, result: { tooLarge: [] } };
        if (command === 'sync.share.lookup') return s.lookupError ? { error: s.lookupError } : { ok: true, result: s.lookup };
        if (command === 'sync.share.invite') return s.inviteError ? { error: s.inviteError } : { ok: true, result: { inviteId: 'i-new' } };
        if (command === 'sync.invites.list') return { ok: true, result: s.invites ?? [] };
        if (command === 'sync.invites.accept') return s.acceptError ? { error: s.acceptError } : { ok: true, result: { vaultId: 'vault-1', role: 'edit' } };
        if (command === 'sync.invites.decline') return { ok: true, result: { ok: true } };
        if (command === 'sync.members.list') return { ok: true, result: s.members ?? [] };
        return { ok: true, result: null };
      },
    };
    (window as any).__shareScenario = value;
  }, scenario);
  await page.route('**/api/health', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ desktop: true, vaultPath: '/vault' }) }));
}

async function openSync(page: import('@playwright/test').Page) {
  await page.getByTestId('settings-button').click();
  await page.getByTestId('settings-sync').click();
  await expect(page.getByTestId('sync-dialog')).toBeVisible();
  await expect(page.getByTestId('sync-share')).toBeVisible();
}

const lookup = {
  accountId: 'account-b',
  code: { words: ['play', 'clock', 'load', 'runway', 'assault', 'truly'], qr: 'gumply-member:v1:pkVuC96w2dLghSMwd19IplfTpjLXbosAdejowKQyoT8' },
};

test('U8: the owner invites; Invite stays disabled until the words are confirmed', async ({ page }) => {
  await setup(page, { lookup });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-share-email').fill('b@example.test');
  await page.getByTestId('sync-share-lookup').click();
  await expect(page.getByTestId('sync-share-code')).toHaveText('play clock load runway assault truly');
  await expect(page.getByTestId('sync-share-invite')).toBeDisabled();
  await page.getByTestId('sync-share-confirmed').check();
  await expect(page.getByTestId('sync-share-invite')).toBeEnabled();
  await page.getByTestId('sync-share-invite').click();
  const calls = await page.evaluate(() => (window as any).__syncCalls as Array<{ command: string; args?: any }>);
  const invite = calls.find((call) => call.command === 'sync.share.invite');
  expect(invite?.args).toMatchObject({ vaultId: 'vault-1', accountId: 'account-b', role: 'edit', codeConfirmed: true, qr: lookup.code.qr });
});

test('U8: a generic lookup failure is shown, not a raw code', async ({ page }) => {
  await setup(page, { lookupError: 'account_not_found' });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-share-email').fill('nobody@example.test');
  await page.getByTestId('sync-share-lookup').click();
  await expect(page.getByTestId('sync-share-error')).toContainText('No account with that email can sync here.');
});

test('U8: the invitee cannot accept before confirming the words', async ({ page }) => {
  await setup(page, {
    invites: [{ id: 'i1', vaultId: 'vault-1', role: 'edit', inviterEmail: 'a@example.test', code: lookup.code }],
  });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-invite-i1').getByRole('button').click();
  await expect(page.getByTestId('sync-invite-code')).toHaveText('play clock load runway assault truly');
  await expect(page.getByTestId('sync-invite-accept')).toBeDisabled();
  await page.getByTestId('sync-invite-confirmed').check();
  await page.getByTestId('sync-invite-accept').click();
  const calls = await page.evaluate(() => (window as any).__syncCalls as Array<{ command: string; args?: any }>);
  expect(calls.find((call) => call.command === 'sync.invites.accept')?.args).toMatchObject({ inviteId: 'i1', codeConfirmed: true, qr: lookup.code.qr });
});

test('U8: a member-code mismatch shows the dedicated error', async ({ page }) => {
  await setup(page, {
    invites: [{ id: 'i1', vaultId: 'vault-1', role: 'edit', inviterEmail: 'a@example.test', code: lookup.code }],
    acceptError: 'member_key_mismatch',
  });
  await page.goto('/');
  await openSync(page);
  await page.getByTestId('sync-invite-i1').getByRole('button').click();
  await page.getByTestId('sync-invite-confirmed').check();
  await page.getByTestId('sync-invite-accept').click();
  await expect(page.getByTestId('sync-share-error')).toContainText("The member code doesn't match. Nothing was shared.");
});

test('U8: the members list shows a read member as read-only', async ({ page }) => {
  await setup(page, {
    members: [
      { accountId: 'account-a', role: 'owner', state: 'active', email: 'a@example.test' },
      { accountId: 'account-b', role: 'read', state: 'active', email: 'b@example.test' },
    ],
  });
  await page.goto('/');
  await openSync(page);
  await expect(page.getByTestId('sync-member-account-b')).toContainText('Can read');
  await expect(page.getByTestId('sync-member-account-a')).toContainText('Owner');
});
