import { expect, test } from './fixtures';

/** U8: sharing with a bridge double; no keys or tokens cross it. */
const VAULT = '11111111-1111-4111-8111-111111111111';
const INVITE = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';

async function setup(page: import('@playwright/test').Page, scenario: Record<string, unknown>) {
  await page.addInitScript((value) => {
    const calls: Array<{ command: string; args?: unknown }> = [];
    (window as any).__syncCalls = calls;
    (window as any).gumplySync = {
      onState(callback: (state: unknown) => void) {
        const list = ((window as any).__shareListeners ??= [] as Array<(state: unknown) => void>);
        list.push(callback);
        return () => { const index = list.indexOf(callback); if (index >= 0) list.splice(index, 1); };
      },
      async command(command: string, args?: unknown) {
        calls.push({ command, args });
        const s = (window as any).__shareScenario;
        if (command === 'sync.state') return { ok: true, result: { phase: 'ready', accountId: s.accountId ?? '33333333-3333-4333-8333-333333333333', deviceName: 'Laptop', ...(s.noVault ? {} : { vaultId: s.vaultId ?? '11111111-1111-4111-8111-111111111111' }), ...(s.vaultState ?? {}) } };
        if (command === 'sync.listDevices') return { ok: true, result: [] };
        if (command === 'sync.brake.review') return { ok: true, result: { tooLarge: [] } };
        if (command === 'sync.notes.list') return { ok: true, result: [] };
        if (command === 'sync.share.lookup') return s.lookupError ? { error: s.lookupError } : { ok: true, result: s.lookup };
        if (command === 'sync.share.invite') return s.inviteError ? { error: s.inviteError } : { ok: true, result: { inviteId: 'i-new' } };
        if (command === 'sync.invites.list') return { ok: true, result: s.invites ?? [] };
        if (command === 'sync.invites.accept') {
          if (s.folderAfterRefusal) s.folder = s.folderAfterRefusal;
          if (s.acceptError) return { error: s.acceptError };
          return { ok: true, result: { vaultId: s.acceptVaultId ?? '11111111-1111-4111-8111-111111111111', opened: s.acceptOpened ?? true } };
        }
        if (command === 'sync.shared.folder') return { ok: true, result: { folder: s.folder ?? null } };
        if (command === 'sync.shared.choose') return s.chooseError ? { error: s.chooseError } : { ok: true, result: { folder: s.chosen ?? null } };
        if (command === 'sync.shared.resume') return { ok: true, result: { ok: true } };
        if (command === 'sync.vault.choosePlace') return { ok: true, result: { folder: '/picked/Shared', picked: s.placePicked === true } };
        if (command === 'sync.invites.decline') return { ok: true, result: { ok: true } };
        if (command === 'sync.members.list') return { ok: true, result: s.members ?? [] };
        if (command === 'sync.vault.list') return { ok: true, result: s.vaults ?? [] };
        if (command === 'sync.vault.previewLink') return { ok: true, result: s.preview ?? { previewId: 'p1', summary: 'the same', files: [] } };
        return { ok: true, result: null };
      },
    };
    (window as any).__shareScenario = value;
    (window as any).__shareEmit = (state: unknown) => {
      for (const listener of ((window as any).__shareListeners ?? []) as Array<(state: unknown) => void>) listener(state);
    };
  }, scenario);
  await page.route('**/api/health', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ desktop: true, vaultPath: '/vault' }) }));
}

/** Account: the invitations to you. */
async function openAccount(page: import('@playwright/test').Page) {
  await page.getByTestId('settings-button').click();
  await page.getByTestId('settings-sync').click();
  await expect(page.getByTestId('sync-dialog')).toBeVisible();
}
/** Vault settings, from the vault's line in the sidebar. */
async function openVault(page: import('@playwright/test').Page) {
  await page.getByTestId('sync-status').click();
  await expect(page.getByTestId('vault-settings')).toBeVisible();
}
/** Vault settings → People. */
async function openPeople(page: import('@playwright/test').Page) {
  await openVault(page);
  await page.getByTestId('vault-settings-tab-people').click();
}

const lookup = {
  accountId: OTHER,
  code: { words: ['play', 'clock', 'load', 'runway', 'assault', 'truly'], qr: 'gumply-member:v1:pkVuC96w2dLghSMwd19IplfTpjLXbosAdejowKQyoT8' },
};
const ownerMembers = [{ accountId: ACCOUNT, role: 'owner', state: 'active', email: 'a@example.test' }];

test('U8: the owner invites; Invite stays disabled until the words are confirmed', async ({ page }) => {
  await setup(page, { lookup, members: ownerMembers });
  await page.goto('/');
  await openPeople(page);
  await page.getByTestId('sync-share-email').fill('b@example.test');
  await page.getByTestId('sync-share-lookup').click();
  await expect(page.getByTestId('sync-share-code')).toHaveText('play clock load runway assault truly');
  await expect(page.getByTestId('sync-share-invite')).toBeDisabled();
  await page.getByTestId('sync-share-confirmed').check();
  await expect(page.getByTestId('sync-share-invite')).toBeEnabled();
  await page.getByTestId('sync-share-invite').click();
  const calls = await page.evaluate(() => (window as any).__syncCalls as Array<{ command: string; args?: any }>);
  expect(calls.find((call) => call.command === 'sync.share.invite')?.args).toMatchObject({ accountId: OTHER, role: 'edit', codeConfirmed: true, qr: lookup.code.qr });
});

test('U8: a generic lookup failure is shown, not a raw code', async ({ page }) => {
  await setup(page, { lookupError: 'account_not_found', members: ownerMembers });
  await page.goto('/');
  await openPeople(page);
  await page.getByTestId('sync-share-email').fill('nobody@example.test');
  await page.getByTestId('sync-share-lookup').click();
  await expect(page.getByTestId('sync-share-error')).toContainText('No account with that email can sync here.');
});

test('U8-4: invitations show without a bound vault; Share does not', async ({ page }) => {
  await setup(page, { noVault: true, invites: [{ id: INVITE, vaultId: VAULT, role: 'edit', inviterEmail: 'a@example.test', code: lookup.code }] });
  await page.goto('/');
  await openAccount(page);
  await expect(page.getByTestId(`sync-invite-${INVITE}`)).toBeVisible();
  await page.getByTestId('sync-dialog').getByRole('button', { name: 'Close' }).click();
  await openPeople(page);
  await expect(page.getByTestId('vault-settings-no-people')).toBeVisible();
  await expect(page.getByTestId('sync-share-email')).toHaveCount(0);
  await expect(page.getByTestId('sync-members')).toHaveCount(0);
});

test('U8-5: a non-owner viewer sees the members list but no invite form', async ({ page }) => {
  await setup(page, { accountId: OTHER, members: [...ownerMembers, { accountId: OTHER, role: 'edit', state: 'active', email: 'b@example.test' }] });
  await page.goto('/');
  await openPeople(page);
  await expect(page.getByTestId(`sync-member-${OTHER}`)).toContainText('Can edit');
  await expect(page.getByTestId('sync-share-email')).toHaveCount(0);
  await expect(page.getByTestId('sync-members').locator('select')).toHaveCount(0);
  await expect(page.getByTestId(`sync-member-remove-${OTHER}`)).toHaveCount(0);
  await expect(page.getByTestId(`sync-member-revoke-${OTHER}`)).toHaveCount(0);
  await expect(page.getByTestId('sync-members-leave')).toBeVisible();
  page.once('dialog', async (dialog) => { await dialog.accept(); });
  await page.getByTestId('sync-members-leave').click();
  const calls = await page.evaluate(() => (window as any).__syncCalls as Array<{ command: string }>);
  expect(calls.filter((call) => call.command === 'sync.members.leave')).toHaveLength(1);
  expect(calls.some((call) => call.command === 'sync.vault.previewLink')).toBe(false);
});

test('U8: the invitee cannot accept before confirming; No declines once and says why', async ({ page }) => {
  await setup(page, { invites: [{ id: INVITE, vaultId: VAULT, role: 'edit', inviterEmail: 'a@example.test', code: lookup.code }] });
  await page.goto('/');
  await openAccount(page);
  await page.getByTestId(`sync-invite-${INVITE}`).getByRole('button').click();
  await expect(page.getByTestId('sync-invite-code')).toHaveText('play clock load runway assault truly');
  await expect(page.getByTestId('sync-invite-accept')).toBeDisabled();
  await expect(page.getByTestId('sync-invite-pending')).toContainText("If the words differ");
  await page.getByTestId('sync-invite-decline').click();
  const calls = await page.evaluate(() => (window as any).__syncCalls as Array<{ command: string; args?: any }>);
  expect(calls.filter((call) => call.command === 'sync.invites.decline')).toHaveLength(1);
});

test('U8: a member-code mismatch shows the invitee wording', async ({ page }) => {
  await setup(page, { invites: [{ id: INVITE, vaultId: VAULT, role: 'edit', inviterEmail: 'a@example.test', code: lookup.code }], acceptError: 'member_key_mismatch' });
  await page.goto('/');
  await openAccount(page);
  await page.getByTestId(`sync-invite-${INVITE}`).getByRole('button').click();
  await page.getByTestId('sync-invite-confirmed').check();
  await page.getByTestId('sync-invite-accept').click();
  await expect(page.getByTestId('sync-invites-error')).toContainText("The code changed; don't accept. Compare again.");
});

const invitation = { id: INVITE, vaultId: VAULT, role: 'edit', inviterEmail: 'a@example.test', code: lookup.code };

/** Select the invitation, confirm the words and accept. */
async function acceptInvite(page: import('@playwright/test').Page) {
  await page.getByTestId(`sync-invite-${INVITE}`).getByRole('button').click();
  await page.getByTestId('sync-invite-confirmed').check();
  await page.getByTestId('sync-invite-accept').click();
}
const callsOf = (page: import('@playwright/test').Page) =>
  page.evaluate(() => (window as any).__syncCalls as Array<{ command: string; args?: any }>);

test('U8-6: accept never links the open vault (#tcue7arx)', async ({ page }) => {
  await setup(page, {
    noVault: true,
    invites: [invitation],
    vaults: [{ vaultId: VAULT, readable: true, deviceName: 'Laptop', createdAt: '2026-12-03T10:00:00Z', fileCount: 12 }],
    preview: { previewId: 'p1', summary: '0 the same, 12 will download, 40 will upload, 0 differ', files: [] },
  });
  await page.goto('/');
  await openAccount(page);
  await acceptInvite(page);
  await expect(page.getByTestId('sync-invite-pending')).toHaveCount(0);
  // Invitations are read again after accepting; by then any link call would have been made.
  await expect.poll(async () => (await callsOf(page)).filter((call) => call.command === 'sync.invites.list').length).toBeGreaterThan(1);
  await expect(page.getByTestId('sync-vault-preview')).toHaveCount(0);
  await expect(page.getByTestId('sync-vault-list')).toHaveCount(0);
  const sent = (await callsOf(page)).map((call) => call.command);
  expect(sent).toContain('sync.invites.accept');
  expect(sent.filter((command) => command === 'sync.vault.previewLink' || command === 'sync.vault.confirmLink' || command === 'sync.vault.turnOn')).toEqual([]);
  // The window never names a folder for the desktop to write to.
  expect((await callsOf(page)).find((call) => call.command === 'sync.invites.accept')?.args).toEqual({ inviteId: INVITE, codeConfirmed: true, qr: lookup.code.qr });
});

test('U8-6b: an accepted vault that could not be opened now says where it is', async ({ page }) => {
  await setup(page, { invites: [invitation], acceptOpened: false });
  await page.goto('/');
  await openAccount(page);
  await acceptInvite(page);
  await expect(page.getByTestId('sync-invites-notice')).toContainText('Open the new vault from the vault rail');
  await expect(page.getByTestId('sync-vault-preview')).toHaveCount(0);
});

test('U8-6c: the invitation says where its new vault goes, and Choose folder… moves it', async ({ page }) => {
  await setup(page, { invites: [invitation], folder: '/home/sam/Documents/Gumply/Shared by a@example.test', chosen: '/home/sam/Work/Shared by a@example.test' });
  await page.goto('/');
  await openAccount(page);
  await page.getByTestId(`sync-invite-${INVITE}`).getByRole('button').click();
  await expect(page.getByTestId('sync-invite-pending')).toContainText('new vault in its own folder. Everyone in the shared vault sees what you put in that folder.');
  await expect(page.getByTestId('sync-invite-folder')).toHaveText('/home/sam/Documents/Gumply/Shared by a@example.test');
  await page.getByTestId('sync-invite-choose-folder').click();
  await expect(page.getByTestId('sync-invite-folder')).toHaveText('/home/sam/Work/Shared by a@example.test');
});

test('U8-6d: a folder inside a vault is refused with its own words', async ({ page }) => {
  await setup(page, { invites: [invitation], chooseError: 'folder_in_vault' });
  await page.goto('/');
  await openAccount(page);
  await page.getByTestId(`sync-invite-${INVITE}`).getByRole('button').click();
  await page.getByTestId('sync-invite-choose-folder').click();
  await expect(page.getByTestId('sync-invites-error')).toContainText('inside another vault');
});

test('U8-6f: a place that went away before Accept is said, and the new suggestion is shown', async ({ page }) => {
  await setup(page, { invites: [invitation], folder: '/media/stick/Shared by a@example.test', acceptError: 'folder_gone', folderAfterRefusal: '/home/sam/Documents/Gumply/Shared by a@example.test' });
  await page.goto('/');
  await openAccount(page);
  await page.getByTestId(`sync-invite-${INVITE}`).getByRole('button').click();
  await expect(page.getByTestId('sync-invite-folder')).toHaveText('/media/stick/Shared by a@example.test');
  await page.getByTestId('sync-invite-confirmed').check();
  await page.getByTestId('sync-invite-accept').click();
  await expect(page.getByTestId('sync-invites-error')).toContainText("isn't there any more");
  await expect(page.getByTestId('sync-invite-folder')).toHaveText('/home/sam/Documents/Gumply/Shared by a@example.test');
});

test('U8-6e: a shared vault that is not linked yet offers Try again, not "Sync this vault"', async ({ page }) => {
  await setup(page, { vaultState: { state: 'pending', openingShared: true } });
  await page.goto('/');
  await openVault(page);
  await expect(page.getByTestId('sync-opening-shared')).toContainText('Opening the shared vault');
  await expect(page.getByTestId('sync-vault-start')).toHaveCount(0);
  await page.evaluate((vaultId) => (window as any).__shareEmit({ kind: 'vault', vaultId, state: 'error', error: 'offline' }), VAULT);
  await expect(page.getByTestId('sync-opening-shared')).toContainText("hasn't finished opening");
  await page.getByTestId('sync-opening-retry').click();
  await expect(page.getByTestId('sync-opening-shared')).toHaveCount(0);
  expect((await callsOf(page)).filter((call) => call.command === 'sync.shared.resume')).toHaveLength(1);
});

test('#4agaezh5: a shared vault whose folder the system protects says which folder, and offers another', async ({ page }) => {
  await setup(page, { vaultState: { state: 'pending', openingShared: true } });
  await page.goto('/');
  await openVault(page);
  await page.evaluate((vaultId) => (window as any).__shareEmit({ kind: 'vault', vaultId, state: 'error', error: 'folder_not_writable', folder: 'C:\\Users\\Pat\\Documents\\Shared' }), VAULT);
  await expect(page.getByTestId('sync-opening-not-writable')).toContainText("The system didn't let Gumply write to C:\\Users\\Pat\\Documents\\Shared");
  await expect(page.getByTestId('sync-opening-not-writable')).toContainText('such as Controlled Folder Access');
  await expect(page.getByTestId('sync-opening-not-writable')).toContainText('such as OneDrive');
  // Shown on macOS and Linux too, so it names no system (#giyx72gk).
  await expect(page.getByTestId('sync-opening-not-writable')).not.toContainText('Windows');
  await expect(page.getByTestId('sync-opening-retry')).toBeVisible();
  // The picker is cancelled: nothing is downloaded.
  await page.getByTestId('sync-opening-choose-folder').click();
  await expect.poll(async () => (await callsOf(page)).filter((call) => call.command === 'sync.vault.choosePlace')).toHaveLength(1);
  expect((await callsOf(page)).filter((call) => call.command === 'sync.vault.download')).toHaveLength(0);
  // A place is picked: a new folder there, for this vault.
  await page.evaluate(() => { (window as any).__shareScenario.placePicked = true; });
  await page.getByTestId('sync-opening-choose-folder').click();
  await expect.poll(async () => (await callsOf(page)).filter((call) => call.command === 'sync.vault.download').map((call) => call.args)).toEqual([{ vaultId: VAULT }]);
});

test('U8: the members list shows an edit member read-only', async ({ page }) => {
  await setup(page, { members: [...ownerMembers, { accountId: OTHER, role: 'edit', state: 'active', email: 'b@example.test' }] });
  await page.goto('/');
  await openPeople(page);
  await expect(page.getByTestId(`sync-member-${OTHER}`)).toContainText('Can edit');
  await expect(page.getByTestId(`sync-member-${ACCOUNT}`)).toContainText('Owner');
});

/** Older doubles: every unknown command answers ok:null; sharing commands are absent. */
async function oldDouble(page: import('@playwright/test').Page, shareError = false) {
  await page.addInitScript((failSharing) => {
    (window as any).gumplySync = {
      onState(callback: (state: unknown) => void) {
        const list = ((window as any).__shareListeners ??= [] as Array<(state: unknown) => void>);
        list.push(callback);
        return () => { const index = list.indexOf(callback); if (index >= 0) list.splice(index, 1); };
      },
      async command(command: string) {
        if (command === 'sync.state') return { ok: true, result: { phase: 'ready', accountId: '33333333-3333-4333-8333-333333333333' } };
        if (command.startsWith('sync.invites.') || command.startsWith('sync.members.') || command === 'sync.share.lookup' || command === 'sync.share.invite') {
          return failSharing ? { error: 'bad_command' } : { ok: true, result: null };
        }
        return { ok: true, result: null };
      },
    };
  }, shareError);
  await page.route('**/api/health', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ desktop: true, vaultPath: '/vault' }) }));
}

test('U8: an older double without sharing commands still renders the dialog', async ({ page }) => {
  await oldDouble(page);
  await page.goto('/');
  await openAccount(page);
  // Nothing to answer: the section isn't there, and that is no error.
  await expect(page.getByTestId('sync-sign-out')).toBeVisible();
  await expect(page.getByTestId('sync-invitations')).toHaveCount(0);
});

test('U8: a sharing command error renders instead of throwing', async ({ page }) => {
  await oldDouble(page, true);
  await page.goto('/');
  await openAccount(page);
  await expect(page.getByTestId('sync-invites-error')).toContainText('Something went wrong');
});

test('U8-8: a vault turned on while the dialog is open shows Share without reopening', async ({ page }) => {
  await setup(page, { noVault: true, members: ownerMembers });
  await page.goto('/');
  await openPeople(page);
  await expect(page.getByTestId('sync-share-email')).toHaveCount(0);
  await page.evaluate((vaultId) => (window as any).__shareEmit({ kind: 'vault', vaultId, state: 'idle' }), VAULT);
  await expect(page.getByTestId('sync-share-email')).toBeVisible();
  await expect(page.getByTestId('sync-members')).toBeVisible();
  // An "off" event clears it again.
  await page.evaluate(() => (window as any).__shareEmit({ kind: 'vault', vaultId: '11111111-1111-4111-8111-111111111111', state: 'off' }));
  await expect(page.getByTestId('sync-share-email')).toHaveCount(0);
});

test('U9-2: owner Remove shows R1 wording and calls remove once; Revoke uses inviteId', async ({ page }) => {
  await setup(page, {
    lookup,
    members: [
      { accountId: ACCOUNT, role: 'owner', state: 'active', email: 'a@example.test' },
      { accountId: OTHER, role: 'edit', state: 'active', email: 'b@example.test' },
      { accountId: '55555555-5555-4555-8555-555555555555', role: 'edit', state: 'pending', email: 'c@example.test', inviteId: '66666666-6666-4666-8666-666666666666' },
    ],
  });
  await page.goto('/');
  await openPeople(page);
  // Invite role choice is back.
  await page.getByTestId('sync-share-email').fill('b@example.test');
  await page.getByTestId('sync-share-lookup').click();
  await expect(page.getByTestId('sync-share-role')).toBeVisible();
  // Revoke a pending invite by its inviteId.
  await page.getByTestId('sync-member-revoke-55555555-5555-4555-8555-555555555555').click();
  const calls = await page.evaluate(() => (window as any).__syncCalls as Array<{ command: string; args?: any }>);
  expect(calls.find((call) => call.command === 'sync.members.revoke')?.args).toMatchObject({ inviteId: '66666666-6666-4666-8666-666666666666' });
  // Remove carries R1's wording and calls once.
  let message = '';
  page.once('dialog', async (dialog) => { message = dialog.message(); await dialog.accept(); });
  await page.getByTestId(`sync-member-remove-${OTHER}`).click();
  await expect.poll(() => message).toContain('Full protection for new changes comes with the next app update.');
  const after = await page.evaluate(() => (window as any).__syncCalls as Array<{ command: string }>);
  expect(after.filter((call) => call.command === 'sync.members.remove')).toHaveLength(1);
});

test('U9-2: a non-owner sees no invite/role/remove controls but can Leave', async ({ page }) => {
  await setup(page, {
    accountId: OTHER,
    members: [
      { accountId: ACCOUNT, role: 'owner', state: 'active', email: 'a@example.test' },
      { accountId: OTHER, role: 'read', state: 'active', email: 'b@example.test' },
    ],
  });
  await page.goto('/');
  await openPeople(page);
  await expect(page.getByTestId('sync-share-email')).toHaveCount(0);
  await expect(page.getByTestId('sync-members').locator('select')).toHaveCount(0);
  await expect(page.getByTestId(`sync-member-remove-${OTHER}`)).toHaveCount(0);
  await expect(page.getByTestId('sync-members-leave')).toBeVisible();
});

test('U9-3: a removed binding shows the banner with Turn off and Link again', async ({ page }) => {
  await setup(page, { noVault: true });
  await page.goto('/');
  await openVault(page);
  await page.evaluate((vaultId) => (window as any).__shareEmit({ kind: 'vault', vaultId, state: 'removed' }), VAULT);
  await expect(page.getByTestId('sync-removed')).toBeVisible();
  await expect(page.getByTestId('sync-removed')).toContainText('You no longer have access to this shared vault');
  await expect(page.getByTestId('sync-removed-turn-off')).toBeVisible();
  await expect(page.getByTestId('sync-removed-link-again')).toBeVisible();
});

test('U9-3: a read binding shows the badge and the not-synced list', async ({ page }) => {
  await setup(page, { noVault: true });
  await page.goto('/');
  await openVault(page);
  await page.evaluate((vaultId) => (window as any).__shareEmit({ kind: 'vault', vaultId, state: 'idle', role: 'read', notSynced: ['Plan.md', 'Draft.md'] }), VAULT);
  await expect(page.getByTestId('sync-read-only')).toBeVisible();
  await expect(page.getByTestId('sync-read-only')).toContainText('Can read');
  await expect(page.getByTestId('sync-not-synced')).toContainText('Plan.md');
  await expect(page.getByTestId('sync-not-synced')).toContainText('Draft.md');
});

test('U9-3b: opening the dialog on an already-removed binding shows the banner', async ({ page }) => {
  await setup(page, { vaultState: { state: 'removed', role: 'read' } });
  await page.goto('/');
  await openVault(page);
  await expect(page.getByTestId('sync-removed')).toBeVisible();
});
