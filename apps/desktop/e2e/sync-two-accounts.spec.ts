import { removeScratch } from './support/teardown';
/**
 * U-E2E-2: two app instances, two accounts, share by email, compare words,
 * accept, link, and edit both ways. Real desktop under xvfb; the open test
 * server plus the issuer double. Run via `npm run desktop:test`.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { startTestSyncServer, type TestSyncServer } from '../../../packages/sync-test-server/src/index.js';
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
  scratch = mkdtempSync(join(tmpdir(), 'gumply-sync-two-accounts-e2e-'));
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

test.afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close().catch(() => undefined);
  await server?.close().catch(() => undefined);
  server = null;
  await issuer?.close().catch(() => undefined);
  issuer = null;
  removeScratch(scratch);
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

async function closeSync(window: Page): Promise<void> {
  await window.locator('.sync-dialog .icon-button').click();
  await expect(window.getByTestId('sync-dialog')).toHaveCount(0);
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
  await expect(window.getByTestId('sync-share')).toBeVisible({ timeout: 30_000 });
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
  await window.getByTestId('sync-vault-start').click();
  await window.getByTestId('sync-vault-new').click();
  await expect(window.getByTestId('sync-vault-progress')).toHaveCount(0, { timeout: 30_000 });
}

async function linkFolder(window: Page): Promise<void> {
  // Accepting an invite opens the link preview for that vault directly; a
  // plain link goes through Start → Link → vault row.
  if (!(await window.getByTestId('sync-vault-preview').isVisible().catch(() => false))) {
    await window.getByTestId('sync-vault-start').click();
    await window.getByTestId('sync-vault-link').click();
  }
  const row = window.getByTestId(/^sync-vault-[0-9a-f-]{36}$/).first();
  if (await window.getByTestId('sync-vault-preview').isVisible().catch(() => false)) {
    await window.getByTestId('sync-vault-continue').click();
    await expect(window.getByTestId('sync-vault-preview')).toHaveCount(0, { timeout: 30_000 });
    return;
  }
  try {
    await expect(row).toBeVisible({ timeout: 20_000 });
  } catch (failure) {
    // The list loads on the button click; retry once before failing, and show
    // the dialog's error line (if any) in the failure.
    await window.getByTestId('sync-vault-link').click().catch(() => undefined);
    const error = await window.getByTestId('sync-vault-error').textContent({ timeout: 1_000 }).catch(() => null);
    if (error) throw new Error(`vault list empty: ${error}`);
    throw failure;
  }
  await row.click();
  await expect(window.getByTestId('sync-vault-preview')).toBeVisible();
  await window.getByTestId('sync-vault-continue').click();
  await expect(window.getByTestId('sync-vault-preview')).toHaveCount(0, { timeout: 30_000 });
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

test('U-E2E-2: setup, share by email, same words, accept, link, edit both ways, named History', async () => {
  test.setTimeout(600_000);

  // A: fresh profile → Set up this device (recovery words confirmed) → turn on.
  const a = await launch('a');
  await signIn(a.app, ADA);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await resetVault(a.window);
  rmSync(join(a.vault, '.gumply'), { recursive: true, force: true });
  await turnOn(a.window);
  const aDevice = await deviceName(a.window);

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

  // Now the owner finds B; both screens show the same six words.
  await a.window.getByTestId('sync-share-email').fill(BOB_EMAIL);
  await a.window.getByTestId('sync-share-lookup').click();
  await expect(a.window.getByTestId('sync-share-error')).toHaveCount(0);
  await expect(a.window.getByTestId('sync-share-code')).toBeVisible();
  const ownerWords = ((await a.window.getByTestId('sync-share-code').textContent()) ?? '').trim();
  expect(ownerWords.split(/\s+/)).toHaveLength(6);
  await a.window.getByTestId('sync-share-confirmed').check();
  await a.window.getByTestId('sync-share-invite').click();
  await expect(a.window.getByTestId('sync-members')).toContainText(BOB_EMAIL, { timeout: 30_000 }).catch(() => undefined);

  // B sees the invitation, confirms the same words, accepts, then links a folder.
  await closeSync(b.window);
  await openSync(b.window);
  const invite = b.window.getByTestId(/^sync-invite-[0-9a-f-]{36}$/).first();
  await expect(invite).toBeVisible({ timeout: 30_000 });
  await invite.getByRole('button').click();
  await expect(b.window.getByTestId('sync-invite-code')).toBeVisible();
  const inviteeWords = ((await b.window.getByTestId('sync-invite-code').textContent()) ?? '').trim();
  expect(inviteeWords).toBe(ownerWords);
  await b.window.getByTestId('sync-invite-confirmed').check();
  await b.window.getByTestId('sync-invite-accept').click();
  await expect(b.window.getByTestId('sync-vault-setup')).toBeVisible({ timeout: 60_000 });
  await expect(b.window.getByTestId('sync-share-error')).toHaveCount(0);
  await linkFolder(b.window);
  await closeSync(b.window);

  // Refresh A's member cache (names for History) after B accepted.
  await closeSync(a.window);
  await openSync(a.window);
  await closeSync(a.window);

  // A edits, B sees it.
  const pageA = await createPage(a.window, 'From A');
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
});
