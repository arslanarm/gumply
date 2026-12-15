/**
 * C2: desktop sign-in against the in-process OIDC issuer double, under xvfb.
 *
 * `shell.openExternal` is intercepted in the main process, the authorize URL is
 * driven with fetch (the double's dev login/consent forms), and the loopback
 * callback is fetched so the app's listener completes. The session is then read
 * back through `safeStorage`; the renderer never sees it.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { closeApp, removeScratch, teardownStep } from './support/teardown';
import { scratchRoot } from '../../../test-support/scratch-dir';
import { DESKTOP_CLIENT_ID, startTestIssuer, type TestIssuer } from './support/oidc-issuer';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');

const SESSION_VARS = new Set([
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'DESKTOP_SESSION',
  'KDE_FULL_SESSION',
  'KDE_SESSION_VERSION',
  'GNOME_DESKTOP_SESSION_ID',
  'GDK_BACKEND',
  'QT_QPA_PLATFORM',
  'SESSION_MANAGER',
]);

test.skip(
  process.platform === 'linux' && (process.env.GUMPLY_DESKTOP_HEADLESS !== '1' || !process.env.GUMPLY_TEST_DBUS),
  'Run via `npm run desktop:test` (virtual display + private D-Bus); refusing to touch the real desktop session.',
);

let scratch: string;
let vault: string;
let userData: string;
let app: ElectronApplication | null = null;
let issuer: TestIssuer | null = null;

test.beforeEach(() => {
  scratch = mkdtempSync(join(scratchRoot, 'gumply-sync-auth-'));
  vault = join(scratch, 'vault');
  userData = join(scratch, 'user-data');
  mkdirSync(userData, { recursive: true });
});

test.afterEach(async ({}, testInfo) => {
  // #dnxgv4cb: every step is bounded and logged, and the tree goes even when a close hangs.
  try {
    await teardownStep('issuer', () => issuer?.close());
    if (app) {
      const child = app.process();
      await closeApp(app, 'app');
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  } finally {
    issuer = null;
    app = null;
    removeScratch(scratch, testInfo);
  }
});

function isolatedEnv(): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('XDG_') && !SESSION_VARS.has(key)) base[key] = value;
  }
  const home = join(scratch, 'home');
  const dirs = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_RUNTIME_DIR: join(scratch, 'runtime'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { ...base, ...dirs };
}

/** A minimal cookie jar: the issuer's interaction flow needs its own session cookie. */
class Cookies {
  private readonly jar = new Map<string, string>();

  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0) headers.set('cookie', [...this.jar].map(([name, value]) => `${name}=${value}`).join('; '));
    const response = await fetch(input, { ...init, headers, redirect: 'manual' });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) this.jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return response;
  }
}

/** Walk the dev interaction pages (login, then consent) until the client callback. */
async function completeBrowserLogin(issuerUrl: string, authorizeUrl: string, accountId: string): Promise<URL> {
  const cookies = new Cookies();
  const issuerOrigin = new URL(issuerUrl).origin;
  let current = new URL(authorizeUrl);
  for (let step = 0; step < 8; step += 1) {
    const response = await cookies.fetch(current);
    const location = response.headers.get('location');
    if (!location) throw new Error(`interaction step ${step}: no redirect`);
    const next = new URL(location, issuerUrl);
    if (next.origin !== issuerOrigin) return next;

    const uid = next.pathname.match(/^\/interaction\/([^/]+)/)?.[1];
    if (!uid) throw new Error(`interaction step ${step}: unexpected ${next.pathname}`);
    const page = await (await cookies.fetch(next)).text();
    const prompt = page.includes('value="login"') ? 'login' : 'consent';
    const body = prompt === 'login' ? `prompt=login&login=${encodeURIComponent(accountId)}` : 'prompt=consent';
    const submitted = await cookies.fetch(next, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    const redirect = submitted.headers.get('location');
    if (!redirect) throw new Error(`interaction step ${step}: ${prompt} gave no redirect`);
    current = new URL(redirect, issuerUrl);
  }
  throw new Error('too many interaction steps');
}

test('signs in with OIDC + PKCE, stores tokens in safeStorage, and signs out', async () => {
  issuer = await startTestIssuer();
  app = await electron.launch({
    args: ['--ozone-platform=x11', appDir],
    env: {
      ...isolatedEnv(),
      GUMPLY_DESKTOP_USER_DATA: userData,
      GUMPLY_DESKTOP_VAULT: vault,
      GUMPLY_SPELLCHECK_DICTIONARY_URL: 'http://127.0.0.1:9/',
      GUMPLY_SYNC_DEV: '1',
      GUMPLY_SYNC_ISSUER: issuer.issuer,
      GUMPLY_SYNC_CLIENT_ID: DESKTOP_CLIENT_ID,
      // No keyring inside the private D-Bus; Chromium's basic_text store is enough for the test.
      GUMPLY_SYNC_PASSWORD_STORE: 'basic',
    },
  });
  const launched = app;
  const window = await launched.firstWindow({ timeout: 60_000 });
  await window.waitForLoadState('domcontentloaded');

  // Capture the system-browser URL in the main process instead of opening it.
  await launched.evaluate(({ shell }) => {
    const g = globalThis as { __syncOpened?: string | null };
    g.__syncOpened = null;
    (shell as unknown as { openExternal: (url: string) => Promise<void> }).openExternal = async (url: string) => {
      g.__syncOpened = url;
    };
  });

  const signIn = launched.evaluate(async () => {
    const sync = (globalThis as { __gumplySync?: { signIn(): Promise<unknown> } }).__gumplySync;
    if (!sync) throw new Error('sync auth was not enabled');
    return sync.signIn();
  });

  await expect
    .poll(() => launched.evaluate(() => (globalThis as { __syncOpened?: string | null }).__syncOpened ?? null), {
      timeout: 20_000,
    })
    .not.toBeNull();
  const authorizeUrl = await launched.evaluate(
    () => (globalThis as { __syncOpened?: string | null }).__syncOpened as string,
  );

  // The authorize URL carries PKCE (S256), state, nonce and a loopback redirect.
  const authorize = new URL(authorizeUrl);
  expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
  expect(authorize.searchParams.get('code_challenge')).toBeTruthy();
  expect(authorize.searchParams.get('state')).toBeTruthy();
  expect(authorize.searchParams.get('nonce')).toBeTruthy();
  expect(authorize.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

  const callback = await completeBrowserLogin(issuer.issuer, authorizeUrl, 'account-ada');
  expect(callback.pathname).toBe('/callback');
  await fetch(callback);

  await expect(signIn).resolves.toEqual({ signedIn: true, accountId: 'account-ada' });
  await expect(launched.evaluate(() => (globalThis as { __gumplySync?: { status(): Promise<unknown> } }).__gumplySync!.status())).resolves.toEqual({
    signedIn: true,
    accountId: 'account-ada',
  });

  // The renderer has no preload and must not see the auth object or any token.
  await expect(window.evaluate(() => typeof (globalThis as { __gumplySync?: unknown }).__gumplySync)).resolves.toBe('undefined');

  // The session on disk is a safeStorage envelope; its plaintext holds the tokens.
  const sessionFile = join(userData, 'sync-session.json');
  expect(existsSync(sessionFile)).toBe(true);
  const raw = readFileSync(sessionFile, 'utf8');
  const envelope = JSON.parse(raw) as { version: number; data: string };
  expect(envelope.version).toBe(1);
  const session = JSON.parse(
    await launched.evaluate(({ safeStorage }, data) => safeStorage.decryptString(Buffer.from(data, 'base64')), envelope.data),
  ) as { accountId: string; accessToken: string; refreshToken?: string };
  expect(session.accountId).toBe('account-ada');
  expect(session.accessToken.length).toBeGreaterThan(20);
  expect(session.refreshToken).toBeTruthy();
  expect(raw).not.toContain(session.accessToken);
  expect(raw).not.toContain(session.refreshToken);

  // Sign out clears the session and the status.
  await launched.evaluate(() => (globalThis as { __gumplySync?: { signOut(): Promise<void> } }).__gumplySync!.signOut());
  await expect(launched.evaluate(() => (globalThis as { __gumplySync?: { status(): Promise<unknown> } }).__gumplySync!.status())).resolves.toEqual({
    signedIn: false,
  });
  expect(existsSync(sessionFile)).toBe(false);

  const appProcess = launched.process();
  await launched.close();
  if (appProcess.exitCode === null && appProcess.signalCode === null) appProcess.kill('SIGKILL');
  app = null;
});

test('L1: a missing client id logs the disabled reason once logging is open', async () => {
  app = await electron.launch({
    args: ['--ozone-platform=x11', appDir],
    env: {
      ...isolatedEnv(),
      GUMPLY_DESKTOP_USER_DATA: userData,
      GUMPLY_DESKTOP_VAULT: vault,
      GUMPLY_SPELLCHECK_DICTIONARY_URL: 'http://127.0.0.1:9/',
      GUMPLY_SYNC_ISSUER: 'https://issuer.test',
      GUMPLY_SYNC_CLIENT_ID: '',
    },
  });
  await app.firstWindow({ timeout: 60_000 });
  const logPath = join(userData, 'logs', 'main.log');
  await expect
    .poll(() => (existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''), { timeout: 20_000 })
    .toContain('sync: disabled (no client id)');
});
