import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { removeScratch, stopProcess } from './support/teardown';

/** #5iyfksze: the desktop vault rail switches vaults, by click and by Ctrl/Cmd+Alt+N, and removes one. */
const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');

test.skip(
  process.platform === 'linux' && (process.env.GUMPLY_DESKTOP_HEADLESS !== '1' || !process.env.GUMPLY_TEST_DBUS),
  'Run via `npm run desktop:test` (virtual display + private D-Bus).',
);

const SESSION_VARS = new Set([
  'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'DESKTOP_SESSION', 'GDK_BACKEND', 'QT_QPA_PLATFORM',
  'GNOME_KEYRING_CONTROL', 'SSH_AUTH_SOCK', 'SESSION_MANAGER',
]);

function isolatedEnv(scratch: string): Record<string, string> {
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
  if (process.env.GUMPLY_TEST_DBUS) base.DBUS_SESSION_BUS_ADDRESS = process.env.GUMPLY_TEST_DBUS;
  return { ...base, ...dirs };
}

test('switches vaults by click and shortcut, and removes one from the list without deleting it', async () => {
  test.setTimeout(180_000);
  const scratch = mkdtempSync(join(tmpdir(), 'gumply-vault-rail-'));
  const vaultA = join(scratch, 'vault-a');
  const vaultB = join(scratch, 'vault-b');
  const userData = join(scratch, 'user-data');
  mkdirSync(vaultA, { recursive: true });
  mkdirSync(vaultB, { recursive: true });
  mkdirSync(userData, { recursive: true });
  writeFileSync(join(vaultA, 'A.md'), 'Vault A\n');
  writeFileSync(join(vaultB, 'B.md'), 'Vault B\n');
  writeFileSync(
    join(userData, 'gumply-desktop.json'),
    JSON.stringify({ lastVault: vaultA, recentVaults: [vaultA, vaultB], window: null, uiState: {} }),
  );

  const app: ElectronApplication = await electron.launch({
    args: ['--ozone-platform=x11', appDir],
    env: {
      ...isolatedEnv(scratch),
      GUMPLY_DESKTOP_USER_DATA: userData,
      GUMPLY_DESKTOP_VAULT: vaultA,
      GUMPLY_SPELLCHECK_DICTIONARY_URL: 'http://127.0.0.1:9/',
    },
  });
  try {
    const window = await app.firstWindow({ timeout: 60_000 });
    await expect(window.getByTestId('vault-rail')).toBeVisible({ timeout: 60_000 });
    const items = window.getByTestId('vault-rail-item');
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toHaveAttribute('aria-selected', 'true');
    const itemFor = (path: string) => window.locator(`[data-testid="vault-rail-item"][data-vault-path="${path}"]`);
    await expect(itemFor(vaultA)).toHaveAttribute('aria-selected', 'true');

    // Arrow keys move inside the rail's listbox.
    await itemFor(vaultA).focus();
    await window.keyboard.press('ArrowDown');
    await expect(itemFor(vaultB)).toBeFocused();

    // In the editor Ctrl+Alt+2 is a heading shortcut: it must not also switch vaults.
    await window.getByTestId('page-item-A').click();
    const editor = window.getByTestId('editor-content');
    await editor.waitFor();
    await editor.click();
    await window.keyboard.type('Heading test');
    await window.keyboard.press('Control+Alt+2');
    await expect.poll(() => window.title()).toContain('vault-a');

    // Click the other vault: same window, new server.
    await itemFor(vaultB).click();
    await expect.poll(() => window.title()).toContain('vault-b');
    await expect(itemFor(vaultB)).toHaveAttribute('aria-selected', 'true');
    await expect(window.getByTestId('page-item-B')).toBeVisible();

    // Opening B moved it to the front: Ctrl+Alt+2 goes back to A.
    await window.keyboard.press('Control+Alt+2');
    await expect.poll(() => window.title()).toContain('vault-a');

    // Remove B from the list: the folder is untouched.
    await itemFor(vaultB).click({ button: 'right' });
    await window.getByTestId('vault-rail-remove').click();
    await expect(items).toHaveCount(1);
    await expect
      .poll(() => (JSON.parse(readFileSync(join(userData, 'gumply-desktop.json'), 'utf8')) as { recentVaults: string[] }).recentVaults.some((path) => path.includes('vault-b')))
      .toBe(false);
    expect(existsSync(vaultB)).toBe(true);
    expect(existsSync(join(vaultB, 'B.md'))).toBe(true);

    // View → Vault Rail toggles it (and the web remembers the choice).
    const toggle = () => app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('vault-rail')!.click());
    await toggle();
    await expect(window.getByTestId('vault-rail')).toHaveCount(0);
    await toggle();
    await expect(window.getByTestId('vault-rail')).toBeVisible();
  } finally {
    await stopProcess(app.process());
    removeScratch(scratch);
  }
});
