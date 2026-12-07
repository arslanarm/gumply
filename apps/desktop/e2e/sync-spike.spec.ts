/**
 * Sync spike, phase 0: two real Electron instances under xvfb, each with its own
 * vault copy and userData, editing one page live over a local relay.
 *
 * The relay is the spike's Node one (random port). This spec proves the wiring:
 * Yjs + y-prosemirror in the real editor, AES-256-GCM frames, and both .md files
 * identical after concurrent edits. Signed off in report/sync-spike.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { startRelay, type Relay } from '../../../apps/web/test/support/sync-relay';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');

test.skip(
  process.platform === 'linux' && (process.env.GUMPLY_DESKTOP_HEADLESS !== '1' || !process.env.GUMPLY_TEST_DBUS),
  'Run via `npm run desktop:test -- sync-spike` (virtual display + private D-Bus).',
);

const PAGE = [
  '# Sync page',
  '',
  'Base paragraph one.',
  '',
  'Base paragraph two.',
].join('\n');

let scratch: string;
let relay: Relay;
let keyB64: string;
const launched: ElectronApplication[] = [];

function isolatedEnv(userData: string): Record<string, string> {
  const base: Record<string, string> = {};
  const drop = new Set([
    'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'DESKTOP_SESSION',
    'KDE_FULL_SESSION', 'KDE_SESSION_VERSION', 'GNOME_DESKTOP_SESSION_ID',
    'GDK_BACKEND', 'QT_QPA_PLATFORM', 'SESSION_MANAGER',
  ]);
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('XDG_') && !drop.has(key)) base[key] = value;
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
  if (process.env.GUMPLY_TEST_DBUS) base.DBUS_SESSION_BUS_ADDRESS = process.env.GUMPLY_TEST_DBUS;
  return { ...base, ...dirs, GUMPLY_DESKTOP_USER_DATA: userData };
}

async function launch(name: string, vault: string): Promise<{ app: ElectronApplication; page: Page; userData: string }> {
  const userData = join(scratch, name, 'user-data');
  mkdirSync(userData, { recursive: true });
  const app = await electron.launch({
    args: ['--ozone-platform=x11', appDir],
    env: {
      ...isolatedEnv(userData),
      GUMPLY_DESKTOP_VAULT: vault,
      GUMPLY_DESKTOP_PORT: '0',
      GUMPLY_SPELLCHECK_DICTIONARY_URL: 'http://127.0.0.1:9/',
      GUMPLY_SYNC_SPIKE: '1',
    },
  });
  launched.push(app);
  const page = await app.firstWindow({ timeout: 60_000 });
  return { app, page, userData };
}

function configParam(role: 'A' | 'B', resume?: string, relayUrl = `ws://127.0.0.1:${relay.port}`): string {
  return Buffer.from(
    JSON.stringify({ relay: relayUrl, key: keyB64, epoch: 1, vaultId: 'spike', fileId: 'Page', role, resume }),
  ).toString('base64');
}

async function openPage(
  page: Page,
  role: 'A' | 'B',
  resume?: string,
  options: { relayUrl?: string; waitConnected?: boolean } = {},
): Promise<void> {
  const origin = new URL(page.url()).origin;
  await page.goto(`${origin}/?syncSpike=${encodeURIComponent(configParam(role, resume, options.relayUrl))}#/Page`);
  await expect(page.getByTestId('editor-content')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('editor-content')).toContainText('Base paragraph one.');
  if (options.waitConnected === false) return;
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __syncSpike?: { connected(): boolean } }).__syncSpike?.connected() ?? false), {
      timeout: 20_000,
    })
    .toBe(true);
}

/** Persist the renderer's Yjs state into `<userData>/sync/<vault>/live/Page.ydoc`. */
function persistState(page: Page, userData: string): { stop: () => void; file: string } {
  const dir = join(userData, 'sync', 'spike', 'live');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'Page.ydoc');
  const timer = setInterval(() => {
    void page
      .evaluate(() => (window as unknown as { __syncSpike?: { stateBase64(): string } }).__syncSpike?.stateBase64() ?? '')
      .then((b64) => {
        if (b64) writeFileSync(file, Buffer.from(b64, 'base64'));
      })
      .catch(() => undefined);
  }, 100);
  return { stop: () => clearInterval(timer), file };
}

async function saved(page: Page): Promise<void> {
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 20_000 });
}

function hasText(bytes: Uint8Array, text: string): boolean {
  const needle = Buffer.from(text);
  const hay = Buffer.from(bytes);
  return hay.includes(needle);
}

test.beforeEach(async () => {
  const root = process.env.SWARM_DATA ?? join(homedir(), '.swarm', 'swarm-data');
  scratch = mkdtempSync(join(root, 'sync-spike-desktop-'));
  mkdirSync(scratch, { recursive: true });
  relay = await startRelay();
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  keyB64 = Buffer.from(await crypto.subtle.exportKey('raw', key)).toString('base64');
});

test.afterEach(async () => {
  for (const app of launched.splice(0)) await app.close().catch(() => undefined);
  await relay?.close();
  rmSync(scratch, { recursive: true, force: true });
});

test('two Electron instances edit one page live and their .md files end identical', async () => {
  test.setTimeout(180_000);
  const vaultA = join(scratch, 'vault-a');
  const vaultB = join(scratch, 'vault-b');
  for (const vault of [vaultA, vaultB]) {
    mkdirSync(vault, { recursive: true });
    writeFileSync(join(vault, 'Page.md'), `${PAGE}\n`);
  }

  const a = await launch('a', vaultA);
  await openPage(a.page, 'A');
  const b = await launch('b', vaultB);
  await openPage(b.page, 'B');

  // The second device receives the session seed.
  await expect(b.page.getByTestId('editor-content')).toContainText('Base paragraph two.');

  // A edits, B sees it live.
  await a.page.getByTestId('editor-content').getByText('Base paragraph two.', { exact: true }).click();
  await a.page.keyboard.press('End');
  await a.page.keyboard.type(' A-edit');
  await expect(a.page.getByTestId('editor-content')).toContainText('A-edit', { timeout: 10_000 });
  await expect(b.page.getByTestId('editor-content')).toContainText('A-edit', { timeout: 20_000 });

  // B edits, A sees it live.
  await b.page.getByTestId('editor-content').getByText('Base paragraph one.', { exact: true }).click();
  await b.page.keyboard.press('End');
  await b.page.keyboard.type(' B-edit');
  await expect(a.page.getByTestId('editor-content')).toContainText('B-edit', { timeout: 20_000 });

  await saved(a.page);
  await saved(b.page);

  const fileA = readFileSync(join(vaultA, 'Page.md'), 'utf8');
  const fileB = readFileSync(join(vaultB, 'Page.md'), 'utf8');
  await expect.poll(() => readFileSync(join(vaultA, 'Page.md'), 'utf8')).toBe(fileB);
  expect(fileA).toContain('A-edit');
  expect(fileA).toContain('B-edit');
  expect(fileA).toContain('Base paragraph one.');
  expect(fileA).toContain('Base paragraph two.');

  // The relay only saw ciphertext.
  const captured = relay.captured.flatMap((frame) => Array.from(frame));
  const bytes = Uint8Array.from(captured);
  expect(relay.captured.length).toBeGreaterThan(0);
  for (const secret of ['A-edit', 'B-edit', 'Base paragraph']) expect(hasText(bytes, secret)).toBe(false);
});

test('crash resume: kill one instance by PID, restart it, and no text is lost', async () => {
  test.setTimeout(240_000);
  const vaultA = join(scratch, 'vault-a');
  const vaultB = join(scratch, 'vault-b');
  for (const vault of [vaultA, vaultB]) {
    mkdirSync(vault, { recursive: true });
    writeFileSync(join(vault, 'Page.md'), `${PAGE}\n`);
  }

  const a = await launch('a', vaultA);
  await openPage(a.page, 'A');
  const b = await launch('b', vaultB);
  await openPage(b.page, 'B');
  await expect(b.page.getByTestId('editor-content')).toContainText('Base paragraph two.');

  await a.page.getByTestId('editor-content').getByText('Base paragraph two.', { exact: true }).click();
  await a.page.keyboard.press('End');
  await a.page.keyboard.type(' A-edit');
  await expect(a.page.getByTestId('editor-content')).toContainText('A-edit', { timeout: 10_000 });
  await expect(b.page.getByTestId('editor-content')).toContainText('A-edit', { timeout: 20_000 });

  await b.page.getByTestId('editor-content').getByText('Base paragraph one.', { exact: true }).click();
  await b.page.keyboard.press('End');
  await b.page.keyboard.type(' B-edit');
  await expect(a.page.getByTestId('editor-content')).toContainText('B-edit', { timeout: 20_000 });
  await saved(b.page);

  // Should A: a B-only edit that autosave has NOT written to Page.md before the kill.
  const persist = persistState(b.page, b.userData);
  await b.page.keyboard.type(' B-unsaved');
  expect(await b.page.getByTestId('save-status').getAttribute('data-state')).not.toBe('saved');
  await new Promise((resolve) => setTimeout(resolve, 350));
  persist.stop();
  const resume = readFileSync(persist.file).toString('base64');
  expect(readFileSync(join(vaultB, 'Page.md'), 'utf8')).not.toContain('B-unsaved');
  // The crashed device's own disk state carries the unsaved edit.
  expect(hasText(readFileSync(persist.file), 'B-unsaved')).toBe(true);

  // Kill B hard (no quit flush), then restart it with the persisted state.
  b.app.process().kill('SIGKILL');
  await b.app.waitForEvent('close', { timeout: 20_000 }).catch(() => undefined);
  launched.splice(launched.indexOf(b.app), 1);

  // No peer, no relay: the resumed state alone must show the unsaved text.
  const offline = await launch('b-offline', vaultB);
  await openPage(offline.page, 'B', resume, { relayUrl: 'ws://127.0.0.1:9', waitConnected: false });
  await expect(offline.page.getByTestId('editor-content')).toContainText('B-unsaved', { timeout: 20_000 });
  await expect(offline.page.getByTestId('editor-content')).toContainText('B-edit', { timeout: 20_000 });
  await offline.app.close().catch(() => undefined);
  launched.splice(launched.indexOf(offline.app), 1);

  // Should B: A edits while B is dead; the rejoin handshake must deliver it.
  await a.page.getByTestId('editor-content').locator('p', { hasText: 'Base paragraph two.' }).first().click();
  await a.page.keyboard.press('End');
  await a.page.keyboard.type(' A-while-dead');
  await expect(a.page.getByTestId('editor-content')).toContainText('A-while-dead', { timeout: 10_000 });

  const b2 = await launch('b', vaultB);
  await openPage(b2.page, 'B', resume);
  await expect(b2.page.getByTestId('editor-content')).toContainText('A-edit', { timeout: 20_000 });
  await expect(b2.page.getByTestId('editor-content')).toContainText('B-edit', { timeout: 20_000 });
  await expect(b2.page.getByTestId('editor-content')).toContainText('B-unsaved', { timeout: 20_000 });
  await expect(b2.page.getByTestId('editor-content')).toContainText('A-while-dead', { timeout: 20_000 });

  await b2.page.getByTestId('editor-content').locator('p', { hasText: 'Base paragraph one.' }).first().click();
  await b2.page.keyboard.press('End');
  await b2.page.keyboard.type(' B-back');
  await expect(a.page.getByTestId('editor-content')).toContainText('B-back', { timeout: 20_000 });
  await saved(b2.page);

  await expect.poll(() => readFileSync(join(vaultA, 'Page.md'), 'utf8')).toBe(readFileSync(join(vaultB, 'Page.md'), 'utf8'));
  expect(readFileSync(join(vaultB, 'Page.md'), 'utf8')).toContain('A-edit');
  expect(readFileSync(join(vaultB, 'Page.md'), 'utf8')).toContain('B-back');
  expect(readFileSync(join(vaultB, 'Page.md'), 'utf8')).toContain('B-unsaved');
  expect(readFileSync(join(vaultB, 'Page.md'), 'utf8')).toContain('A-while-dead');
});
