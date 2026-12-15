import { closeApp, removeScratch, saveFailureState, teardownStep } from './support/teardown';
import { scratchRoot } from '../../../test-support/scratch-dir';
/**
 * U-E2E: two real desktop instances sync one vault, edit, and brake, against
 * the open test server and the issuer double. Run via `npm run desktop:test`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { startTestSyncServer, type TestSyncServer } from "../../../packages/sync-test-server/src/index.js";
import { DESKTOP_CLIENT_ID, startTestIssuer, type TestIssuer } from "./support/oidc-issuer";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const SESSION_VARS = new Set([
  "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "DESKTOP_SESSION", "KDE_FULL_SESSION",
  "KDE_SESSION_VERSION", "GNOME_DESKTOP_SESSION_ID", "GDK_BACKEND", "QT_QPA_PLATFORM", "SESSION_MANAGER",
]);

test.skip(
  process.platform === "linux" && (process.env.GUMPLY_DESKTOP_HEADLESS !== "1" || !process.env.GUMPLY_TEST_DBUS),
  "Run via `npm run desktop:test` (virtual display + private D-Bus); refusing to touch the real desktop session.",
);

let scratch: string;
let issuer: TestIssuer | null = null;
let server: TestSyncServer | null = null;
let syncApiUrl = "";
let accountId = "";
const apps: ElectronApplication[] = [];

test.beforeEach(async () => {
  scratch = mkdtempSync(join(scratchRoot, "gumply-sync-two-devices-e2e-"));
  issuer = await startTestIssuer();
  server = await startTestSyncServer();
  accountId = server.accountId;
  syncApiUrl = server.baseUrl;
});

test.afterEach(async ({}, testInfo) => {
  // #dnxgv4cb: every step is bounded and logged, and the tree goes even when a close hangs.
  try {
    while (apps.length > 0) await closeApp(apps.pop()!, `app ${apps.length + 1}`);
    saveFailureState(scratch, testInfo);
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
    if (value !== undefined && !key.startsWith("XDG_") && !SESSION_VARS.has(key)) base[key] = value;
  }
  const home = join(scratch, name, "home");
  const dirs = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_RUNTIME_DIR: join(scratch, name, "runtime"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.env.GUMPLY_TEST_DBUS) base.DBUS_SESSION_BUS_ADDRESS = process.env.GUMPLY_TEST_DBUS;
  return { ...base, ...dirs };
}

async function launch(name: string): Promise<{ app: ElectronApplication; window: Page; userData: string; vault: string }> {
  const userData = join(scratch, name, "user-data");
  const vault = join(scratch, name, "vault");
  mkdirSync(userData, { recursive: true });
  const app = await electron.launch({
    args: ["--ozone-platform=x11", appDir],
    env: {
      ...isolatedEnv(name),
      GUMPLY_DESKTOP_USER_DATA: userData,
      GUMPLY_DESKTOP_VAULT: vault,
      GUMPLY_DESKTOP_PORT: "0",
      GUMPLY_SPELLCHECK_DICTIONARY_URL: "http://127.0.0.1:9/",
      GUMPLY_SYNC_DEV: "1",
      GUMPLY_SYNC_ISSUER: issuer!.issuer,
      GUMPLY_SYNC_CLIENT_ID: DESKTOP_CLIENT_ID,
      GUMPLY_SYNC_API_URL: syncApiUrl,
      GUMPLY_SYNC_RESOURCE: "https://sync-api.test",
      GUMPLY_SYNC_PASSWORD_STORE: "basic",
    },
  });
  apps.push(app);
  const window = await app.firstWindow({ timeout: 60_000 });
  await window.waitForLoadState("domcontentloaded");
  return { app, window, userData, vault };
}

class Cookies {
  private readonly jar = new Map<string, string>();
  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await fetch(input, { ...init, headers, redirect: "manual" });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair.indexOf("=");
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
    const location = response.headers.get("location");
    if (!location) throw new Error(`interaction step ${step}: no redirect`);
    const next = new URL(location, issuerUrl);
    if (next.origin !== origin) return next;
    const uid = next.pathname.match(/^\/interaction\/([^/]+)/)?.[1];
    if (!uid) throw new Error(`unexpected ${next.pathname}`);
    const page = await (await cookies.fetch(next)).text();
    const prompt = page.includes('value="login"') ? "login" : "consent";
    const body = prompt === "login" ? `prompt=login&login=${encodeURIComponent(account)}` : "prompt=consent";
    const submitted = await cookies.fetch(next, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    const redirect = submitted.headers.get("location");
    if (!redirect) throw new Error(`${prompt} gave no redirect`);
    current = new URL(redirect, issuerUrl);
  }
  throw new Error("too many interaction steps");
}

async function signIn(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ shell }) => {
    const g = globalThis as { __syncOpened?: string | null };
    g.__syncOpened = null;
    (shell as unknown as { openExternal: (url: string) => Promise<void> }).openExternal = async (url: string) => {
      g.__syncOpened = url;
    };
  });
  const pending = app.evaluate(async () => {
    const sync = (globalThis as { __gumplySync?: { signIn(): Promise<unknown> } }).__gumplySync;
    if (!sync) throw new Error("sync auth was not enabled");
    return sync.signIn();
  });
  await expect.poll(() => app.evaluate(() => (globalThis as { __syncOpened?: string | null }).__syncOpened ?? null), { timeout: 20_000 }).not.toBeNull();
  const authorize = await app.evaluate(() => (globalThis as { __syncOpened?: string | null }).__syncOpened as string);
  const callback = await completeLogin(issuer!.issuer, authorize, "account-ada");
  await fetch(callback);
  await expect(pending).resolves.toEqual({ signedIn: true, accountId: "account-ada" });
}

async function openSync(window: Page): Promise<void> {
  await window.getByTestId("settings-button").click();
  await window.getByTestId("settings-sync").click();
  await expect(window.getByTestId("sync-dialog")).toBeVisible();
}

/** Vault settings for the open vault; Account, if it is open, is closed first. */
async function openVault(window: Page): Promise<void> {
  if (await window.getByTestId("vault-settings").isVisible().catch(() => false)) return;
  if (await window.getByTestId("sync-dialog").isVisible().catch(() => false)) await window.locator(".sync-dialog .icon-button").click();
  await window.getByTestId("sync-status").click();
  await expect(window.getByTestId("vault-settings")).toBeVisible();
}

async function setupFirstDevice(window: Page): Promise<void> {
  await window.getByTestId("sync-setup").click();
  await expect(window.getByTestId("sync-recovery")).toBeVisible();
  const words: string[] = [];
  for (let index = 0; index < 12; index += 1) {
    words.push(((await window.getByTestId(`sync-word-${index}`).textContent()) ?? "").replace(/^\d+/, "").trim());
  }
  const hint = await window.getByTestId("sync-recovery").locator(".mcp-note").filter({ hasText: "Type word" }).innerText();
  const numbers = [...hint.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
  await window.getByTestId("sync-confirm-0").fill(words[numbers[0]! - 1]!);
  await window.getByTestId("sync-confirm-1").fill(words[numbers[1]! - 1]!);
  await window.getByTestId("sync-confirm").click();
  await expect(window.getByTestId("sync-recovery")).toHaveCount(0);
}

async function resetVault(window: Page): Promise<void> {
  await window.evaluate(async () => {
    const pages = (await (await fetch("/api/pages")).json()) as Array<{ id: string }>;
    for (const page of pages) await fetch(`/api/pages/${encodeURIComponent(page.id)}`, { method: "DELETE" });
    await fetch("/api/trash", { method: "DELETE" });
  });
}

async function turnOn(window: Page): Promise<void> {
  await openVault(window);
  await window.getByTestId("sync-vault-start").click();
  await window.getByTestId("sync-vault-new").click();
  await expect(window.getByTestId("sync-vault-progress")).toHaveCount(0, { timeout: 30_000 });
}

async function linkFolder(window: Page): Promise<void> {
  await openVault(window);
  await window.getByTestId("sync-vault-start").click();
  await window.getByTestId("sync-vault-link").click();
  const row = window.getByTestId(/^sync-vault-[0-9a-f-]{36}$/).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.click();
  await expect(window.getByTestId("sync-vault-preview")).toBeVisible();
  await window.getByTestId("sync-vault-continue").click();
  await expect(window.getByTestId("sync-vault-preview")).toHaveCount(0, { timeout: 30_000 });
}

async function createPages(window: Page, count: number, prefix: string): Promise<string[]> {
  return window.evaluate(async ({ n, prefix }) => {
    const ids: string[] = [];
    for (let index = 0; index < n; index += 1) {
      const response = await fetch("/api/pages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: `${prefix} ${index}` }),
      });
      const page = (await response.json()) as { id: string };
      ids.push(page.id);
    }
    return ids;
  }, { n: count, prefix });
}

async function titles(window: Page, path: string): Promise<string[]> {
  return window.evaluate(async (path) => {
    const items = (await (await fetch(path)).json()) as Array<{ title: string; children?: Array<{ title: string }> }>;
    const all: string[] = [];
    for (const item of items) {
      all.push(item.title);
      for (const child of item.children ?? []) all.push(child.title);
    }
    return all;
  }, path);
}



async function dismissDialogs(window: Page): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await window.locator(".sync-dialog").first().isVisible().catch(() => false)) {
      await window.locator(".sync-dialog .icon-button").first().click({ force: true }).catch(() => undefined);
    }
    if (await window.getByTestId("device-link-dialog").isVisible().catch(() => false)) {
      await window.getByTestId("device-link-dialog").getByRole("button", { name: /close/i }).first().click({ force: true }).catch(() => undefined);
    }
    await window.keyboard.press("Escape").catch(() => undefined);
    await window.waitForTimeout(150);
  }
}

async function openPage(window: Page, title: string): Promise<void> {
  await dismissDialogs(window);
  await window.getByTestId("sidebar").waitFor({ state: "visible", timeout: 30_000 });
  const row = window.getByText(title, { exact: false }).first();
  await row.click();
  const body = window.getByTestId("editor").locator(".ProseMirror");
  await expect(body).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
}

/**
 * Opens a page that goes live, and waits until its live start is over: the page is in the room, so
 * what is typed next reaches the other device at once.
 */
async function openLive(window: Page, title: string): Promise<void> {
  await window.evaluate((id) => {
    const seen = window as unknown as { __liveActive?: Set<string> };
    const ready = (seen.__liveActive ??= new Set());
    ready.delete(id);
    window.addEventListener("gumply:live-page-state", (event) => {
      const detail = (event as CustomEvent<{ pageId?: string; active?: boolean }>).detail;
      if (detail?.pageId === id && detail.active) ready.add(id);
    });
  }, title);
  await openPage(window, title);
  await expect.poll(() => window.evaluate((id) => (window as unknown as { __liveActive: Set<string> }).__liveActive.has(id), title), { timeout: 30_000 }).toBe(true);
  await expect(window.getByTestId("editor").locator(".ProseMirror")).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
}

async function typeInto(window: Page, text: string): Promise<void> {
  const body = window.getByTestId("editor").locator(".ProseMirror");
  await body.click();
  await window.keyboard.press("Control+End");
  await window.keyboard.type(text, { delay: 10 });
}

async function openSecondDevice(a: { app: ElectronApplication; window: Page }, name: string, vault: string) {
  const b = await launch(name);
  await signIn(b.app);
  await openSync(b.window);
  await b.window.getByTestId("sync-add-device-approve").click();
  await expect(b.window.getByTestId("device-link-dialog")).toBeVisible();
  await expect(a.window.getByTestId("device-link-dialog")).toBeVisible({ timeout: 20_000 });
  await a.window.getByTestId("device-link-approve").click();
  await expect(b.window.getByTestId("device-link-code")).toBeVisible({ timeout: 20_000 });
  const code = (await b.window.getByTestId("device-link-code").textContent()) ?? "";
  await a.window.getByTestId("device-link-code-input").fill(code.trim());
  await a.window.locator(".device-link-dialog button[type=submit]").click();
  await expect(b.window.getByTestId("device-link-result")).toContainText("Device added", { timeout: 20_000 });
  await expect(a.window.getByTestId("device-link-result")).toContainText("Device added", { timeout: 20_000 });
  await b.window.getByTestId("device-link-dialog").getByRole("button", { name: /close/i }).click();
  await openSync(b.window);
  await linkFolder(b.window);
  await b.window.locator(".sync-dialog .icon-button").click();
  return b;
}

function noteByPrefix(vault: string, prefix: string): string | null {
  for (const name of readdirSync(vault)) {
    if (name.startsWith(prefix) && name.endsWith(".md")) return readFileSync(join(vault, name), "utf8");
  }
  return null;
}

test("L-W2-4: A edits while B is dead; B rejoins and gets the edit", async () => {
  test.setTimeout(300_000);
  const a = await launch("a");
  await signIn(a.app);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await resetVault(a.window);
  rmSync(join(a.vault, ".gumply"), { recursive: true, force: true });
  await turnOn(a.window);
  await a.window.locator(".sync-dialog .icon-button").click();

  const PAGE = "Live page 0";
  const [pageId] = await createPages(a.window, 1, "Live page");
  await a.window.evaluate(async (id) => {
    await fetch(`/api/pages/${encodeURIComponent(id)}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "base\n" }),
    });
  }, pageId);
  await expect.poll(() => noteByPrefix(a.vault, PAGE) ?? "", { timeout: 30_000 }).toContain("base");

  const b = await openSecondDevice(a, "b", "");
  await expect.poll(() => noteByPrefix(b.vault, PAGE) ?? "", { timeout: 120_000 }).toContain("base");
  await openLive(a.window, PAGE);
  await openLive(b.window, PAGE);

  // B dies (app process exits); A keeps editing, and saves it.
  await b.app.close().catch(() => undefined);
  await typeInto(a.window, "edited-by-A");
  await expect.poll(() => noteByPrefix(a.vault, PAGE) ?? "", { timeout: 30_000 }).toContain("edited-by-A");

  // B relaunches with its existing session/vault and rejoins.
  const b2 = await launch("b");
  await openPage(b2.window, "Live page");
  await expect.poll(async () => {
    const editor = b2.window.getByTestId("editor").locator(".ProseMirror");
    return (await editor.innerText()).includes("edited-by-A");
  }, { timeout: 120_000 }).toBe(true);
  await expect.poll(() => noteByPrefix(a.vault, "Live page")?.includes("edited-by-A") ?? false, { timeout: 120_000 }).toBe(true);
  await expect.poll(() => noteByPrefix(b2.vault, "Live page")?.includes("edited-by-A") ?? false, { timeout: 120_000 }).toBe(true);
});

test("L-W2-1: an unsaved live edit survives a SIGKILL and reaches both files", async () => {
  test.setTimeout(300_000);
  const a = await launch("a");
  await signIn(a.app);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await resetVault(a.window);
  rmSync(join(a.vault, ".gumply"), { recursive: true, force: true });
  await turnOn(a.window);
  await a.window.locator(".sync-dialog .icon-button").click();

  const PAGE = "Crash page 0";
  const [pageId] = await createPages(a.window, 1, "Crash page");
  await a.window.evaluate(async (id) => {
    await fetch(`/api/pages/${encodeURIComponent(id)}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "base\n" }),
    });
  }, pageId);
  await expect.poll(() => noteByPrefix(a.vault, PAGE) ?? "", { timeout: 30_000 }).toContain("base");

  const b = await openSecondDevice(a, "b", "");
  await expect.poll(() => noteByPrefix(b.vault, PAGE) ?? "", { timeout: 120_000 }).toContain("base");
  await openLive(a.window, PAGE);
  await openLive(b.window, PAGE);

  // Take A offline so the edit stays in the outbox/`.ydoc` and never reaches the server.
  // The main-side seam is dev-gated; fail loudly if it is missing rather than silently no-op.
  await a.app.evaluate(() => {
    const drop = (globalThis as { __gumplyDropLiveSocket?: () => void }).__gumplyDropLiveSocket;
    if (typeof drop !== "function") throw new Error("__gumplyDropLiveSocket is missing");
    drop();
  });
  // Type and kill A immediately, before autosave/commit could write the file.
  await typeInto(a.window, "survives-kill");
  // Let the coalesced `.ydoc` (≤250 ms) and the outbox write; autosave is slower.
  await a.window.waitForTimeout(400);
  await a.app.evaluate(() => process.kill(process.pid, "SIGKILL")).catch(() => undefined);

  const a2 = await launch("a");
  await openPage(a2.window, "Crash page");
  for (const vault of [a2.vault, b.vault]) {
    await expect.poll(() => noteByPrefix(vault, "Crash page")?.includes("survives-kill") ?? false, { timeout: 120_000 }).toBe(true);
  }

});

test("Should 4: a close-end commit contains an edit typed just before leaving", async () => {
  test.setTimeout(300_000);
  const a = await launch("a");
  await signIn(a.app);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await resetVault(a.window);
  rmSync(join(a.vault, ".gumply"), { recursive: true, force: true });
  await turnOn(a.window);
  await a.window.locator(".sync-dialog .icon-button").click();

  const PAGE = "Close page 1";
  const pageIds = await createPages(a.window, 2, "Close page");
  const pageId = pageIds[1]!;
  await a.window.evaluate(async (id) => {
    await fetch(`/api/pages/${encodeURIComponent(id)}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "base\n" }),
    });
  }, pageId);
  await expect.poll(() => noteByPrefix(a.vault, PAGE) ?? "", { timeout: 30_000 }).toContain("base");
  const b = await openSecondDevice(a, "b", "");
  await openLive(a.window, PAGE);

  // Type and leave at once. B never opened the page, so this checks that the end commit's
  // text reaches B's file; it does not prove the main-side flush ordering (the unit test does).
  await typeInto(a.window, "typed-then-close");
  await dismissDialogs(a.window);
  await openPage(a.window, "Close page 0");
  await expect.poll(() => noteByPrefix(b.vault, "Close page 1")?.includes("typed-then-close") ?? false, { timeout: 120_000 }).toBe(true);
});
