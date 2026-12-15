import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import { removeScratch, stopProcess } from './support/teardown';
import { scratchRoot } from '../../../test-support/scratch-dir';

/** #5iyfksze: the desktop vault rail switches vaults by click and from the palette, and removes one. */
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

let scratch: string | null = null;
// After the test, so a failed run keeps its tree with KEEP_USERDATA_ON_FAILURE.
test.afterEach(({}, testInfo) => {
  if (scratch) removeScratch(scratch, testInfo);
  scratch = null;
});

test('switches vaults by rail click and the command palette, and removes one without deleting it', async () => {
  test.setTimeout(180_000);
  scratch = mkdtempSync(join(scratchRoot, 'gumply-vault-rail-'));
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
    // A page marker would be lost on a reload, so it also proves the chord didn't switch.
    await window.evaluate(() => ((window as unknown as { __railMarker?: string }).__railMarker = 'kept'));
    await window.keyboard.press('Control+Alt+2');
    await expect(editor.locator('h2')).toContainText('Heading test');
    await expect.poll(() => window.title()).toContain('vault-a');
    expect(await window.evaluate(() => (window as unknown as { __railMarker?: string }).__railMarker)).toBe('kept');

    // Switching to the current vault is a no-op: the page marker survives the command.
    const command = (name: string, args: unknown) =>
      window.evaluate(
        async ([commandName, commandArgs]) =>
          JSON.stringify(
            await (window as unknown as { gumplyVaults: { command(n: string, a?: unknown): Promise<unknown> } }).gumplyVaults.command(
              commandName as string,
              commandArgs,
            ),
          ),
        [name, args] as const,
      );
    expect(await command('vault.switch', { path: vaultA })).toContain('"ok":true');
    expect(await window.evaluate(() => (window as unknown as { __railMarker?: string }).__railMarker)).toBe('kept');

    // The command palette lists one "Switch to vault: <name>" per known vault.
    await window.getByTestId('page-item-A').click();
    await window.keyboard.press('Control+k');
    await window.keyboard.type('switch to vault');
    await window.getByTestId('command-vault-switch-0').waitFor();
    await expect(window.getByTestId('command-vault-switch-1')).toBeVisible();
    await window.getByTestId('command-vault-switch-1').click();
    await expect.poll(() => window.title()).toContain('vault-b');
    await expect(itemFor(vaultB)).toHaveAttribute('aria-selected', 'true');

    // A rail click switches back in the same window.
    await itemFor(vaultA).click();
    await expect.poll(() => window.title()).toContain('vault-a');

    // The first drag pins the order: opening a vault no longer reorders the list.
    expect(await command('vault.reorder', { paths: [vaultB, vaultA] })).toContain('"ok":true');
    await expect(items.nth(0)).toHaveAttribute('data-vault-path', vaultB);
    await itemFor(vaultA).click();
    await expect.poll(() => window.title()).toContain('vault-a');
    await expect(items.nth(0)).toHaveAttribute('data-vault-path', vaultB);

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
  }
});
