import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { removeScratch, stopProcess } from './support/teardown';
import { expectPageTitle } from '../../../e2e/support/ui';
import { scratchRoot } from '../../../test-support/scratch-dir';

/**
 * D26 smoke: the packaged-style app (dist/main.mjs + dist/web) with a temp
 * vault and a temp settings dir. Build first: `npm run build -w @gumply/desktop`.
 */
const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const electronPath = createRequire(import.meta.url)('electron') as unknown as string;
const port = Number(process.env.GUMPLY_DESKTOP_PORT ?? 11010);
const shots = process.env.GUMPLY_DESKTOP_SHOTS;

// Linux: only on the virtual display set up by `npm run desktop:test`
// (xvfb-run). Run directly, X11 would draw on the user's real desktop.
test.skip(
  process.platform === 'linux' && (process.env.GUMPLY_DESKTOP_HEADLESS !== '1' || !process.env.GUMPLY_TEST_DBUS),
  'Run via `npm run desktop:test` (virtual display + private D-Bus); refusing to touch the real desktop session.',
);

let scratch: string;
let vault: string;
let userData: string;

test.beforeEach(() => {
  // #vv29m9eh: on tmpfs when the machine has it (`scratchRoot`, as #v8vg5fbc does for unit tests).
  // A new vault's first page list waits for the demo seed's fsyncs; on the shared disk they queued
  // behind other processes' writes and the list took 5-15 s. The app and its fsyncs run unchanged.
  scratch = mkdtempSync(join(scratchRoot, 'gumply-desktop-'));
  vault = join(scratch, 'vault');
  userData = join(scratch, 'user-data');
});
test.afterEach(async ({}, testInfo) => {
  // A test that failed or timed out never leaves its app running (#qq2snvfh):
  // stop exactly the Electron processes this file started, wait for exit, then
  // remove the scratch tree (retries cover a slow shutdown under load).
  // #dnxgv4cb: the tree goes even when a stop throws.
  try {
    for (const child of launched.values()) await stopProcess(child);
  } finally {
    launched.clear();
    // #vv29m9eh: with KEEP_USERDATA_ON_FAILURE=1 a failed test keeps its tree (the app's log in user-data/logs).
    removeScratch(scratch, testInfo);
  }
});

/** Every app `launch` started, with its own child process (taken while it runs). */
const launched = new Map<ElectronApplication, ChildProcess>();

/**
 * Quit the app (or close its window) and wait for it to exit (#qq2snvfh).
 * A loaded machine gets a full minute; if it still doesn't exit, it is
 * stopped before the error is reported.
 */
async function quitAndWait(app: ElectronApplication, how: 'quit' | 'close-window'): Promise<void> {
  const closed = app.waitForEvent('close', { timeout: 60_000 });
  if (how === 'quit') await app.evaluate(({ app: electronApp }) => electronApp.quit());
  else await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
  try {
    await closed;
  } catch (error) {
    // Say why it didn't quit (#8zc7xkgq): the save flush didn't finish and
    // the "couldn't be saved" dialog is waiting (invisible under xvfb).
    const dialog = await app
      .evaluate(() => (globalThis as { __gumplyUnsavedDialog?: { open: boolean; reason: string | null } }).__gumplyUnsavedDialog ?? null)
      .catch(() => null);
    const child = launched.get(app);
    if (child) await stopProcess(child);
    const verb = how === 'quit' ? 'quit' : 'close';
    if (dialog?.open) {
      throw new Error(
        `The app didn't ${verb}: the save flush didn't finish, and the "couldn't be saved" dialog is shown. ` +
          `Why (#ms44vnit): ${dialog.reason ?? 'unknown'}.`,
      );
    }
    // The dialog came and was answered "Cancel": still say why it came.
    if (dialog?.reason) throw new Error(`The app didn't ${verb}: the save flush wasn't complete (${dialog.reason}), so it asked first.`);
    throw error;
  } finally {
    launched.delete(app);
  }
}

/** Variables that would let the app reach the user's real session or files. */
// Every XDG_* variable is dropped (and the dirs replaced below), plus these.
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

/**
 * Team rule (platform-issues P11): X11 on the virtual display only, a private
 * D-Bus that can't start any service, and a scratch HOME/XDG_* per launch, so
 * nothing (a file manager, a portal, a keyring) can touch the user's session.
 */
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
  if (process.env.GUMPLY_TEST_DBUS) base.DBUS_SESSION_BUS_ADDRESS = process.env.GUMPLY_TEST_DBUS;
  return { ...base, ...dirs };
}

/** What the app does after each launch phase (#tcw8r7vc): names the slow step when the window is late. */
const NEXT_STEP: Record<string, string> = {
  start: 'Electron starting and loading the app bundle (dist/main.mjs, with the server)',
  'main-loaded': "Electron's app ready",
  'app-ready': 'opening the vault',
  'server-starting': 'the in-process server starting (vault index, demo seed)',
  'server-started': 'creating the window',
  'window-created': 'Playwright seeing the window',
};

/** How long the first window may take; a cold first launch on a loaded machine is the slow one. */
const FIRST_WINDOW_MS = Number(process.env.GUMPLY_DESKTOP_FIRST_WINDOW_MS ?? 45_000);

/** The app's launch phases (ms since its process started), or [] if it doesn't answer. */
async function launchPhases(app: ElectronApplication): Promise<Array<[string, number]>> {
  const phases = app
    .evaluate(() => (globalThis as { __gumplyLaunchPhases?: Array<[string, number]> }).__gumplyLaunchPhases ?? [])
    .catch(() => []);
  return Promise.race([phases, new Promise<Array<[string, number]>>((resolve) => setTimeout(() => resolve([]), 5_000))]);
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

async function launch(env: Record<string, string> = {}): Promise<{ app: ElectronApplication; window: Page }> {
  const base = isolatedEnv();
  const started = Date.now();
  const app = await electron.launch({
    args: ['--ozone-platform=x11', appDir],
    env: {
      ...base,
      GUMPLY_DESKTOP_USER_DATA: userData,
      GUMPLY_DESKTOP_PORT: String(port),
      // N3: never fetch a real spellcheck dictionary in tests.
      GUMPLY_SPELLCHECK_DICTIONARY_URL: 'http://127.0.0.1:9/',
      ...env,
    },
  });
  launched.set(app, app.process());
  const connected = Date.now() - started;
  try {
    const window = await app.firstWindow({ timeout: Math.max(1, FIRST_WINDOW_MS - connected) });
    const phases = await launchPhases(app);
    console.log(
      `[desktop launch] Playwright connected ${seconds(connected)}; app: ${phases.map(([phase, ms]) => `${phase} ${seconds(ms)}`).join(', ')}; window seen ${seconds(Date.now() - started)}`,
    );
    return { app, window };
  } catch (error) {
    const phases: Array<[string, number]> = [['start', 0], ...(await launchPhases(app))];
    const [last, lastAt] = phases[phases.length - 1]!;
    const steps = phases.slice(1).map(([phase, ms], index) => [phase, ms - phases[index]![1]] as const);
    const slowest = steps.reduce<readonly [string, number]>((worst, step) => (step[1] > worst[1] ? step : worst), ['', -1]);
    const elapsed = Date.now() - started;
    throw new Error(
      `The app's first window didn't open within ${seconds(FIRST_WINDOW_MS)}: stuck after "${last}" (at ${seconds(lastAt)}), ` +
        `waiting on ${NEXT_STEP[last] ?? 'the next step'} for ${seconds(Math.max(0, elapsed - lastAt))}. ` +
        `Playwright connected after ${seconds(connected)}. App phases (since its process started): ${phases.slice(1).map(([phase, ms]) => `${phase} ${seconds(ms)}`).join(', ') || 'none (the app never answered)'}` +
        (slowest[1] >= 0 ? `; slowest finished step: up to ${slowest[0]}, ${seconds(slowest[1])}.` : '.'),
      { cause: error },
    );
  }
}

/**
 * Start a second copy against the running app (same `userData`, so the
 * single-instance lock hands it to the first), and wait for it to exit.
 */
function launchSecond(): Promise<number | null> {
  const child = spawn(electronPath, ['--no-sandbox', '--ozone-platform=x11', appDir], {
    env: {
      ...isolatedEnv(),
      GUMPLY_DESKTOP_USER_DATA: userData,
      GUMPLY_DESKTOP_PORT: String(port),
      GUMPLY_SPELLCHECK_DICTIONARY_URL: 'http://127.0.0.1:9/',
    },
    stdio: 'ignore',
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('the second launch did not exit within 20 s'));
    }, 20_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test('spellcheck follows the app\'s language (1.0 N3)', async () => {
  test.skip(process.platform === 'darwin', 'macOS uses the system spellchecker, which picks languages itself');
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' });
  const languages = () => app.evaluate(({ session }) => session.defaultSession.getSpellCheckerLanguages());
  // What the main process saw, for the failure message (the 92b6ff6 trial got ["en"]).
  const seen = () =>
    app
      .evaluate(({ app: electronApp, session }) => ({
        locale: electronApp.getLocale(),
        available: session.defaultSession.availableSpellCheckerLanguages,
        now: session.defaultSession.getSpellCheckerLanguages(),
      }))
      .then((value) => JSON.stringify(value));
  const choose = async (language: string) => {
    await window.getByTestId('settings-button').click();
    await window.getByTestId('settings-language').selectOption(language);
    await window.keyboard.press('Escape');
  };
  try {
    await expectPageTitle(window, 'Welcome');
    await expect.poll(languages, { message: `spellcheck languages, English app on en_US: ${await seen()}` }).toEqual(['en-US']);
    // Russian in the app: Russian first, the system's English after it.
    await choose('ru');
    await expect.poll(languages, { message: `spellcheck languages, Russian app on en_US: ${await seen()}` }).toEqual(['ru', 'en-US']);
  } finally {
    // The settings are shared by the tests in this file: back to the default (the system's language).
    await choose('system').catch(() => undefined);
    await expect.poll(languages).toEqual(['en-US']).catch(() => undefined);
    await app.close();
  }
});

test('opens a new vault with the demo, saves typing to disk, opens a board', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    // The window shows the app from its own in-process server.
    await expect(window).toHaveURL(new RegExp(`^http://127\\.0\\.0\\.1:${port}/`));
    await expectPageTitle(window, 'Welcome');
    expect(await window.title()).toContain('Gumply');
    // Settings live in ~/.config/Gumply in dev and packaged builds alike.
    expect(await app.evaluate(({ app: electronApp }) => electronApp.getName())).toBe('Gumply');
    // The window shows the web app's own title (#ux5cukze sets page and vault).
    const title = await window.title();
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getTitle()))
      .toBe(title);

    // Type in a page: the Markdown file on disk changes.
    const editor = window.getByTestId('editor-content');
    await editor.getByText('Gumply is a quiet place for notes', { exact: false }).click();
    await window.keyboard.press('End');
    await window.keyboard.type(' Typed in the desktop app.');
    await expect(window.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
    expect(readFileSync(join(vault, 'Welcome.md'), 'utf8')).toContain('Typed in the desktop app.');

    // A whiteboard opens (the demo "Project map").
    await window.getByTestId('page-item-Gumply demo/Project map.canvas').click();
    await expect(window.getByTestId('board-page')).toBeVisible();
    await expect(window.locator('.react-flow__node').first()).toBeVisible({ timeout: 15_000 });

    if (shots) {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1280, 800));
      await window.waitForTimeout(500);
      await window.screenshot({ path: join(shots, 'desktop-board-light.png') });
      for (const theme of ['dark', 'light'] as const) {
        // The in-app theme setting (xvfb has no system theme to follow).
        await window.evaluate((value) => localStorage.setItem('gumply:theme', value), theme);
        await window.getByTestId('page-item-Welcome').click();
        await expectPageTitle(window, 'Welcome');
        await window.reload();
        await expectPageTitle(window, 'Welcome');
        await expect(window.locator('html')).toHaveAttribute('data-theme', theme);
        await window.waitForTimeout(300);
        await window.screenshot({ path: join(shots, `desktop-page-${theme}.png`) });
        await window.getByTestId('page-item-Gumply demo/Project map.canvas').click();
        await expect(window.locator('.react-flow__node').first()).toBeVisible({ timeout: 15_000 });
        await window.waitForTimeout(500);
        await window.screenshot({ path: join(shots, `desktop-board-${theme}.png`) });
      }
    }
  } finally {
    await app.close();
  }
});

test('a new vault gets the demo in the saved interface language (#93yv3ban)', async () => {
  mkdirSync(userData, { recursive: true });
  writeFileSync(
    join(userData, 'gumply-desktop.json'),
    JSON.stringify({ lastVault: null, recentVaults: [], window: null, uiState: { 'gumply:language': 'ru' } }),
  );
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    // #n5hgmq3v: the first page list waits for the demo to be written, which under a loaded full
    // run took longer than an assertion's 5 s (the list still read "Loading pages…"). Wait for
    // each state in turn: the demo written (its marker comes last), the list showing it, then the
    // Welcome page open. The timeouts are only upper bounds.
    await expect
      .poll(() => existsSync(join(vault, '.gumply', 'demo-seeded.json')), { message: 'the demo written', timeout: 60_000 })
      .toBe(true);
    await expect(window.getByTestId('page-item-Добро пожаловать')).toBeVisible({ timeout: 30_000 });
    await expectPageTitle(window, 'Добро пожаловать', { timeout: 30_000 });
    expect(existsSync(join(vault, 'Демо Gumply', 'Карта проекта.canvas'))).toBe(true);
  } finally {
    await app.close();
  }
});

test('external links never navigate the window; they go to the system browser', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    // Record shell.openExternal instead of opening a real browser.
    await app.evaluate(({ shell }) => {
      const opened: string[] = [];
      (globalThis as { __opened?: string[] }).__opened = opened;
      shell.openExternal = async (url: string) => {
        opened.push(url);
      };
    });
    const appUrl = window.url();

    // A plain link click, a target=_blank link, window.open and a scripted
    // navigation: none of them leaves the app.
    await window.evaluate(() => {
      const link = document.createElement('a');
      link.href = 'https://example.com/plain';
      link.textContent = 'plain';
      link.id = 'test-plain';
      const blank = document.createElement('a');
      blank.href = 'https://example.com/blank';
      blank.target = '_blank';
      blank.id = 'test-blank';
      blank.textContent = 'blank';
      document.body.append(link, blank);
    });
    // (Clicked from script: the app's full-screen layout covers the body.)
    await window.evaluate(() => (document.getElementById('test-plain') as HTMLAnchorElement).click());
    await window.evaluate(() => (document.getElementById('test-blank') as HTMLAnchorElement).click());
    await window.evaluate(() => window.open('mailto:hello@example.com'));
    await window.evaluate(() => {
      window.location.href = 'https://example.com/scripted';
    });
    await window.evaluate(() => window.open('javascript:alert(1)'));
    await window.waitForTimeout(500);

    expect(window.url()).toBe(appUrl);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    const opened = await app.evaluate(() => (globalThis as { __opened?: string[] }).__opened ?? []);
    expect(opened).toEqual([
      'https://example.com/plain',
      'https://example.com/blank',
      'mailto:hello@example.com',
      'https://example.com/scripted',
    ]);
  } finally {
    await app.close();
  }
});

test('remembers the vault and the window size for the next start', async () => {
  const first = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  await expectPageTitle(first.window, 'Welcome');
  await first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setBounds({ width: 1000, height: 700 }));
  await first.app.close();

  const settings = JSON.parse(readFileSync(join(userData, 'gumply-desktop.json'), 'utf8'));
  expect(settings).toMatchObject({ lastVault: vault, recentVaults: [vault], window: { width: 1000, height: 700 } });

  // No GUMPLY_DESKTOP_VAULT: the last vault opens straight away, no picker.
  const second = await launch();
  try {
    await expectPageTitle(second.window, 'Welcome');
    const bounds = await second.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getBounds());
    expect(bounds).toMatchObject({ width: 1000, height: 700 });
  } finally {
    await second.app.close();
  }
});

test('the native menu runs the in-app commands (New Page, New Whiteboard, Search, Import from Notion)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    const click = (id: string) =>
      app.evaluate(({ Menu }, itemId) => Menu.getApplicationMenu()!.getMenuItemById(itemId)!.click(), id);

    await click('new-page');
    await expect(window.getByTestId('page-title-input')).toHaveValue('Untitled');
    await expect.poll(() => readdirSafe(vault)).toContain('Untitled.md');

    await click('new-whiteboard');
    await window.getByTestId('template-blank').click();
    await expect(window.getByTestId('board-page')).toBeVisible();
    await expect.poll(() => readdirSafe(vault).some((name) => name.endsWith('.canvas'))).toBe(true);

    await click('search');
    await expect(window.getByRole('dialog')).toBeVisible();
    await window.keyboard.press('Escape');

    // B4: File → Import from Notion… opens the import dialog.
    await click('import-notion');
    await expect(window.getByTestId('notion-import')).toBeVisible();
  } finally {
    await app.close();
  }
});

test('Help → User Guide opens the guide on GitHub in the app\'s language (#6ka8s7mf)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    const item = await app.evaluate(({ Menu }) => {
      const help = Menu.getApplicationMenu()!.items.find((entry) => entry.role === 'help');
      return { first: help?.submenu?.items[0]?.id ?? null, label: Menu.getApplicationMenu()!.getMenuItemById('user-guide')?.label ?? null };
    });
    expect(item).toEqual({ first: 'user-guide', label: 'User Guide' });
    // Record the URL instead of opening a browser on the test machine.
    await app.evaluate(({ shell }) => {
      (globalThis as { openedUrl?: string }).openedUrl = '';
      shell.openExternal = async (url: string) => {
        (globalThis as { openedUrl?: string }).openedUrl = url;
      };
    });
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('user-guide')!.click());
    const opened = await app.evaluate(() => (globalThis as { openedUrl?: string }).openedUrl ?? '');
    expect(opened).toBe('https://github.com/arslanarm/gumply/blob/main/docs/guide/en/README.md');
  } finally {
    await app.close();
  }
});

test('Help → Open-Source Licences opens THIRD_PARTY_NOTICES (#mbim529b)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    const item = await app.evaluate(({ Menu }) => {
      const help = Menu.getApplicationMenu()!.items.find((entry) => entry.role === 'help');
      const licences = Menu.getApplicationMenu()!.getMenuItemById('licences');
      return { inHelp: Boolean(help?.submenu?.items.some((entry) => entry.id === 'licences')), label: licences?.label ?? null };
    });
    expect(item).toEqual({ inHelp: true, label: 'Open-Source Licences' });
    // Record what it opens instead of launching a viewer on the test machine.
    await app.evaluate(({ shell }) => {
      (globalThis as { openedPath?: string }).openedPath = '';
      shell.openPath = async (path: string) => {
        (globalThis as { openedPath?: string }).openedPath = path;
        return '';
      };
    });
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('licences')!.click());
    const opened = await app.evaluate(() => (globalThis as { openedPath?: string }).openedPath ?? '');
    // In dev the repo's notices; packaged, resources/THIRD_PARTY_NOTICES.txt.
    expect(opened).toMatch(/THIRD_PARTY_NOTICES\.(md|txt)$/);
    expect(existsSync(opened)).toBe(true);
    expect(readFileSync(opened, 'utf8')).toContain('# Third-party notices');
  } finally {
    await app.close();
  }
});

test('board export saves through the download handler; other downloads are refused (#yewapn9k)', async () => {
  const downloads = join(scratch, 'downloads');
  mkdirSync(downloads, { recursive: true });
  // The test path skips the native Save dialog (it would wait for a click).
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault, GUMPLY_DESKTOP_DOWNLOAD_DIR: downloads });
  try {
    await expectPageTitle(window, 'Welcome');
    await window.getByTestId('new-board-button').click();
    await window.getByTestId('template-kanban').click();
    await expect(window.getByTestId('board-frame')).toHaveCount(3);
    await window.keyboard.press('Escape');
    // #pypzxe6i: the canvas's export button opens the export dialog (PNG is the default format).
    await window.getByTestId('board-export-button').click();
    await window.getByTestId('board-export-format-png').check();
    await window.getByTestId('board-export-confirm').click();
    await expect.poll(() => readdirSafe(downloads)).toContain('Kanban.png');
    await expect.poll(() => readFileSync(join(downloads, 'Kanban.png')).length).toBeGreaterThan(1000);
    expect(readFileSync(join(downloads, 'Kanban.png')).subarray(1, 4).toString()).toBe('PNG');

    // A download the app didn't make itself (here a data: URL) is refused.
    await window.evaluate(() => {
      const link = document.createElement('a');
      link.href = 'data:text/plain,not-an-export';
      link.download = 'other.txt';
      document.body.append(link);
      link.click();
      link.remove();
    });
    await window.waitForTimeout(500);
    expect(readdirSafe(downloads)).toEqual(['Kanban.png']);
  } finally {
    await app.close();
  }
});

test('the interface language: menus follow it, Settings changes it, the desktop settings keep it (#7h5utv23)', async () => {
  // Saved with the app's other preferences (#c7fzzxk8): the window's storage changes with its random port.
  mkdirSync(userData, { recursive: true });
  writeFileSync(join(userData, 'gumply-desktop.json'), JSON.stringify({ lastVault: null, recentVaults: [], window: null, uiState: { 'gumply:language': 'ru' } }));
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    const menuLabel = (id: string) =>
      app.evaluate(({ Menu }, itemId) => Menu.getApplicationMenu()!.getMenuItemById(itemId)!.label, id);
    await expect.poll(() => menuLabel('new-page')).toBe('Новая страница');
    await expect(window.getByTestId('new-page-button')).toHaveText('Новая страница');
    await expect(window.locator('html')).toHaveAttribute('lang', 'ru');

    // Switch to English in Settings: the page, the menu and the saved setting follow.
    await window.getByTestId('settings-button').click();
    await window.getByTestId('settings-language').selectOption('en');
    await expect(window.getByTestId('new-page-button')).toHaveText('New page');
    await expect.poll(() => menuLabel('new-page')).toBe('New Page');
    await expect.poll(() => menuLabel('about')).toBe('About Gumply');
    await expect
      .poll(
        () =>
          (JSON.parse(readFileSync(join(userData, 'gumply-desktop.json'), 'utf8')) as { uiState?: Record<string, string> })
            .uiState?.['gumply:language'],
      )
      .toBe('en');
  } finally {
    await app.close();
  }
});

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

test('vault files: documents open in their app, scripts and programs are only revealed', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    mkdirSync(join(vault, 'attachments'), { recursive: true });
    writeFileSync(join(vault, 'attachments', 'report.pdf'), '%PDF-1.4');
    writeFileSync(join(vault, 'attachments', 'run.sh'), '#!/bin/sh\necho pwned\n', { mode: 0o755 });
    // A harmless-looking name pointing at the script.
    symlinkSync(join(vault, 'attachments', 'run.sh'), join(vault, 'attachments', 'innocent.pdf'));

    await app.evaluate(({ shell }) => {
      const log: string[] = [];
      (globalThis as { __files?: string[] }).__files = log;
      shell.openPath = async (path: string) => {
        log.push(`open ${path}`);
        return '';
      };
      shell.showItemInFolder = (path: string) => {
        log.push(`reveal ${path}`);
      };
    });
    for (const name of ['report.pdf', 'run.sh', 'innocent.pdf', '..%2F..%2Fetc%2Fpasswd']) {
      await window.evaluate((file) => window.open(`/api/files/attachments/${file}`), name);
    }
    await window.waitForTimeout(500);
    const log = await app.evaluate(() => (globalThis as { __files?: string[] }).__files ?? []);
    expect(log.map((entry) => entry.replace(vault, '<vault>'))).toEqual([
      'open <vault>/attachments/report.pdf',
      'reveal <vault>/attachments/run.sh',
      'reveal <vault>/attachments/run.sh',
    ]);
  } finally {
    await app.close();
  }
});

test('a big graph is laid out by the worker under the app\'s CSP and settles (#g95wkd9y)', async () => {
  // 2,000 linked notes: over the worker threshold (1,500), so the graph's
  // layout runs in a Web Worker served under the packaged app's strict CSP.
  // #tjyfch6t: the layout there is the Rust crate as WASM, so this is also the
  // check that the module ships in the app and compiles under its CSP.
  mkdirSync(vault, { recursive: true });
  for (let i = 0; i < 2000; i += 1) {
    const base = Math.floor(i / 20) * 20;
    writeFileSync(join(vault, `Note ${i}.md`), `See [[Note ${base + ((i - base + 1) % 20)}]] and [[Note ${(i + 97) % 2000}]].\n`);
  }
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  const refused: string[] = [];
  window.on('console', (message) => {
    const text = message.text();
    if (/Content Security Policy|Refused to|graph layout worker|graph_layout_|WebAssembly/i.test(text)) refused.push(text);
  });
  try {
    await expect(window.getByTestId('page-item-Note 0')).toBeVisible({ timeout: 60_000 });
    await window.getByTestId('sidebar-graph').click();
    const canvas = window.getByTestId('graph-canvas');
    // The graph view is a lazy chunk and 2,000 notes of data: after a run of
    // desktop launches on a loaded machine, more than the default 5 s (@lead).
    await expect(canvas).toBeVisible({ timeout: 60_000 });
    await expect(canvas).toHaveAttribute('data-graph-layout', 'worker', { timeout: 30_000 });
    // "stopped" on the worker path comes only from the worker's own "done"
    // (the fallback timer marks the view ready, never the engine stopped).
    await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 120_000 });
    await expect(canvas).toHaveAttribute('data-graph-ready', 'true');
    await expect(window.getByTestId('graph-layout-failed')).toHaveCount(0);
    expect(refused).toEqual([]);
  } finally {
    await app.close();
  }
});

test('opening a folder that already has files writes nothing into it (#pc3wvc2u)', async () => {
  mkdirSync(vault, { recursive: true });
  writeFileSync(join(vault, 'report.pdf'), '%PDF-1.4');
  writeFileSync(join(vault, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    // An empty sidebar with the "No pages yet" state, not the demo.
    await expect(window.getByTestId('empty-state')).toBeVisible();
    await expect(window.getByTestId('page-item-Welcome')).toHaveCount(0);
    await window.waitForTimeout(500);
    expect(readdirSafe(vault).sort()).toEqual(['report.pdf', 'run.sh']);
  } finally {
    await app.close();
  }
  // Still nothing after the app has closed (no marker, no settings).
  expect(readdirSafe(vault).sort()).toEqual(['report.pdf', 'run.sh']);
});

test('the app under test is isolated from the real session (P11)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    const seen = await app.evaluate(() => ({
      home: process.env.HOME,
      bus: process.env.DBUS_SESSION_BUS_ADDRESS,
      wayland: process.env.WAYLAND_DISPLAY ?? null,
      xdg: Object.entries(process.env).filter(([key]) => key.startsWith('XDG_')),
    }));
    expect(seen.home).toBe(join(scratch, 'home'));
    expect(seen.bus).toBe(process.env.GUMPLY_TEST_DBUS);
    expect(seen.bus).not.toBe(undefined);
    expect(seen.wayland).toBeNull();
    // Every XDG_* dir (config, data, cache, state, runtime) is a scratch dir;
    // none of the user's session/desktop variables reach the app.
    for (const [key, value] of seen.xdg) {
      expect(value, key).toMatch(new RegExp(`^${scratch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`));
    }
    expect(seen.xdg.map(([key]) => key).sort()).toEqual([
      'XDG_CACHE_HOME',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_RUNTIME_DIR',
      'XDG_STATE_HOME',
    ]);
  } finally {
    await app.close();
  }
});

test('reports the installed app version, not the source default (#2d683n79)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    const appVersion = await app.evaluate(({ app: electronApp }) => electronApp.getVersion());
    const health = await window.evaluate(async () => (await fetch('/api/health')).json());
    expect(health.version).toBe(appVersion);
  } finally {
    await app.close();
  }
});

test('quitting right after typing keeps the words, in a page and in a sticky (#3t6v62cb)', async () => {
  // Two launches and two quits: room for a loaded machine (#qq2snvfh).
  test.setTimeout(180_000);
  const first = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  {
    const { app, window } = first;
    await expectPageTitle(window, 'Welcome');
    const body = window.getByTestId('editor').locator('.ProseMirror');
    // The editor is ready for keys before we type (a slow start loses none).
    await expect(body).toHaveAttribute('contenteditable', 'true');
    await body.click();
    await window.keyboard.press('Control+End');
    await window.keyboard.type(' Typed right before quitting.');
    await expect(body).toContainText('Typed right before quitting.');
    // Ctrl+Q at once: well within the 600 ms autosave debounce.
    await quitAndWait(app, 'quit');
  }
  expect(readFileSync(join(vault, 'Welcome.md'), 'utf8')).toContain('Typed right before quitting.');

  // A sticky still in edit mode, then closing the window.
  writeFileSync(join(vault, 'Trip.canvas'), '{"nodes":[],"edges":[]}\n');
  const second = await launch();
  {
    const { app, window } = second;
    await window.evaluate(() => {
      window.location.hash = '#/Trip.canvas';
    });
    const board = window.getByTestId('board');
    await expect(board).toBeVisible();
    const box = await board.boundingBox();
    if (!box) throw new Error('no board');
    await window.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
    await window.keyboard.type('Book flights');
    await expect(window.getByTestId('board-text-editor')).toHaveValue('Book flights');
    await quitAndWait(app, 'close-window');
  }
  const saved = JSON.parse(readFileSync(join(vault, 'Trip.canvas'), 'utf8')) as { nodes: Array<{ text?: string }> };
  expect(saved.nodes.map((node) => node.text)).toEqual(['Book flights']);
});

test('a preference written while the window closes never asks; the typed words are saved (#ms44vnit)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  await expectPageTitle(window, 'Welcome');
  const body = window.getByTestId('editor').locator('.ProseMirror');
  await expect(body).toHaveAttribute('contenteditable', 'true');
  await body.click();
  await window.keyboard.press('Control+End');
  await window.keyboard.type(' Closed with a preference in flight.');
  // As a board does with its viewport: a gumply:* key is written while the
  // close flush runs, so the preference mirror is busy again at its end.
  await window.evaluate(() => {
    const original = window.__gumplyFlush!;
    window.__gumplyFlush = () => {
      const report = original();
      localStorage.setItem('gumply:theme', 'dark');
      return report;
    };
  });
  // Any dialog would be answered Cancel (keep the app), so the test fails with its reason.
  await app.evaluate(({ dialog }) => {
    const shown = ((globalThis as { __shown?: string[] }).__shown ??= []);
    dialog.showMessageBox = (async (...args: unknown[]) => {
      shown.push((args.at(-1) as { message?: string }).message ?? '');
      return { response: 1, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });
  await quitAndWait(app, 'close-window');
  expect(readFileSync(join(vault, 'Welcome.md'), 'utf8')).toContain('Closed with a preference in flight.');
});

test('trash: "Show in file manager" reveals the trashed file and never opens it (#ppag3ugh)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    const trashId = await window.evaluate(async () => {
      const response = await fetch(`/api/pages/${encodeURIComponent('Welcome')}`, { method: 'DELETE' });
      return ((await response.json()) as { trashId: string }).trashId;
    });

    await app.evaluate(({ shell }) => {
      const log: string[] = [];
      (globalThis as { __shell?: string[] }).__shell = log;
      shell.openPath = async (path: string) => {
        log.push(`open ${path}`);
        return '';
      };
      shell.openExternal = async (url: string) => {
        log.push(`external ${url}`);
      };
      shell.showItemInFolder = (path: string) => {
        log.push(`reveal ${path}`);
      };
    });

    // The desktop app offers it in the trash list and on the trashed page.
    await window.evaluate(() => {
      window.location.hash = '#trash';
    });
    const entry = window.getByTestId('trash-item-Welcome');
    await entry.locator('.trash-row').hover();
    await entry.getByTestId('trash-reveal').click();
    await entry.getByRole('button', { name: /Welcome/ }).first().click();
    await window.getByTestId('trashed-reveal').click();
    // Hand-made requests: other ids, traversal, or a missing entry do nothing.
    for (const path of ['/api/trash/..%2F..%2Fetc/reveal', '/api/trash/does-not-exist/reveal', '/api/trash/a.b/reveal']) {
      await window.evaluate((url) => window.open(url), path);
    }
    await window.waitForTimeout(500);

    const log = await app.evaluate(() => (globalThis as { __shell?: string[] }).__shell ?? []);
    const file = `reveal <vault>/.trash/${trashId}/Welcome.md`;
    expect(log.map((line) => line.replace(vault, '<vault>'))).toEqual([file, file]);
    // Still in the trash, untouched.
    expect(readdirSafe(join(vault, '.trash', trashId)).sort()).toContain('Welcome.md');
  } finally {
    await app.close();
  }
});

test('UI preferences survive a relaunch on another port: theme, sidebar, a board view (#c7fzzxk8)', async () => {
  test.setTimeout(180_000); // two launches and a quit (#qq2snvfh)
  let savedView = '';
  {
    const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
    await expectPageTitle(window, 'Welcome');
    writeFileSync(join(vault, 'Trip.canvas'), '{"nodes":[{"id":"a1","type":"text","text":"Hi","x":0,"y":0,"width":200,"height":80}],"edges":[]}\n');
    await expect(window.getByTestId('page-item-Trip.canvas')).toBeVisible({ timeout: 6_000 });
    // System → Light → Dark.
    await window.getByTestId('theme-toggle').click();
    await window.getByTestId('theme-toggle').click();
    await expect(window.locator('html')).toHaveAttribute('data-theme', 'dark');
    await window.getByTestId('sidebar-toggle').click();
    await expect.poll(() => window.evaluate(() => localStorage.getItem('gumply:sidebar'))).toBe('closed');
    // Pan the board (scrolling pans); its view is remembered per board.
    await window.evaluate(() => {
      window.location.hash = '#/Trip.canvas';
    });
    const board = window.getByTestId('board');
    await expect(board).toBeVisible();
    const box = (await board.boundingBox())!;
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await window.mouse.wheel(0, 240);
    await expect
      .poll(() => window.evaluate(() => localStorage.getItem('gumply:board-view:Trip.canvas')))
      .not.toBeNull();
    savedView = (await window.evaluate(() => localStorage.getItem('gumply:board-view:Trip.canvas')))!;
    await quitAndWait(app, 'quit');
  }
  const settings = JSON.parse(readFileSync(join(userData, 'gumply-desktop.json'), 'utf8')) as { uiState: Record<string, string> };
  expect(settings.uiState).toMatchObject({ 'gumply:theme': 'dark', 'gumply:sidebar': 'closed', 'gumply:board-view:Trip.canvas': savedView });

  // A new port is a new origin: its localStorage starts empty, as in every real launch.
  const { app, window } = await launch({ GUMPLY_DESKTOP_PORT: String(port + 1) });
  try {
    await expect(window).toHaveURL(new RegExp(`^http://127\\.0\\.0\\.1:${port + 1}/`));
    await expect(window.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await window.evaluate(() => localStorage.getItem('gumply:sidebar'))).toBe('closed');
    await expect(window.getByTestId('sidebar')).toBeHidden();
    expect(await window.evaluate(() => localStorage.getItem('gumply:board-view:Trip.canvas'))).toBe(savedView);
  } finally {
    await app.close();
  }
});

test('a save that never confirms asks before quitting; Cancel keeps the app, "Quit anyway" quits (#8zc7xkgq)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  await expectPageTitle(window, 'Welcome');
  // The page reports its saves as not done (a stuck disk), and the dialog's answer is scripted.
  await window.evaluate(() => {
    window.__gumplyFlush = async () => ({
      saved: false,
      ms: 10_000,
      timedOut: true,
      unsaved: [{ kind: 'page', dirty: true, failed: false }],
    });
  });
  const answer = async (response: number) =>
    app.evaluate(({ dialog }, choice) => {
      const shown = ((globalThis as { __shown?: string[] }).__shown ??= []);
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const options = args.at(-1) as { message?: string };
        shown.push(options.message ?? '');
        return { response: choice, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    }, response);

  await answer(1); // Cancel
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  await expect.poll(() => app.evaluate(() => (globalThis as { __shown?: string[] }).__shown?.length ?? 0)).toBe(1);
  // Still running and usable.
  await expectPageTitle(window, 'Welcome');
  // It says why (#ms44vnit).
  expect(
    await app.evaluate(() => (globalThis as { __gumplyUnsavedDialog?: { reason: string | null } }).__gumplyUnsavedDialog?.reason),
  ).toBe('page still saving (flush took 10.0 s, timed out)');

  await answer(0); // Quit anyway
  await quitAndWait(app, 'quit');
});


// ---- #vhdp68sm (N8): several windows on one vault ------------------------------------------

/** Make a page through the app's own API (the window's server), and wait for the tree to list it. */
async function makePage(window: Page, title: string, content: string): Promise<void> {
  await window.evaluate(async ({ title: name, content: body }) => {
    const response = await fetch('/api/pages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: name, content: body }) });
    if (!response.ok) throw new Error(`create ${name}: ${response.status}`);
  }, { title, content });
  await expect(window.getByTestId(`page-item-${title}`)).toBeVisible({ timeout: 15_000 });
}

/** "Open in new window" from a tree row's ⋯ menu; the new window, once its page shows. */
async function openInNewWindow(app: ElectronApplication, window: Page, id: string): Promise<Page> {
  const next = app.waitForEvent('window');
  await window.getByTestId(`page-item-${id}`).hover();
  await window.getByTestId(`page-menu-button-${id}`).click();
  await window.getByTestId(`open-window-${id}`).click();
  const opened = await next;
  await expectPageTitle(opened, id);
  return opened;
}

async function typeAtEnd(window: Page, text: string, anchor: string): Promise<void> {
  await window.getByTestId('editor-content').getByText(anchor, { exact: false }).click();
  await window.keyboard.press('End');
  await window.keyboard.type(text);
}

test('two windows on one vault: each edits its own page, and quitting saves both (N8)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  await expectPageTitle(window, 'Welcome');
  await makePage(window, 'Second', 'The second page.');
  const second = await openInNewWindow(app, window, 'Second');
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(2);

  await typeAtEnd(window, ' From window one.', 'Gumply is a quiet place for notes');
  await typeAtEnd(second, ' From window two.', 'The second page.');
  // Quit at once: the flush over every window saves both before the app goes.
  await quitAndWait(app, 'quit');
  expect(readFileSync(join(vault, 'Welcome.md'), 'utf8')).toContain('From window one.');
  expect(readFileSync(join(vault, 'Second.md'), 'utf8')).toContain('From window two.');
});

test('the same page in two windows: the second save asks Reload / Keep mine (no co-editing, N8)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    await makePage(window, 'Shared', 'A shared page.');
    await window.getByTestId('page-item-Shared').click();
    await expectPageTitle(window, 'Shared');
    const second = await openInNewWindow(app, window, 'Shared');

    // Both windows type before either has saved, so neither reloads the other's change first.
    await typeAtEnd(window, ' One.', 'A shared page.');
    await typeAtEnd(second, ' Two.', 'A shared page.');
    const states = async () =>
      (await Promise.all([window, second].map((page) => page.getByTestId('save-status').getAttribute('data-state')))).sort();
    // Whichever saves first wins; the other meets the conflict prompt, never a silent overwrite.
    await expect.poll(states, { timeout: 15_000 }).toEqual(['conflict', 'saved']);
    const onDisk = readFileSync(join(vault, 'Shared.md'), 'utf8');
    expect(onDisk.includes('One.') !== onDisk.includes('Two.')).toBe(true);

    // The conflicted window chooses Reload, so nothing is left unsaved and the app can quit
    // (with a conflict open, quitting rightly asks first, and that dialog would hold the close).
    const conflicted = (await window.getByTestId('save-status').getAttribute('data-state')) === 'conflict' ? window : second;
    await conflicted.getByTestId('conflict-reload').click();
    await expect(conflicted.getByTestId('save-status')).not.toHaveAttribute('data-state', 'conflict', { timeout: 10_000 });
    await expect(conflicted.getByTestId('editor-content')).toContainText(onDisk.includes('One.') ? 'One.' : 'Two.');
    await quitAndWait(app, 'quit');
  } finally {
    // If a step above failed with the conflict still open, the quit would wait on its dialog:
    // stop this app instead, so the failure shows as itself rather than as a test timeout.
    const child = launched.get(app);
    if (child) await stopProcess(child);
  }
});

test('closing one window leaves the other working; File → New Window opens another (N8)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    const next = app.waitForEvent('window');
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('new-window')!.click());
    const second = await next;
    await expect(second.getByTestId('editor-content')).toBeVisible({ timeout: 15_000 });
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(2);

    // Close the first window: the app keeps running, and the second one still saves.
    await window.close();
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    await second.getByTestId('page-item-Welcome').click();
    await expectPageTitle(second, 'Welcome');
    await typeAtEnd(second, ' After the other window closed.', 'Gumply is a quiet place for notes');
    await expect(second.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
    expect(readFileSync(join(vault, 'Welcome.md'), 'utf8')).toContain('After the other window closed.');
  } finally {
    await app.close();
  }
});

test('Cmd/Ctrl+click on a tree row opens the page in a new window, and this window stays where it was (N8)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    await makePage(window, 'Elsewhere', 'Opened elsewhere.');
    const next = app.waitForEvent('window');
    await window.getByTestId('page-item-Elsewhere').click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
    const opened = await next;
    await expectPageTitle(opened, 'Elsewhere');
    await expectPageTitle(window, 'Welcome');
  } finally {
    await app.close();
  }
});

test('keeps a log file, open from Help, and records a forced renderer crash (#yw65mcv9)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  const logPath = join(userData, 'logs', 'main.log');
  const log = () => {
    try {
      return readFileSync(logPath, 'utf8');
    } catch {
      return '';
    }
  };
  try {
    await expectPageTitle(window, 'Welcome');
    // The launch phases and the server's port are in <userData>/logs/main.log.
    await expect.poll(log, { timeout: 10_000 }).toContain('launch page-loaded');
    await expect.poll(log).toContain('server listening on 127.0.0.1:');
    // Help → Open Logs Folder is enabled.
    expect(await app.evaluate(({ Menu }) => Boolean(Menu.getApplicationMenu()!.getMenuItemById('open-logs')?.enabled))).toBe(true);
    // A forced crash is recorded with its reason and exit code.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer());
    await expect.poll(log, { timeout: 15_000 }).toContain('render-process-gone reason=');
  } finally {
    await app.close();
  }
});

test('the log never carries vault content: names with spaces and a renamed page stay out (#yw65mcv9)', async () => {
  // Sentinels: a vault folder, an unreadable note, and a page rename, all with spaces.
  const ownVault = join(vault, 'My Private Vault');
  mkdirSync(ownVault, { recursive: true });
  const diary = join(ownVault, 'Private diary.md');
  writeFileSync(diary, 'secret');
  chmodSync(diary, 0o000);
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: ownVault, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' });
  try {
    await window.getByTestId('sidebar').waitFor({ state: 'visible', timeout: 30_000 });
    // Create and rename a page: rename messages used to carry the titles.
    await window.evaluate(async () => {
      const created = await fetch('/api/pages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Sentinel Alpha', content: 'body' }),
      });
      const page = (await created.json()) as { id: string; updated: string };
      const renamed = await fetch(`/api/pages/${encodeURIComponent(page.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Sentinel Beta', expectedUpdated: page.updated, writer: 'privacy-test' }),
      });
      if (!renamed.ok) throw new Error(`rename: ${renamed.status}`);
    });
    const logPath = join(userData, 'logs', 'main.log');
    await expect
      .poll(() => {
        try {
          return readFileSync(logPath, 'utf8');
        } catch {
          return '';
        }
      })
      .toContain('launch page-loaded');
    const logged = readFileSync(logPath, 'utf8');
    for (const secret of ['My Private Vault', 'Private diary', 'Sentinel Alpha', 'Sentinel Beta']) {
      expect(logged).not.toContain(secret);
    }
  } finally {
    chmodSync(diary, 0o600);
    await app.close();
  }
});
// ---- #bc9kq334: crash and hang recovery ------------------------------------

/**
 * Block the window's renderer: a `duration` of 0 means forever. The call is
 * not awaited, because a busy renderer never returns.
 */
async function hangRenderer(app: ElectronApplication, duration = 0): Promise<void> {
  await app.evaluate(({ BrowserWindow }, ms) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents;
    void wc.executeJavaScript(`{ const end = Date.now() + ${ms}; while (${ms} === 0 || Date.now() < end) {} }`);
  }, duration);
}

/**
 * Under xvfb Chromium's hang monitor never emits `unresponsive` for a busy
 * renderer (checked for 40 s), so the test delivers the same event to the
 * window's real handler. The decision it drives is production code.
 */
async function markUnresponsive(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    (BrowserWindow.getAllWindows()[0]!.webContents as unknown as { emit: (event: string) => void }).emit('unresponsive');
  });
}

/** The same seam for Chromium's `responsive` event. */
async function markResponsive(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    (BrowserWindow.getAllWindows()[0]!.webContents as unknown as { emit: (event: string) => void }).emit('responsive');
  });
}

/** Make every native message box answer with one button index (0-first). */
async function answerDialogs(app: ElectronApplication, response: number): Promise<void> {
  await app.evaluate(({ dialog }, choice) => {
    dialog.showMessageBox = (async () => ({ response: choice, checkboxChecked: false })) as typeof dialog.showMessageBox;
  }, response);
}

/** Whether the window still renders the app (not the crash page, not blank). */
const appRenders = (app: ElectronApplication): Promise<boolean> =>
  app
    .evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win || win.isDestroyed() || win.webContents.isCrashed()) return false;
      try {
        return (await win.webContents.executeJavaScript('document.querySelector("[data-testid=\\"editor-content\\"]") !== null')) === true;
      } catch {
        return false;
      }
    })
    .catch(() => false);

/** The visible text of the window's page ('' while it doesn't answer). */
const pageText = (app: ElectronApplication): Promise<string> =>
  app
    .evaluate(async ({ BrowserWindow }) => {
      try {
        return String(await BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript('document.body.innerText'));
      } catch {
        return '';
      }
    })
    .catch(() => '');

/** The open page's title ('' while the window is crashing or reloading). */
const pageTitleText = (app: ElectronApplication): Promise<string> =>
  app
    .evaluate(async ({ BrowserWindow }) => {
      try {
        return String(
          await BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(
            'document.querySelector("[data-testid=\\"page-title\\"]")?.textContent ?? ""',
          ),
        );
      } catch {
        return '';
      }
    })
    .catch(() => '');

test('a crashed page reloads once and works; two crashes within a minute show the crash page (#bc9kq334)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' });
  try {
    await expectPageTitle(window, 'Welcome');
    // First crash: reloaded automatically and usable again.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer());
    await expect.poll(() => appRenders(app), { timeout: 30_000 }).toBe(true);
    // The log records it.
    await expect.poll(() => readFileSync(join(userData, 'logs', 'main.log'), 'utf8')).toContain('render-process-gone reason=');

    // Second crash within the minute: the local crash page, with its three buttons.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer());
    await expect.poll(() => pageText(app), { timeout: 30_000 }).toContain('Gumply ran into a problem');
    const text = await pageText(app);
    expect(text).toContain('Reload');
    expect(text).toContain('Open Logs Folder');
    expect(text).toContain('Quit Gumply');

    // Reload on the crash page brings the app back, once.
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript('document.querySelector(\'a[href$="/reload"]\').click()'),
    );
    await expect.poll(() => appRenders(app), { timeout: 30_000 }).toBe(true);
  } finally {
    await app.close();
  }
});

test('crash-page Reload opens the start even with a chosen startup page (#efti9z82)', async () => {
  mkdirSync(vault, { recursive: true });
  // No page titled Welcome: that would be announced as the new-vault landing
  // page and win over the chosen startup page, hiding the bug this covers.
  writeFileSync(join(vault, 'Home.md'), '# Home\n\nHome page.\n');
  writeFileSync(join(vault, 'Sketch.md'), '# Sketch\n\nSketched.\n');
  mkdirSync(userData, { recursive: true });
  writeFileSync(
    join(userData, 'gumply-desktop.json'),
    JSON.stringify({
      lastVault: null,
      recentVaults: [],
      window: null,
      uiState: {
        'gumply:startup': 'page',
        'gumply:startup-page': JSON.stringify({ [vault]: 'Sketch' }),
        'gumply:last-page': JSON.stringify({ [vault]: 'Sketch' }),
      },
    }),
  );
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' });
  try {
    // The chosen startup page opens first.
    await expectPageTitle(window, 'Sketch');
    // Crash 1 reloads the current page; crash 2 within the minute shows the crash page.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer());
    await expect.poll(() => pageTitleText(app), { timeout: 30_000 }).toBe('Sketch');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer());
    await expect.poll(() => pageText(app), { timeout: 30_000 }).toContain('Gumply ran into a problem');
    // Reload must land on the start (Home), not reopen the chosen Sketch.
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript('document.querySelector(\'a[href$="/reload"]\').click()'),
    );
    await expect.poll(() => pageTitleText(app), { timeout: 30_000 }).toBe('Home');
    // The one-shot `?landing=1` is cleaned from the address.
    const url = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getURL());
    expect(new URL(url).searchParams.has('landing')).toBe(false);
  } finally {
    await app.close();
  }
});

test('a slow page (about 4 s) is not hung: quit waits and saves the typed text (#bc9kq334)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    await typeAtEnd(window, ' Typed while the page was slow.', 'Gumply is a quiet place for notes');
    // Busy for ~4 s: well past the 2 s ping, but the page is alive and answers after.
    await hangRenderer(app, 4_000);
    const started = Date.now();
    const closed = app.waitForEvent('close', { timeout: 30_000 });
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    await closed;
    // It waited for the page instead of deciding it was hung, and the words are saved.
    expect(Date.now() - started).toBeGreaterThanOrEqual(3_000);
    expect(readFileSync(join(vault, 'Welcome.md'), 'utf8')).toContain('Typed while the page was slow.');
  } finally {
    const child = launched.get(app);
    if (child) await stopProcess(child);
  }
});

test('a hung page does not block quitting: app.quit() exits (#bc9kq334)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  await expectPageTitle(window, 'Welcome');
  await hangRenderer(app);
  await markUnresponsive(app);
  const closed = app.waitForEvent('close', { timeout: 35_000 });
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  await closed;
  // Still bounded for the installer (11 s flush + 10 s recovery wait).
  expect(readFileSync(join(userData, 'logs', 'main.log'), 'utf8')).toContain("unsaved: page didn't answer");
});

test('a hung page does not block closing its window (#bc9kq334)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  await expectPageTitle(window, 'Welcome');
  await hangRenderer(app);
  await markUnresponsive(app);
  const closed = app.waitForEvent('close', { timeout: 35_000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await closed;
});

test('the page gets __gumplyOpenLogs; it opens only <userData>/logs and never navigates (#bc9kq334)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    const url = window.url();
    // Stub shell.openPath so the test asserts the path, not a file manager.
    await app.evaluate(({ shell }) => {
      const opened: string[] = [];
      (globalThis as { __openPath?: string[] }).__openPath = opened;
      shell.openPath = (async (path: string) => {
        opened.push(path);
        return '';
      }) as typeof shell.openPath;
    });
    expect(await window.evaluate(() => typeof (window as unknown as { __gumplyOpenLogs?: unknown }).__gumplyOpenLogs)).toBe('function');
    // A synchronous call that asks main to open <userData>/logs; the page stays put.
    await window.evaluate(() => (window as unknown as { __gumplyOpenLogs: () => void }).__gumplyOpenLogs());
    await expect.poll(() => app.evaluate(() => (globalThis as { __openPath?: string[] }).__openPath ?? [])).toEqual([join(userData, 'logs')]);
    expect(window.url()).toBe(url);
    await expect(window.getByTestId('editor-content')).toBeVisible();
  } finally {
    await app.close();
  }
});


test('a flagged page that is still saving is not destroyed: its text is saved (#bc9kq334)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  let responsive: NodeJS.Timeout | undefined;
  try {
    await expectPageTitle(window, 'Welcome');
    await typeAtEnd(window, ' Typed on a long save.', 'Gumply is a quiet place for notes');
    // Busy 13 s: the 11 s flush sees it flagged and silent, but it answers 2 s later.
    await hangRenderer(app, 13_000);
    await markUnresponsive(app);
    responsive = setTimeout(() => {
      void markResponsive(app).catch(() => undefined);
    }, 13_200);
    const closed = app.waitForEvent('close', { timeout: 35_000 });
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    await closed;
    // The recovery wait gave it time; destroying at 11 s would have lost this.
    expect(readFileSync(join(vault, 'Welcome.md'), 'utf8')).toContain('Typed on a long save.');
  } finally {
    if (responsive) clearTimeout(responsive);
    const child = launched.get(app);
    if (child) await stopProcess(child);
  }
});

test('"Quit anyway" really quits a hung page Electron never flagged (#bc9kq334)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    // No `unresponsive`: the fallback dialog path.
    await hangRenderer(app);
    await answerDialogs(app, 0); // Quit anyway
    const closed = app.waitForEvent('close', { timeout: 30_000 });
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    await closed;
    expect(readFileSync(join(userData, 'logs', 'main.log'), 'utf8')).toContain("unsaved: page didn't answer; quitting");
  } finally {
    const child = launched.get(app);
    if (child) await stopProcess(child);
  }
});

test('Reload in the hang dialog revives a really hung page (#bc9kq334)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    await hangRenderer(app);
    await markUnresponsive(app);
    await answerDialogs(app, 1); // Reload
    await expect.poll(() => appRenders(app), { timeout: 30_000 }).toBe(true);
  } finally {
    const child = launched.get(app);
    if (child) await stopProcess(child);
  }
});

test('a note link to a crash-page action does nothing (#bc9kq334)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    // Stub shell.openExternal: the action URL is treated as any external link.
    await app.evaluate(({ shell }) => {
      const opened: string[] = [];
      (globalThis as { __openExternal?: string[] }).__openExternal = opened;
      shell.openExternal = (async (url: string) => {
        opened.push(url);
      }) as typeof shell.openExternal;
    });
    await window.evaluate(() => {
      const link = document.createElement('a');
      link.href = 'https://gumply.invalid/error/quit';
      link.textContent = 'not a crash page action';
      document.body.appendChild(link);
      link.click();
    });
    await window.waitForTimeout(500);
    // Still running and rendering, and the URL only went to the system browser.
    expect(await appRenders(app)).toBe(true);
    expect(await app.evaluate(() => (globalThis as { __openExternal?: string[] }).__openExternal ?? [])).toContain(
      'https://gumply.invalid/error/quit',
    );
  } finally {
    await app.close();
  }
});

// ---- #gdsdpi7a: a second launch revives a crashed or hung first window ------

const crashNow = (app: ElectronApplication): Promise<void> =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer());
const isCrashed = (app: ElectronApplication): Promise<boolean> =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.isCrashed());

test('a second launch reloads a crashed first window (#gdsdpi7a)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' });
  try {
    await expectPageTitle(window, 'Welcome');
    // Crash 1 reloads once; crash 2 shows the local crash page.
    await crashNow(app);
    await expect.poll(() => appRenders(app), { timeout: 30_000 }).toBe(true);
    await crashNow(app);
    await expect.poll(() => pageText(app), { timeout: 30_000 }).toContain('Gumply ran into a problem');
    // Crash the crash page's renderer too: the handler leaves that one dead.
    await crashNow(app);
    await expect.poll(() => isCrashed(app), { timeout: 10_000 }).toBe(true);

    // A second launch brings the app back in the dead window.
    expect(await launchSecond()).toBe(0);
    await expect.poll(() => appRenders(app), { timeout: 30_000 }).toBe(true);
    expect(readFileSync(join(userData, 'logs', 'main.log'), 'utf8')).toContain('second-instance: reloading a crashed window');
  } finally {
    await app.close();
  }
});

test('a second launch reloads a hung first window after the recovery grace (#gdsdpi7a)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    await hangRenderer(app);
    await markUnresponsive(app);
    expect(await launchSecond()).toBe(0);
    const exitedAt = Date.now();
    // 2 s ping + up to 10 s grace (it never answers), then the reload.
    await expect.poll(() => appRenders(app), { timeout: 25_000 }).toBe(true);
    expect(Date.now() - exitedAt).toBeLessThan(20_000);
    expect(readFileSync(join(userData, 'logs', 'main.log'), 'utf8')).toContain('second-instance: reloading a hung window');
  } finally {
    await app.close();
  }
});

test('a slow page is not force-crashed by a second launch: its text is saved (#gdsdpi7a)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    await window.evaluate(() => {
      (window as unknown as { __gdsdpi7aProbe?: string }).__gdsdpi7aProbe = 'kept';
    });
    await typeAtEnd(window, ' Typed on a slow page.', 'Gumply is a quiet place for notes');
    // Busy ~4 s: it misses the second launch's 2 s ping, but it is alive.
    await hangRenderer(app, 4_000);
    expect(await launchSecond()).toBe(0);
    // No reload: the page's own marker survived.
    expect(await window.evaluate(() => (window as unknown as { __gdsdpi7aProbe?: string }).__gdsdpi7aProbe)).toBe('kept');
    // Once it answers, the typed words reach disk.
    await expect
      .poll(() => readFileSync(join(vault, 'Welcome.md'), 'utf8'), { timeout: 15_000 })
      .toContain('Typed on a slow page.');
  } finally {
    await app.close();
  }
});

test('a second launch only focuses a healthy window, no reload (#gdsdpi7a)', async () => {
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault });
  try {
    await expectPageTitle(window, 'Welcome');
    await window.evaluate(() => {
      (window as unknown as { __gdsdpi7aProbe?: string }).__gdsdpi7aProbe = 'kept';
    });
    expect(await launchSecond()).toBe(0);
    await window.waitForTimeout(500);
    // A reload would clear the page's own marker.
    expect(await window.evaluate(() => (window as unknown as { __gdsdpi7aProbe?: string }).__gdsdpi7aProbe)).toBe('kept');
    const log = readFileSync(join(userData, 'logs', 'main.log'), 'utf8');
    expect(log).toContain('second-instance');
    expect(log).not.toContain('second-instance: reloading');
  } finally {
    await app.close();
  }
});

test('context-menu Paste reads the clipboard in the app frame, and no other origin can (#vwvxk35x)', async () => {
  // A page on another origin, to prove the new clipboard-read grant is the
  // app's own main frame only (not the data: crash page, a frame, a foreign site).
  const foreign = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><meta charset="utf-8"><title>foreign</title>');
  });
  await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', resolve));
  const foreignOrigin = `http://127.0.0.1:${(foreign.address() as AddressInfo).port}`;
  const { app, window } = await launch({ GUMPLY_DESKTOP_VAULT: vault, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' });
  try {
    await expectPageTitle(window, 'Welcome');
    const editor = window.getByTestId('editor-content');
    const line = editor.getByText('Gumply is a quiet place for notes', { exact: false });
    const menu = window.getByTestId('editor-context-menu');
    // A clipboard read also fails when the document isn't focused; wait so the
    // Paste result really shows whether the permission was granted.
    await expect.poll(() => window.evaluate(() => document.hasFocus())).toBe(true);
    const blockedNotice = window.getByText('blocked reading the clipboard');

    // Paste: the context menu reads the clipboard (navigator.clipboard.read);
    // with only clipboard-sanitized-write granted this showed "Use Ctrl+V".
    await app.evaluate(({ clipboard }) => clipboard.writeText('CONTEXT-PASTE'));
    await line.click({ button: 'right' });
    await expect(menu).toBeVisible();
    await window.getByTestId('context-paste').click();
    await expect(editor.getByText('CONTEXT-PASTE', { exact: false })).toBeVisible();
    await expect(blockedNotice).toHaveCount(0);

    // Paste as plain text inserts the clipboard text; Markdown stays literal.
    await app.evaluate(({ clipboard }) => clipboard.writeText('**PLAIN-PASTE**'));
    await editor.getByText('CONTEXT-PASTE', { exact: false }).click({ button: 'right' });
    await expect(menu).toBeVisible();
    await window.getByTestId('context-paste-plain').click();
    await expect(editor.getByText('**PLAIN-PASTE**', { exact: false })).toBeVisible();
    await expect(blockedNotice).toHaveCount(0);

    // A page from another origin still cannot read the clipboard.
    const foreignResult = await app.evaluate(async ({ BrowserWindow }, url) => {
      const win = new BrowserWindow({ show: true, width: 400, height: 300 });
      await win.loadURL(url);
      win.focus();
      return win.webContents.executeJavaScript(
        "Promise.race([new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)), (async () => { const focused = document.hasFocus(); const result = await navigator.clipboard.readText().then(() => 'granted', () => 'denied'); return focused ? result : `unfocused:${result}`; })()])",
      );
    }, foreignOrigin);
    // `denied` must be the handler's answer, not a readText rejection because
    // the window never got focus (see the e2e note in #vwvxk35x).
    expect(foreignResult).toBe('denied');
  } finally {
    await app.close();
    await new Promise<void>((resolve) => foreign.close(() => resolve()));
  }
});
