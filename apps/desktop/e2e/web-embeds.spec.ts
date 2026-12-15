import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Frame, type Page } from '@playwright/test';
import { closeApp, removeScratch, teardownStep } from './support/teardown';
import { scratchRoot } from '../../../test-support/scratch-dir';
import { startWebEmbedFixtures, type WebEmbedFixtures } from './support/web-embed-fixtures';

/**
 * Web-embed security (spec/web-embeds §4, desktop cases 1–9 and 11).
 * The real UI is step 3; these mount a bare embed iframe in the app document
 * with the attributes the editor will use, and stub the page bridge.
 */
const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureCert = join(dirname(fileURLToPath(import.meta.url)), 'support', 'web-embed-cert.pem');
const port = Number(process.env.GUMPLY_DESKTOP_PORT ?? 11020);

test.skip(
  process.platform === 'linux' && (process.env.GUMPLY_DESKTOP_HEADLESS !== '1' || !process.env.GUMPLY_TEST_DBUS),
  'Run via `npm run desktop:test` (virtual display + private D-Bus); refusing to touch the real desktop session.',
);

let scratch: string;
let vault: string;
let userData: string;
let fixtures: WebEmbedFixtures;
let app: ElectronApplication | null = null;

test.beforeEach(async () => {
  scratch = mkdtempSync(join(scratchRoot, 'gumply-web-embed-'));
  vault = join(scratch, 'vault');
  userData = join(scratch, 'user-data');
  fixtures = await startWebEmbedFixtures(0);
});

test.afterEach(async ({}, testInfo) => {
  // #dnxgv4cb: every step is bounded and logged, and the tree goes even when a close hangs.
  try {
    if (app) await closeApp(app, 'app');
    await teardownStep('fixtures', () => fixtures.close());
  } finally {
    app = null;
    removeScratch(scratch, testInfo);
  }
});

function isolatedEnv(): Record<string, string> {
  const base: Record<string, string> = {};
  const drop = new Set(['WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'DESKTOP_SESSION', 'KDE_FULL_SESSION', 'KDE_SESSION_VERSION', 'GNOME_DESKTOP_SESSION_ID', 'GDK_BACKEND', 'QT_QPA_PLATFORM', 'SESSION_MANAGER']);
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
  return { ...base, ...dirs };
}

async function launch(): Promise<Page> {
  app = await electron.launch({
    args: ['--ozone-platform=x11', appDir],
    env: {
      ...isolatedEnv(),
      GUMPLY_DESKTOP_USER_DATA: userData,
      GUMPLY_DESKTOP_PORT: String(port),
      GUMPLY_DESKTOP_VAULT: vault,
      GUMPLY_SPELLCHECK_DICTIONARY_URL: 'http://127.0.0.1:9/',
      GUMPLY_WEB_EMBED_TEST: '1',
      GUMPLY_WEB_EMBED_RESOLVER: 'MAP nx.gumply.test ~NOTFOUND, MAP *.gumply.test 127.0.0.1',
      GUMPLY_WEB_EMBED_CERT: fixtureCert,
      GUMPLY_WEB_EMBED_PORT: String(fixtures.port),
    },
  });
  const page = await app.firstWindow({ timeout: 60_000 });
  // A website page opens without an editor; wait for the page pane itself.
  await page.waitForSelector('[data-testid="editor"]', { timeout: 60_000 });
  return page;
}

interface BridgeEvent {
  type: 'failed' | 'leave';
  token: string;
  kind?: string;
}

/** The page-side bridge step 3 will provide; records what main sends. */
async function installBridge(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __gumplyEvents: BridgeEvent[]; __gumplyWebEmbedFailed?: unknown; __gumplyLeaveWebEmbed?: unknown };
    w.__gumplyEvents = [];
    w.__gumplyWebEmbedFailed = (token: string, kind: string) => w.__gumplyEvents.push({ type: 'failed', token, kind });
    w.__gumplyLeaveWebEmbed = (token: string) => w.__gumplyEvents.push({ type: 'leave', token });
  });
}

const events = (page: Page): Promise<BridgeEvent[]> => page.evaluate(() => (window as unknown as { __gumplyEvents: BridgeEvent[] }).__gumplyEvents);

async function appOrigin(): Promise<string> {
  return app!.evaluate(({ BrowserWindow }) => new URL(BrowserWindow.getAllWindows()[0]!.webContents.getURL()).origin);
}

async function mount(page: Page, name: string, url: string): Promise<void> {
  await page.evaluate(
    ({ name, url }) => {
      const frame = document.createElement('iframe');
      frame.name = name;
      frame.id = name;
      frame.src = url;
      frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
      frame.setAttribute('allow', 'fullscreen');
      frame.setAttribute('referrerpolicy', 'strict-origin');
      frame.style.cssText = 'width:800px;height:400px;display:block';
      document.body.appendChild(frame);
    },
    { name, url },
  );
}

async function waitForFrame(page: Page, name: string) {
  await expect.poll(() => !!page.frame({ name }), { timeout: 15_000 }).toBe(true);
  return page.frame({ name })!;
}

// A nested frame appears when its parent's document has loaded, which takes longer under load:
// poll for it instead of looking once after a fixed wait.
async function waitForFrameWhere(page: Page, what: string, match: (frame: Frame) => boolean) {
  const find = () => page.frames().find((f) => f !== page.mainFrame() && match(f));
  await expect.poll(() => !!find(), { message: what, timeout: 15_000 }).toBe(true);
  return find()!;
}

async function openExternalCalls(): Promise<string[]> {
  return app!.evaluate(() => (globalThis as unknown as { __openExternal: string[] }).__openExternal ?? []);
}

async function spyOpenExternal(): Promise<void> {
  await app!.evaluate(({ shell }) => {
    const g = globalThis as unknown as { __openExternal: string[] };
    g.__openExternal = [];
    shell.openExternal = async (url: string) => {
      g.__openExternal.push(url);
    };
  });
}

interface MainFailure {
  code: number;
  isMainFrame: boolean;
  parentIsMain: boolean;
}

/** Record what the main process saw at `did-fail-load` (independent of our handler). */
async function recordMainFailures(): Promise<void> {
  await app!.evaluate(({ BrowserWindow, webFrameMain }) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents;
    const g = globalThis as unknown as { __failures: MainFailure[] };
    g.__failures = [];
    wc.on('did-fail-load', (_e, code, _desc, _url, isMainFrame, pid, rid) => {
      const frame = webFrameMain.fromId(pid, rid);
      g.__failures.push({ code, isMainFrame, parentIsMain: frame ? frame.parent === wc.mainFrame : false });
    });
  });
}

const mainFailures = (): Promise<MainFailure[]> =>
  app!.evaluate(() => (globalThis as unknown as { __failures: MainFailure[] }).__failures);

interface NetRecord {
  url: string;
  method: string;
  statusCode: number;
}

/** Record the app origin's completed requests, as the network stack saw them. */
async function recordAppRequests(origin: string): Promise<void> {
  await app!.evaluate(({ session }, filter) => {
    const g = globalThis as unknown as { __net: NetRecord[] };
    g.__net = [];
    session.defaultSession.webRequest.onCompleted({ urls: [filter] }, (details) => {
      g.__net.push({ url: details.url, method: details.method, statusCode: details.statusCode });
    });
  }, `${origin}/*`);
}

const netRecords = (): Promise<NetRecord[]> =>
  app!.evaluate(() => (globalThis as unknown as { __net: NetRecord[] }).__net);

/** A port with nothing listening (connection refused = -102). */
function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as import('node:net').AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

test('1. the framed site can never reach the vault API or the app', async () => {
  const page = await launch();
  const origin = await appOrigin();
  await installBridge(page);
  await mount(page, 'gumply-embed-1', `https://ok.gumply.test:${fixtures.port}/?app=${encodeURIComponent(origin)}`);
  const frame = await waitForFrame(page, 'gumply-embed-1');

  await recordAppRequests(origin);
  const result = await frame.evaluate(async (appOrigin) => {
    const out: Record<string, string> = {};
    try {
      const res = await fetch(appOrigin + '/api/pages?probe=embed-get', { mode: 'cors' });
      out.get = 'read:' + (await res.text()).length;
    } catch (error) {
      out.get = 'blocked:' + (error as Error).name;
    }
    // A no-cors POST is sent even cross-origin; it carries a real create body.
    try {
      await fetch(appOrigin + '/api/pages?probe=embed-post', {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ title: 'pwned' }),
      });
      out.post = 'sent';
    } catch (error) {
      out.post = 'blocked:' + (error as Error).name;
    }
    await new Promise<void>((done) => {
      const img = new Image();
      img.onload = img.onerror = () => done();
      img.src = appOrigin + '/api/files/attachments/probe.png';
    });
    try {
      out.parentDocument = parent.document.title;
    } catch (error) {
      out.parentDocument = 'blocked:' + (error as Error).name;
    }
    try {
      out.parentStorage = String(parent.localStorage.length);
    } catch (error) {
      out.parentStorage = 'blocked:' + (error as Error).name;
    }
    return out;
  }, origin);

  expect(result.get).toContain('blocked');
  expect(result.parentDocument).toContain('blocked');
  expect(result.parentStorage).toContain('blocked');

  // The network stack's own record, not the page's view: the no-cors POST is
  // sent and the server refuses it with 403. The cors GET and the <img> may be
  // refused before they leave the browser; if they did go, they are 403 too.
  await expect
    .poll(
      async () =>
        (await netRecords()).some(
          (r) => r.url.includes('probe=embed-post') && r.method === 'POST' && r.statusCode === 403,
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  for (const record of (await netRecords()).filter(
    (r) => r.url.includes('probe=embed-get') || r.url.includes('probe=embed-post') || r.url.includes('/api/files/attachments/probe.png'),
  )) {
    expect(record.statusCode, `${record.method} ${record.url}`).toBe(403);
  }
  const titles = (await page.evaluate(async () => (await (await fetch('/api/pages')).json()) as Array<{ title: string }>)).map((p) => p.title);
  expect(titles).not.toContain('pwned');
});

test('2. the embed frame cannot navigate the app or leave to a scheme', async () => {
  const page = await launch();
  const origin = await appOrigin();
  await spyOpenExternal();
  await mount(page, 'gumply-embed-1', `https://ok.gumply.test:${fixtures.port}/`);
  const frame = await waitForFrame(page, 'gumply-embed-1');
  const before = page.url();

  for (const target of [`${origin}/`, 'http://ok.gumply.test/', 'file:///etc/passwd', 'zoommtg://zoom.us/join']) {
    await frame.evaluate((url) => {
      location.href = url;
    }, target);
    await page.waitForTimeout(400);
    expect(page.url()).toBe(before);
    // Re-fetch the frame by name: a cross-origin navigation makes the old
    // handle's URL stale. Not showing the app is what matters; a scheme
    // Chromium itself refuses may show its error page, which is fine.
    const current = page.frame({ name: 'gumply-embed-1' })!;
    expect(current.url()).not.toBe(`${origin}/`);
  }
  expect(await openExternalCalls()).toEqual([]);
});

test('3. nested frames: srcdoc works, the app origin is blocked, a child XFO keeps the embed shown', async () => {
  const page = await launch();
  const origin = await appOrigin();
  await spyOpenExternal();
  await installBridge(page);

  await mount(page, 'gumply-embed-1', `https://ok.gumply.test:${fixtures.port}/nested-srcdoc`);
  await waitForFrame(page, 'gumply-embed-1');
  await expect.poll(() => page.frames().some((f) => f.url() === 'about:srcdoc'), { timeout: 10_000 }).toBe(true);
  const srcdoc = page.frames().find((f) => f.url() === 'about:srcdoc')!;
  await expect(srcdoc.locator('#child')).toHaveText('srcdoc ok');

  await mount(page, 'gumply-embed-2', `https://ok.gumply.test:${fixtures.port}/nested-app?app=${encodeURIComponent(origin)}`);
  await page.waitForTimeout(1500);
  expect(page.frames().filter((f) => f !== page.mainFrame()).some((f) => f.url().startsWith(origin))).toBe(false);
  expect(await openExternalCalls()).toEqual([]);

  await recordMainFailures();
  await mount(page, 'gumply-embed-3', `https://ok.gumply.test:${fixtures.port}/nested-xfo`);
  // Wait for the child's own XFO failure first; a slow child must not let the
  // "bridge stayed empty" assertion pass by accident.
  await expect
    .poll(async () => (await mainFailures()).some((f) => f.code === -27 && !f.parentIsMain), { timeout: 15_000 })
    .toBe(true);
  // Its parent is not the main frame, so the embed is not flipped: the bridge
  // itself is never called.
  await page.waitForTimeout(300);
  expect(await events(page)).toEqual([]);
  expect(page.frame({ name: 'gumply-embed-3' })?.url()).toContain('nested-xfo');
});

test('4. an ordinary subframe redirect lands in the frame, not the browser', async () => {
  const page = await launch();
  await spyOpenExternal();
  await mount(page, 'gumply-embed-1', `https://ok.gumply.test:${fixtures.port}/redirect-ok`);
  const frame = await waitForFrame(page, 'gumply-embed-1');
  await expect.poll(() => frame.url(), { timeout: 10_000 }).toContain('/landed');
  expect(await openExternalCalls()).toEqual([]);
});

test('5. popups and target=_blank do nothing, from the embed and from a nested frame', async () => {
  const page = await launch();
  const origin = await appOrigin();
  await spyOpenExternal();
  const windowsBefore = await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

  await mount(page, 'gumply-embed-1', `https://ok.gumply.test:${fixtures.port}/?app=${encodeURIComponent(origin)}&port=${fixtures.port}`);
  const frame = await waitForFrame(page, 'gumply-embed-1');
  for (const id of ['#popup-files', '#popup-page', '#blank']) {
    await frame.locator(id).click();
    await page.waitForTimeout(300);
  }

  await mount(page, 'gumply-embed-2', `https://ok.gumply.test:${fixtures.port}/nested-popup?app=${encodeURIComponent(origin)}`);
  // The child has the same URL as gumply-embed-1 above: find it by its parent.
  const child = await waitForFrameWhere(
    page,
    'nested popup child frame',
    (f) => f.parentFrame()?.name() === 'gumply-embed-2' && f.url().startsWith(`https://ok.gumply.test:${fixtures.port}/?app=`),
  );
  expect(child.parentFrame()?.name(), 'the nested child, not gumply-embed-1').toBe('gumply-embed-2');
  for (const id of ['#popup-files', '#popup-page', '#blank']) {
    await child.locator(id).click();
    await page.waitForTimeout(200);
  }

  expect(await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(windowsBefore);
  expect(await openExternalCalls()).toEqual([]);
});

test('6. top.location cannot take the app away', async () => {
  const page = await launch();
  await mount(page, 'gumply-embed-1', `https://ok.gumply.test:${fixtures.port}/?port=${fixtures.port}`);
  const frame = await waitForFrame(page, 'gumply-embed-1');
  const before = page.url();
  await frame.locator('#top-nav').click().catch(() => undefined);
  await page.waitForTimeout(500);
  expect(page.url()).toBe(before);
});

test('7. a frame download is refused', async () => {
  const page = await launch();
  const downloads = join(scratch, 'downloads');
  mkdirSync(downloads, { recursive: true });
  await app!.evaluate(({ BrowserWindow }, dir) => {
    BrowserWindow.getAllWindows()[0]!.webContents.session.setDownloadPath(dir);
  }, downloads);
  await mount(page, 'gumply-embed-1', `https://ok.gumply.test:${fixtures.port}/?port=${fixtures.port}`);
  const frame = await waitForFrame(page, 'gumply-embed-1');
  await frame.locator('#download').click();
  await page.waitForTimeout(800);
  expect(readdirSync(downloads)).toEqual([]);
});

test('8. permissions: camera/location denied, fullscreen allowed for the embed', async () => {
  const page = await launch();
  await mount(page, 'gumply-embed-1', `https://ok.gumply.test:${fixtures.port}/`);
  const frame = await waitForFrame(page, 'gumply-embed-1');
  const result = await frame.evaluate(async () => {
    const out: Record<string, unknown> = {};
    out.camera = (await navigator.permissions.query({ name: 'camera' as PermissionName })).state;
    out.geo = (await navigator.permissions.query({ name: 'geolocation' })).state;
    out.media = await navigator.mediaDevices.getUserMedia({ audio: true }).then(() => 'granted').catch((e: Error) => 'blocked:' + e.name);
    out.fullscreen = await document.documentElement.requestFullscreen().then(() => 'ok').catch((e: Error) => 'blocked:' + e.name);
    return out;
  });
  expect(result.camera).not.toBe('granted');
  expect(result.geo).not.toBe('granted');
  expect(result.media).toContain('blocked');
  expect(result.fullscreen).toBe('ok');
});

test('9. refused framing flips only the right embed, by token', async () => {
  const page = await launch();
  await spyOpenExternal();
  await installBridge(page);
  await mount(page, 'gumply-embed-1', `https://ok.gumply.test:${fixtures.port}/`);
  await mount(page, 'gumply-embed-2', `https://xfo.gumply.test:${fixtures.port}/`);
  await mount(page, 'gumply-embed-3', `https://fa.gumply.test:${fixtures.port}/`);
  await mount(page, 'gumply-embed-4', `https://redir.gumply.test:${fixtures.port}/`);

  await expect
    .poll(async () => (await events(page)).filter((e) => e.type === 'failed').map((e) => e.token).sort(), { timeout: 15_000 })
    .toEqual(['gumply-embed-2', 'gumply-embed-3', 'gumply-embed-4']);
  expect((await events(page)).filter((e) => e.type === 'failed').every((e) => e.kind === 'refused')).toBe(true);
  expect(await openExternalCalls()).toEqual([]);
});

test('10. an unresolvable host shows the failed card and never queries real DNS', async () => {
  const page = await launch();
  await installBridge(page);
  await recordMainFailures();
  // `nx.gumply.test` is mapped to ~NOTFOUND by the test resolver rule.
  await mount(page, 'gumply-embed-1', `https://nx.gumply.test:${fixtures.port}/`);
  await expect
    .poll(async () => (await events(page)).filter((e) => e.type === 'failed' && e.token === 'gumply-embed-1'), { timeout: 15_000 })
    .toEqual([{ type: 'failed', token: 'gumply-embed-1', kind: 'network' }]);
  expect((await mainFailures()).some((f) => f.code === -105 && f.parentIsMain)).toBe(true);

  // Nothing listening on this port: connection refused (-102) is `network` too.
  const refusedPort = await closedPort();
  await mount(page, 'gumply-embed-2', `https://ok.gumply.test:${refusedPort}/`);
  await expect
    .poll(async () => (await events(page)).filter((e) => e.type === 'failed' && e.token === 'gumply-embed-2'), { timeout: 15_000 })
    .toEqual([{ type: 'failed', token: 'gumply-embed-2', kind: 'network' }]);
  expect((await mainFailures()).some((f) => f.code === -102 && f.parentIsMain)).toBe(true);
});

test('11. Esc leaves a focused embed frame', async () => {
  const page = await launch();
  await installBridge(page);
  await mount(page, 'gumply-embed-1', `https://ok.gumply.test:${fixtures.port}/input-embed`);
  const input = await waitForFrameWhere(page, 'nested input frame', (f) => f.url().includes('input.gumply.test'));
  await input.locator('#field').click();
  await expect(input.locator('#field')).toBeFocused();
  // Playwright's CDP keys bypass the browser-process input pipeline that
  // `before-input-event` observes; send the key the way Electron itself does.
  await app!.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents;
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  });
  await expect.poll(async () => (await events(page)).some((e) => e.type === 'leave' && e.token === 'gumply-embed-1')).toBe(true);

  // Focus inside a nested srcdoc frame too: walk up to the outer embed's token.
  await mount(page, 'gumply-embed-2', `https://ok.gumply.test:${fixtures.port}/nested-srcdoc`);
  await expect.poll(() => page.frames().some((f) => f.url() === 'about:srcdoc'), { timeout: 10_000 }).toBe(true);
  const srcdoc = page.frames().find((f) => f.url() === 'about:srcdoc')!;
  await srcdoc.locator('#srcdoc-field').click();
  await expect(srcdoc.locator('#srcdoc-field')).toBeFocused();
  await app!.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents;
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  });
  await expect.poll(async () => (await events(page)).some((e) => e.type === 'leave' && e.token === 'gumply-embed-2')).toBe(true);
});

test('S5. the app main frame keeps Copy link, Copy image and context-menu Paste', async () => {
  const page = await launch();

  // Copy link / Copy image: the web context menu writes through
  // navigator.clipboard (clipboard-sanitized-write, main frame only).
  await page.evaluate(async () => {
    await navigator.clipboard.writeText('WRITTEN-BY-THE-APP');
    const canvas = document.createElement('canvas');
    canvas.width = 4;
    canvas.height = 4;
    canvas.getContext('2d')!.fillRect(0, 0, 4, 4);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob! })]);
  });

  // 1.0.1's #vwvxk35x allows clipboard reads for the app's own main frame, so
  // the context-menu Paste (navigator.clipboard.readText) inserts again.
  await page.evaluate(() => navigator.clipboard.writeText('PASTED-FROM-MENU'));
  const editor = page.getByTestId('editor-content');
  await editor.getByText('Gumply is a quiet place', { exact: false }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await editor.click({ button: 'right' });
  await page.getByTestId('context-paste').click();
  await expect(editor.getByText('PASTED-FROM-MENU')).toBeVisible();
});

test('S6. an embed frame cannot read the clipboard (#vwvxk35x)', async () => {
  const page = await launch();
  const url = `https://ok.gumply.test:${fixtures.port}/clipboard`;
  await page.evaluate((src) => {
    const frame = document.createElement('iframe');
    // A direct child named `gumply-embed-<n>` is the editor's embed frame.
    frame.name = 'gumply-embed-1';
    frame.id = 'clipboard-embed';
    frame.src = src;
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    // The site may ask (permissions policy); main's handler must still deny it.
    frame.setAttribute('allow', 'clipboard-read');
    frame.setAttribute('referrerpolicy', 'strict-origin');
    frame.style.cssText = 'width:600px;height:300px;display:block';
    document.body.appendChild(frame);
  }, url);

  await expect.poll(() => page.frames().some((candidate) => candidate.url() === url), { timeout: 15_000 }).toBe(true);
  const frame = page.frames().find((candidate) => candidate.url() === url)!;
  await frame.locator('#read').waitFor();
  // A real click: the frame has focus and a user gesture, yet readText is denied
  // because only the app's own main frame may read the clipboard.
  await frame.locator('#read').click();
  await expect(frame.locator('#result')).toHaveText(/^denied:/);
});


test('13. a website page: fills the area, cards, Esc, switch-off, relaunch, bytes', async () => {
  mkdirSync(vault, { recursive: true });
  const site = join(vault, 'Site.md');
  const blocked = join(vault, 'Blocked.md');
  writeFileSync(site, `---\ngumply-web: https://ok.gumply.test:${fixtures.port}/\n---\nNotes body.\n`);
  writeFileSync(blocked, `---\ngumply-web: https://xfo.gumply.test:${fixtures.port}/\n---\nBlocked body.\n`);

  const page = await launch();
  await page.getByTestId('page-item-Site').click();
  const website = page.getByTestId('website-page');
  await expect(website).toBeVisible();
  const frame = website.locator('iframe');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  await expect(frame).toHaveAttribute('name', /^gumply-embed-\d+$/);
  await expect(page.frameLocator('.website-page iframe').locator('h1')).toHaveText('ok.gumply.test');

  // It fills the page area (roughly the pane below the bar).
  const pane = (await page.getByTestId('editor').boundingBox())!;
  const box = (await frame.boundingBox())!;
  expect(box.width).toBeGreaterThan(pane.width - 120);
  expect(box.height).toBeGreaterThan(200);

  const before = readFileSync(site, 'utf8');

  // Esc from inside the frame leaves it: focus is back in the page's bar.
  await page.frameLocator('.website-page iframe').locator('h1').click();
  await app!.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents;
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  });
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('.website-page-bar') !== null)).toBe(true);

  // Refused framing shows the card.
  await page.getByTestId('page-item-Blocked').click();
  await expect(page.getByTestId('website-page-card')).toContainText("can't be shown");

  // With the embeds switch off, the fixture server gets no request.
  await page.getByTestId('page-item-Site').click();
  // The fixture counts a request when it arrives. Sample only once the Site frame shows its
  // page, so its own load is already counted (#rb3dhmh8).
  await expect(page.frameLocator('.website-page iframe').locator('h1')).toHaveText('ok.gumply.test');
  const requestsBefore = fixtures.requests;
  await page.evaluate(() => {
    localStorage.setItem('gumply:webEmbeds', 'off');
    window.dispatchEvent(new Event('gumply:web-embeds'));
  });
  await page.getByTestId('page-item-Blocked').click();
  await page.getByTestId('page-item-Site').click();
  await expect(page.getByTestId('website-page-card')).toBeVisible();
  await page.waitForTimeout(700);
  expect(fixtures.requests).toBe(requestsBefore);

  await page.evaluate(() => {
    localStorage.setItem('gumply:webEmbeds', 'on');
    window.dispatchEvent(new Event('gumply:web-embeds'));
  });
  await expect(page.frameLocator('.website-page iframe').locator('h1')).toHaveText('ok.gumply.test');

  // Website -> Notes; the file's bytes are unchanged by the switch.
  await page.getByTestId('website-page-mode-notes').click();
  await expect(page.getByTestId('editor-content')).toBeVisible();
  expect(readFileSync(site, 'utf8')).toBe(before);

  // The switch survives a relaunch.
  await app!.close();
  app = null;
  const again = await launch();
  await again.getByTestId('page-item-Site').click();
  await expect(again.getByTestId('editor-content')).toBeVisible();
  await expect(again.getByTestId('website-page')).toHaveCount(0);
  expect(readFileSync(site, 'utf8')).toBe(before);
});
