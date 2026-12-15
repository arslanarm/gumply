/**
 * U-E2E-2: two app instances, two accounts, share by email, compare words,
 * accept (a new vault; the open one is untouched), and edit both ways. Real desktop under xvfb; the open test
 * server plus the issuer double. Run via `npm run desktop:test`.
 *
 * Edits go through `PUT /api/pages/:id` (not the editor): this spec is about
 * sync/sharing; the editor typing path has its own e2e.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { startTestSyncServer, type TestSyncServer } from '../../../packages/sync-test-server/src/index.js';
import { closeApp, removeScratch, teardownStep } from './support/teardown';
import { scratchRoot } from '../../../test-support/scratch-dir';
import { DESKTOP_CLIENT_ID, startTestIssuer, type TestIssuer } from './support/oidc-issuer';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const ADA = 'account-ada';
const BOB = 'account-bob';
const ADA_EMAIL = 'ada@example.test';
const BOB_EMAIL = 'bob@example.test';
const SESSION_VARS = new Set([
  'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'DESKTOP_SESSION', 'KDE_FULL_SESSION',
  'KDE_SESSION_VERSION', 'GNOME_DESKTOP_SESSION_ID', 'GDK_BACKEND', 'QT_QPA_PLATFORM', 'SESSION_MANAGER',
]);

test.skip(
  process.platform === 'linux' && (process.env.GUMPLY_DESKTOP_HEADLESS !== '1' || !process.env.GUMPLY_TEST_DBUS),
  'Run via `npm run desktop:test` (virtual display + private D-Bus); refusing to touch the real desktop session.',
);

let scratch: string;
let issuer: TestIssuer | null = null;
let server: TestSyncServer | null = null;
let syncApiUrl = '';
const apps: ElectronApplication[] = [];

test.beforeEach(async () => {
  scratch = mkdtempSync(join(scratchRoot, 'gumply-sync-two-accounts-e2e-'));
  issuer = await startTestIssuer();
  const jwks = createRemoteJWKSet(new URL(issuer.jwksUri));
  server = await startTestSyncServer({
    auth: {
      verify: async (token) => {
        const { payload } = await jwtVerify(token, jwks, { issuer: issuer!.issuer });
        return { issuer: payload.iss ?? '', subject: payload.sub ?? '' };
      },
      resolveAccount: async (identity) => {
        const subject = (identity as { subject: string }).subject;
        return { id: subject };
      },
      isAllowlisted: async () => true,
    },
  });
  for (const [id, email] of [[ADA, ADA_EMAIL], [BOB, BOB_EMAIL]] as const) {
    server.createAccount(id);
    server.setAccountEmail(id, email);
  }
  syncApiUrl = server.baseUrl;
});

test.afterEach(async ({}, testInfo) => {
  // #dnxgv4cb: every step is bounded and logged, and the tree goes even when a close hangs.
  try {
    while (apps.length > 0) await closeApp(apps.pop()!, `app ${apps.length + 1}`);
    await teardownStep("server", () => server?.close());
    await teardownStep("issuer", () => issuer?.close());
  } finally {
    server = null;
    issuer = null;
    removeScratch(scratch, testInfo);
  }
});

function isolatedEnv(name: string): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('XDG_') && !SESSION_VARS.has(key)) base[key] = value;
  }
  const home = join(scratch, name, 'home');
  const dirs = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_RUNTIME_DIR: join(scratch, name, 'runtime'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.env.GUMPLY_TEST_DBUS) base.DBUS_SESSION_BUS_ADDRESS = process.env.GUMPLY_TEST_DBUS;
  return { ...base, ...dirs };
}

async function launch(name: string): Promise<{ app: ElectronApplication; window: Page; vault: string }> {
  const userData = join(scratch, name, 'user-data');
  const vault = join(scratch, name, 'vault');
  mkdirSync(userData, { recursive: true });
  const app = await electron.launch({
    args: ['--ozone-platform=x11', appDir],
    env: {
      ...isolatedEnv(name),
      GUMPLY_DESKTOP_USER_DATA: userData,
      GUMPLY_DESKTOP_VAULT: vault,
      GUMPLY_DESKTOP_PORT: '0',
      GUMPLY_SPELLCHECK_DICTIONARY_URL: 'http://127.0.0.1:9/',
      GUMPLY_SYNC_DEV: '1',
      GUMPLY_SYNC_ISSUER: issuer!.issuer,
      GUMPLY_SYNC_CLIENT_ID: DESKTOP_CLIENT_ID,
      GUMPLY_SYNC_API_URL: syncApiUrl,
      GUMPLY_SYNC_RESOURCE: 'https://sync-api.test',
      GUMPLY_SYNC_PASSWORD_STORE: 'basic',
    },
  });
  apps.push(app);
  const window = await app.firstWindow({ timeout: 60_000 });
  await window.waitForLoadState('domcontentloaded');
  return { app, window, vault };
}

class Cookies {
  private readonly jar = new Map<string, string>();
  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0) headers.set('cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '));
    const response = await fetch(input, { ...init, headers, redirect: 'manual' });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) this.jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return response;
  }
}

async function completeLogin(issuerUrl: string, authorizeUrl: string, account: string): Promise<URL> {
  const cookies = new Cookies();
  const origin = new URL(issuerUrl).origin;
  let current = new URL(authorizeUrl);
  for (let step = 0; step < 8; step += 1) {
    const response = await cookies.fetch(current);
    const location = response.headers.get('location');
    if (!location) throw new Error(`interaction step ${step}: no redirect`);
    const next = new URL(location, issuerUrl);
    if (next.origin !== origin) return next;
    const uid = next.pathname.match(/^\/interaction\/([^/]+)/)?.[1];
    if (!uid) throw new Error(`unexpected ${next.pathname}`);
    const page = await (await cookies.fetch(next)).text();
    const prompt = page.includes('value="login"') ? 'login' : 'consent';
    const body = prompt === 'login' ? `prompt=login&login=${encodeURIComponent(account)}` : 'prompt=consent';
    const submitted = await cookies.fetch(next, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    const redirect = submitted.headers.get('location');
    if (!redirect) throw new Error(`${prompt} gave no redirect`);
    current = new URL(redirect, issuerUrl);
  }
  throw new Error('too many interaction steps');
}

async function signIn(app: ElectronApplication, account: string): Promise<void> {
  await app.evaluate(({ shell }) => {
    const g = globalThis as { __syncOpened?: string | null };
    g.__syncOpened = null;
    (shell as unknown as { openExternal: (url: string) => Promise<void> }).openExternal = async (url: string) => {
      g.__syncOpened = url;
    };
  });
  const pending = app.evaluate(async () => {
    const sync = (globalThis as { __gumplySync?: { signIn(): Promise<unknown> } }).__gumplySync;
    if (!sync) throw new Error('sync auth was not enabled');
    return sync.signIn();
  });
  await expect.poll(() => app.evaluate(() => (globalThis as { __syncOpened?: string | null }).__syncOpened ?? null), { timeout: 20_000 }).not.toBeNull();
  const authorize = await app.evaluate(() => (globalThis as { __syncOpened?: string | null }).__syncOpened as string);
  const callback = await completeLogin(issuer!.issuer, authorize, account);
  await fetch(callback);
  await expect(pending).resolves.toMatchObject({ signedIn: true, accountId: account });
}

async function openSync(window: Page): Promise<void> {
  if (await window.getByTestId('sync-dialog').isVisible().catch(() => false)) return;
  await window.getByTestId('settings-button').click();
  await window.getByTestId('settings-sync').click();
  await expect(window.getByTestId('sync-dialog')).toBeVisible();
}

/** Vault settings for the open vault; Account, if it is open, is closed first. */
async function openVault(window: Page): Promise<void> {
  if (await window.getByTestId('vault-settings').isVisible().catch(() => false)) return;
  if (await window.getByTestId('sync-dialog').isVisible().catch(() => false)) await window.locator('.sync-dialog .icon-button').click();
  await window.getByTestId('sync-status').click();
  await expect(window.getByTestId('vault-settings')).toBeVisible();
}

/** Vault settings → People. */
async function openPeople(window: Page): Promise<void> {
  await openVault(window);
  await window.getByTestId('vault-settings-tab-people').click();
  await expect(window.getByTestId('sync-share')).toBeVisible();
}

async function closeSync(window: Page): Promise<void> {
  await window.locator('.sync-dialog .icon-button').click();
  await expect(window.locator('.sync-dialog')).toHaveCount(0);
}

async function setupFirstDevice(window: Page): Promise<void> {
  await window.getByTestId('sync-setup').click();
  await expect(window.getByTestId('sync-recovery')).toBeVisible();
  const words: string[] = [];
  for (let index = 0; index < 12; index += 1) {
    words.push(((await window.getByTestId(`sync-word-${index}`).textContent()) ?? '').replace(/^\d+/, '').trim());
  }
  const hint = await window.getByTestId('sync-recovery').locator('.mcp-note').filter({ hasText: 'Type word' }).innerText();
  const numbers = [...hint.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
  await window.getByTestId('sync-confirm-0').fill(words[numbers[0]! - 1]!);
  await window.getByTestId('sync-confirm-1').fill(words[numbers[1]! - 1]!);
  await window.getByTestId('sync-confirm').click();
  await expect(window.getByTestId('sync-recovery')).toHaveCount(0);
  // Ready, not stuck on "Set up this device".
  await expect(window.getByTestId('sync-add-device')).toBeVisible({ timeout: 30_000 });
  await expect(window.getByTestId('sync-sign-out')).toBeVisible();
  await expect(window.getByTestId('sync-setup')).toHaveCount(0);
}

async function resetVault(window: Page): Promise<void> {
  await window.evaluate(async () => {
    const pages = (await (await fetch('/api/pages')).json()) as Array<{ id: string }>;
    for (const page of pages) await fetch(`/api/pages/${encodeURIComponent(page.id)}`, { method: 'DELETE' });
    await fetch('/api/trash', { method: 'DELETE' });
  });
}

async function turnOn(window: Page): Promise<void> {
  await openVault(window);
  await window.getByTestId('sync-vault-start').click();
  await window.getByTestId('sync-vault-new').click();
  await expect(window.getByTestId('sync-vault-progress')).toHaveCount(0, { timeout: 30_000 });
}

/** Every file under a folder, by path and bytes. */
function filesUnder(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) out[join(entry.parentPath, entry.name)] = readFileSync(join(entry.parentPath, entry.name)).toString('latin1');
  }
  return out;
}

async function createPage(window: Page, title: string): Promise<string> {
  return window.evaluate(async (title) => {
    const response = await fetch('/api/pages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    return ((await response.json()) as { id: string }).id;
  }, title);
}

async function edit(window: Page, id: string, content: string): Promise<void> {
  await window.evaluate(async ({ id, content }) => {
    const response = await fetch(`/api/pages/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    if (!response.ok) throw new Error(`edit failed ${response.status}`);
  }, { id, content });
}

async function content(window: Page, id: string): Promise<string> {
  return window.evaluate(async (id) => {
    const response = await fetch(`/api/pages/${encodeURIComponent(id)}`);
    if (!response.ok) return '';
    return ((await response.json()) as { content?: string }).content ?? '';
  }, id);
}

async function titles(window: Page): Promise<string[]> {
  return window.evaluate(async () => {
    const items = (await (await fetch('/api/pages')).json()) as Array<{ title: string; children?: Array<{ title: string }> }>;
    const all: string[] = [];
    for (const item of items) {
      all.push(item.title);
      for (const child of item.children ?? []) all.push(child.title);
    }
    return all.sort();
  });
}

async function historyClients(window: Page, id: string): Promise<string[]> {
  return window.evaluate(async (id) => {
    const response = await fetch(`/api/history/${encodeURIComponent(id)}`);
    const list = (await response.json()) as { items?: Array<{ client?: string }> };
    return (list.items ?? []).map((version) => version.client ?? '').filter(Boolean);
  }, id);
}

async function deviceName(window: Page): Promise<string> {
  const text = (await window.getByTestId('sync-account').textContent()) ?? '';
  return text.split('·')[1]?.trim() ?? '';
}

test('U-E2E-2: setup, share by email, same words, accept into a new vault, edit both ways, named History', async () => {
  test.setTimeout(600_000);

  // A: fresh profile → Set up this device (recovery words confirmed) → turn on.
  const a = await launch('a');
  await signIn(a.app, ADA);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await resetVault(a.window);
  rmSync(join(a.vault, '.gumply'), { recursive: true, force: true });
  const aDevice = await deviceName(a.window);
  await turnOn(a.window);
  // A has one real page before sharing, so B's link has something to download.
  const pageA = await createPage(a.window, 'From A');
  await expect.poll(() => titles(a.window), { timeout: 30_000 }).toContain('From A');

  await openPeople(a.window);
  // Negative: B has not set up yet, so the email does not resolve.
  await a.window.getByTestId('sync-share-email').fill(BOB_EMAIL);
  await a.window.getByTestId('sync-share-lookup').click();
  await expect(a.window.getByTestId('sync-share-error')).toContainText('No account with that email can sync here.');

  // B: fresh profile → Set up this device, same first-class flow.
  const b = await launch('b');
  await signIn(b.app, BOB);
  await openSync(b.window);
  await setupFirstDevice(b.window);
  const bDevice = await deviceName(b.window);
  await resetVault(b.window);
  rmSync(join(b.vault, '.gumply'), { recursive: true, force: true });
  // B's open vault is private and not empty (#tcue7arx).
  // Written on disk: a page edited in the app gets its usual History version on any vault switch.
  writeFileSync(join(b.vault, 'My diary.md'), 'nobody else may read this\n');
  await expect.poll(() => titles(b.window), { timeout: 30_000 }).toEqual(['My diary']);

  // Now the owner finds B; both screens show the same six words.
  await a.window.getByTestId('sync-share-email').fill(BOB_EMAIL);
  await a.window.getByTestId('sync-share-lookup').click();
  await expect(a.window.getByTestId('sync-share-error')).toHaveCount(0);
  await expect(a.window.getByTestId('sync-share-code')).toBeVisible();
  const ownerWords = ((await a.window.getByTestId('sync-share-code').textContent()) ?? '').trim();
  expect(ownerWords.split(/\s+/)).toHaveLength(6);
  await a.window.getByTestId('sync-share-confirmed').check();
  await a.window.getByTestId('sync-share-invite').click();
  await expect(a.window.getByTestId('sync-members')).toContainText(BOB_EMAIL, { timeout: 30_000 });

  // B sees the invitation, confirms the same words, and accepts.
  await closeSync(b.window);
  await openSync(b.window);
  const invite = b.window.getByTestId(/^sync-invite-[0-9a-f-]{36}$/).first();
  await expect(invite).toBeVisible({ timeout: 30_000 });
  await invite.getByRole('button').click();
  await expect(b.window.getByTestId('sync-invite-code')).toBeVisible();
  const inviteeWords = ((await b.window.getByTestId('sync-invite-code').textContent()) ?? '').trim();
  expect(inviteeWords).toBe(ownerWords);
  await b.window.getByTestId('sync-invite-confirmed').check();
  const suggested = ((await b.window.getByTestId('sync-invite-folder').textContent()) ?? '').trim();
  expect(suggested.startsWith(join(scratch, 'b', 'home'))).toBe(true);
  expect(suggested.endsWith(`Shared by ${ADA_EMAIL}`)).toBe(true);
  // B picks another place (#fkzkfwyi). The native dialog is answered here, not shown.
  const place = join(scratch, 'b', 'Chosen place');
  mkdirSync(place);
  await b.app.evaluate(({ dialog }, picked) => {
    (dialog as unknown as { showOpenDialog: () => Promise<unknown> }).showOpenDialog = async () => ({ canceled: false, filePaths: [picked] });
  }, place);
  await b.window.getByTestId('sync-invite-choose-folder').click();
  const sharedFolder = join(place, `Shared by ${ADA_EMAIL}`);
  await expect(b.window.getByTestId('sync-invite-folder')).toHaveText(sharedFolder);
  // Choosing makes and accepts nothing yet.
  expect(readdirSync(place)).toEqual([]);
  const privateBefore = filesUnder(b.vault);
  const aTitles = await titles(a.window);
  const serverVaults = server!.vaultCount();
  await b.window.getByTestId('sync-invite-accept').click();
  // The window reloads on the new vault: the dialog goes away by itself.
  await expect(b.window.getByTestId('sync-dialog')).toHaveCount(0, { timeout: 60_000 });
  await b.window.waitForURL(/127\.0\.0\.1/);
  await expect(b.window.getByTestId('settings-button')).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => titles(b.window), { timeout: 60_000 }).toEqual(aTitles);
  expect(aTitles).toContain('From A');
  expect(readdirSync(sharedFolder)).toContain('From A.md');
  expect(existsSync(suggested)).toBe(false);
  // No demo pages for a shared vault: they would be uploaded to A. The marker shows that
  // seeding ran at all, also when the shared pages arrived before it.
  expect(existsSync(join(sharedFolder, '.gumply', 'demo-seeded.json'))).toBe(false);
  // Bound and live, not waiting for another step.
  await openVault(b.window);
  await expect(b.window.getByTestId('sync-opening-shared')).toHaveCount(0);
  await openPeople(b.window);
  await expect(b.window.getByTestId('sync-members')).toContainText(ADA_EMAIL, { timeout: 30_000 });
  await closeSync(b.window);

  // The avatar has the real account's email: the sign-in gives none, the vault's people do (#e38iyzkh).
  await expect(a.window.getByTestId('sync-avatar')).toContainText(ADA_EMAIL, { timeout: 30_000 });
  await expect(b.window.getByTestId('sync-avatar')).toContainText(BOB_EMAIL, { timeout: 30_000 });

  // Refresh A's member cache (names for History) after B accepted.
  await closeSync(a.window);
  await openPeople(a.window);
  await closeSync(a.window);

  // The new vault opens on its only page, as a live session; rounds leave a live page alone
  // (L-W1-6) and these edits bypass the editor. So B looks at another page meanwhile.
  const parked = await createPage(b.window, 'Open on B');
  await b.window.evaluate((id) => { window.location.hash = `#/${encodeURIComponent(id)}`; }, parked);
  await expect(b.window).toHaveTitle(/Open on B/);

  // A edits, B sees it.
  await edit(a.window, pageA, 'edited on A\n');
  await expect.poll(() => content(b.window, pageA), { timeout: 120_000 }).toContain('edited on A');

  // B edits another page, A sees it.
  const pageB = await createPage(b.window, 'From B');
  await edit(b.window, pageB, 'edited on B\n');
  await expect.poll(() => content(a.window, pageB), { timeout: 120_000 }).toContain('edited on B');

  // A1: each side names the other person's device in History.
  await expect.poll(async () => (await historyClients(b.window, pageA)).join('\n'), { timeout: 60_000 })
    .toContain(`(${ADA_EMAIL})`);
  const onB = await historyClients(b.window, pageA);
  expect(onB.some((client) => client.startsWith(`${aDevice} (${ADA_EMAIL})`))).toBe(true);
  await expect.poll(async () => (await historyClients(a.window, pageB)).join('\n'), { timeout: 60_000 })
    .toContain(`(${BOB_EMAIL})`);
  const onA = await historyClients(a.window, pageB);
  expect(onA.some((client) => client.startsWith(`${bDevice} (${BOB_EMAIL})`))).toBe(true);

  // After edits both ways: B's own vault is byte-identical, and none of it reached A or the server.
  expect(filesUnder(b.vault)).toEqual(privateBefore);
  expect(await titles(a.window)).toEqual(['From A', 'From B', 'Open on B']);
  expect(await titles(b.window)).toEqual(['From A', 'From B', 'Open on B']);
  expect(JSON.stringify(filesUnder(a.vault))).not.toContain('nobody else may read this');
  expect(JSON.stringify(privateBefore)).toContain('nobody else may read this');
  expect(server!.vaultCount()).toBe(serverVaults);

  // "Vault settings…" on B's own vault, which isn't open: it opens first, then shows its settings (#m9tgvbeg).
  await b.window.locator('[data-testid="vault-rail-item"][aria-selected="false"]').first().click({ button: 'right' });
  await b.window.getByTestId('vault-rail-settings').click();
  await expect(b.window.getByTestId('vault-settings').getByRole('heading', { level: 2 })).toHaveText(`This vault: ${basename(b.vault)}`, { timeout: 60_000 });
  await expect(b.window.getByTestId('sync-vault-start')).toBeVisible();
  expect(await titles(b.window)).toEqual(['My diary']);
  await closeSync(b.window);
  // Once: the next start of the window shows nothing.
  await b.window.reload();
  await expect(b.window.getByTestId('sync-status')).toContainText('Sync off', { timeout: 30_000 });
  await expect(b.window.getByTestId('vault-settings')).toHaveCount(0);
});

test('a reader who becomes an editor is asked before their files are uploaded (#v6nns3e8)', async () => {
  test.setTimeout(600_000);
  const command = (window: Page, name: string, args: unknown = {}): Promise<unknown> =>
    window.evaluate(async ([name, args]) => {
      const bridge = (window as unknown as { gumplySync: { command(name: string, args: unknown): Promise<{ ok: boolean; result?: unknown; error?: string }> } }).gumplySync;
      const answer = await bridge.command(name as string, args);
      if (!answer.ok) throw new Error(answer.error);
      return answer.result;
    }, [name, args] as const);

  const a = await launch('a');
  await signIn(a.app, ADA);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await resetVault(a.window);
  rmSync(join(a.vault, '.gumply'), { recursive: true, force: true });
  await turnOn(a.window);
  await createPage(a.window, 'From A');
  const b = await launch('b');
  await signIn(b.app, BOB);
  await openSync(b.window);
  await setupFirstDevice(b.window);

  // The invitation's own screens are covered above.
  const vaultId = ((await command(a.window, 'sync.state')) as { vaultId: string }).vaultId;
  const { code } = (await command(a.window, 'sync.share.lookup', { email: BOB_EMAIL })) as { code: { qr: string } };
  await command(a.window, 'sync.share.invite', { vaultId, accountId: BOB, role: 'read', codeConfirmed: true, qr: code.qr });
  const [invite] = (await command(b.window, 'sync.invites.list')) as Array<{ id: string; code: { qr: string } }>;
  const { folder } = (await command(b.window, 'sync.shared.folder', { inviteId: invite!.id })) as { folder: string };
  // Accepting reloads the window on the new vault, so its answer may never arrive.
  await command(b.window, 'sync.invites.accept', { inviteId: invite!.id, codeConfirmed: true, qr: invite!.code.qr }).catch(() => undefined);
  await expect.poll(() => existsSync(join(folder, 'From A.md')), { timeout: 60_000 }).toBe(true);
  await expect(b.window.getByTestId('settings-button')).toBeVisible({ timeout: 30_000 });

  writeFileSync(join(folder, 'My diary.md'), 'nobody else may read this\n');
  const stateOfB = async () => (await command(b.window, 'sync.state').catch(() => null)) as { role?: string; notSynced?: string[] } | null;
  await expect.poll(async () => (await stateOfB())?.notSynced ?? [], { timeout: 60_000 }).toContain('My diary.md');
  const commits = server!.commits(vaultId).length;

  await command(a.window, 'sync.members.setRole', { vaultId, accountId: BOB, role: 'edit' });
  // Any change starts B's next round; a poll would too.
  writeFileSync(join(folder, 'My diary.md'), 'nobody else may read this yet\n');
  const prompt = b.window.getByTestId('sync-held-back');
  await expect(prompt).toBeVisible({ timeout: 90_000 });
  await expect(prompt).toContainText(`uploaded to a vault shared by ${ADA_EMAIL}. Everyone in that vault will see`);
  await expect(b.window.getByTestId('sync-held-back-files')).toContainText('My diary.md');
  expect(server!.commits(vaultId)).toHaveLength(commits);

  // Enter keeps them here.
  await expect(b.window.getByTestId('sync-held-back-keep')).toBeFocused();
  await b.window.keyboard.press('Enter');
  await expect(prompt).toHaveCount(0);

  // A page made after that syncs without a question.
  await createPage(b.window, 'For everyone');
  await expect.poll(() => titles(a.window), { timeout: 120_000 }).toContain('For everyone');
  await expect(prompt).toHaveCount(0);
  expect(await titles(a.window)).not.toContain('My diary');

  // They can still change their mind in Vault settings.
  await openVault(b.window);
  await b.window.getByTestId('sync-kept-here-review').click();
  await b.window.getByTestId('sync-held-back-upload').click();
  await expect.poll(() => titles(a.window), { timeout: 120_000 }).toContain('My diary');
});

async function readerFollowsLive(order: 'owner' | 'reader') {
  const command = (window: Page, name: string, args: unknown = {}): Promise<unknown> =>
    window.evaluate(async ([name, args]) => {
      const bridge = (window as unknown as { gumplySync: { command(name: string, args: unknown): Promise<{ ok: boolean; result?: unknown; error?: string }> } }).gumplySync;
      const answer = await bridge.command(name as string, args);
      if (!answer.ok) throw new Error(answer.error);
      return answer.result;
    }, [name, args] as const);
  const editor = (window: Page) => window.getByTestId('editor').locator('.ProseMirror');
  const open = async (window: Page, id: string) => {
    // Sync's dialogs (Account, Vault settings) are modal: the sidebar is inert under them.
    for (let i = 0; i < 3 && await window.locator('.sync-dialog').first().isVisible().catch(() => false); i += 1) {
      await window.keyboard.press('Escape');
    }
    await expect(window.locator('.sync-dialog')).toHaveCount(0);
    await window.getByTestId(`page-item-${id}`).click();
    await expect(editor(window)).toBeVisible({ timeout: 30_000 });
  };

  const a = await launch('a');
  await signIn(a.app, ADA);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await resetVault(a.window);
  rmSync(join(a.vault, '.gumply'), { recursive: true, force: true });
  await turnOn(a.window);
  const pageId = await createPage(a.window, 'Shared live');
  await edit(a.window, pageId, 'Written by Ada.\n\nSecond paragraph.\n');
  const otherId = await createPage(a.window, 'Other');
  const b = await launch('b');
  await signIn(b.app, BOB);
  await openSync(b.window);
  await setupFirstDevice(b.window);

  const vaultId = ((await command(a.window, 'sync.state')) as { vaultId: string }).vaultId;
  const { code } = (await command(a.window, 'sync.share.lookup', { email: BOB_EMAIL })) as { code: { qr: string } };
  await command(a.window, 'sync.share.invite', { vaultId, accountId: BOB, role: 'read', codeConfirmed: true, qr: code.qr });
  const [invite] = (await command(b.window, 'sync.invites.list')) as Array<{ id: string; code: { qr: string } }>;
  const { folder } = (await command(b.window, 'sync.shared.folder', { inviteId: invite!.id })) as { folder: string };
  await command(b.window, 'sync.invites.accept', { inviteId: invite!.id, codeConfirmed: true, qr: invite!.code.qr }).catch(() => undefined);
  const fileA = join(a.vault, 'Shared live.md');
  const fileB = join(folder, 'Shared live.md');
  await expect.poll(() => existsSync(fileB) && readFileSync(fileB, 'utf8').includes('Second paragraph.'), { timeout: 120_000 }).toBe(true);
  await expect(b.window.getByTestId('settings-button')).toBeVisible({ timeout: 30_000 });
  const copies = () => readdirSync(folder).filter((name) => name.includes('Gumply sync conflict'));
  const synced = readFileSync(fileB);

  // Both on the page; the reader sees the owner type, live. Both open orders are covered: when the
  // reader opens first, its join makes the still-empty room the owner must then seed (#vk3am832).
  const [first, second] = order === 'reader' ? [b.window, a.window] : [a.window, b.window];
  await open(first, pageId);
  await open(second, pageId);
  await expect(editor(b.window)).toHaveAttribute('contenteditable', 'false', { timeout: 30_000 });
  await editor(a.window).getByText('Second paragraph.').click();
  await a.window.keyboard.press('End');
  await a.window.keyboard.type(' Ada typing live', { delay: 25 });
  await expect(editor(b.window)).toContainText('Ada typing live', { timeout: 60_000 });
  // The reader's device writes nothing of its own: its file is still the synced one.
  await b.window.waitForTimeout(3_000);
  expect(readFileSync(fileB).equals(synced)).toBe(true);

  // The reader leaves, then the owner: the reader's file becomes the owner's, with no copy.
  await open(b.window, otherId);
  await open(a.window, otherId);
  await expect.poll(() => readFileSync(fileA, 'utf8').includes('Ada typing live') && readFileSync(fileB, 'utf8') === readFileSync(fileA, 'utf8'), { timeout: 180_000 }).toBe(true);
  expect(copies()).toEqual([]);

  // A later edit by the owner still arrives.
  await edit(a.window, pageId, 'Written by Ada.\n\nThird version from Ada.\n');
  await expect.poll(() => readFileSync(fileB, 'utf8').includes('Third version from Ada.') && readFileSync(fileB, 'utf8') === readFileSync(fileA, 'utf8'), { timeout: 120_000 }).toBe(true);
  expect(copies()).toEqual([]);
  expect(((await command(b.window, 'sync.state')) as { notSynced?: string[] }).notSynced ?? []).toEqual([]);
}

for (const order of ['owner', 'reader'] as const) {
  test(`a reader who watches a live page keeps following the owner, with no conflict copies (#5vjgzpbb, ${order} opens first)`, async () => {
    test.setTimeout(600_000);
    await readerFollowsLive(order);
  });
}
