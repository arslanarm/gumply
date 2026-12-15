import { closeApp, removeScratch, teardownStep } from './support/teardown';
import { scratchRoot } from '../../../test-support/scratch-dir';
/**
 * C5: two real desktop instances link a new device by approval, against the real
 * sync API (PGlite) and the issuer double. Run only via `npm run desktop:test`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  scratch = mkdtempSync(join(scratchRoot, "gumply-sync-link-e2e-"));
  issuer = await startTestIssuer();
  server = await startTestSyncServer();
  accountId = server.accountId;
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

async function launch(name: string): Promise<{ app: ElectronApplication; window: Page; userData: string }> {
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
  return { app, window, userData };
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

test("two desktop instances link the new device by typing the code", async () => {
  test.setTimeout(180_000);
  const a = await launch("a");
  await signIn(a.app);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await a.window.locator(".sync-dialog .icon-button").click();

  const b = await launch("b");
  await signIn(b.app);
  await openSync(b.window);
  // A device without keys is offered the approval flow.
  await b.window.getByTestId("sync-add-device-approve").click();
  await expect(b.window.getByTestId("device-link-dialog")).toBeVisible();

  await new Promise((resolve) => setTimeout(resolve, 1500));


  // A learns of the request through the relay and opens the approval prompt.
  await expect(a.window.getByTestId("device-link-dialog")).toBeVisible({ timeout: 20_000 });
  await a.window.getByTestId("device-link-approve").click();

  // B shows the digits; the person types them on A.
  await expect(b.window.getByTestId("device-link-code")).toBeVisible({ timeout: 20_000 });
  const code = (await b.window.getByTestId("device-link-code").textContent()) ?? "";
  await expect(a.window.getByTestId("device-link-code-input")).toBeVisible({ timeout: 20_000 });
  await a.window.getByTestId("device-link-code-input").fill(code.trim());
  await a.window.locator(".device-link-dialog button[type=submit]").click();

  await expect(b.window.getByTestId("device-link-result")).toContainText("Device added", { timeout: 20_000 });
  await expect(a.window.getByTestId("device-link-result")).toContainText("Device added", { timeout: 20_000 });

  // B is now set up: its sealed key envelope exists and it has a real account key.
  expect(existsSync(join(b.userData, "sync-keys.json"))).toBe(true);
  await b.window.getByTestId("device-link-dialog").getByRole("button", { name: /close/i }).click();
  await openSync(b.window);
  await expect(b.window.locator('[data-testid^="sync-device-"]')).toHaveCount(2);
  expect(accountId).toBeTruthy();
});

/** Types the code shown on the new device into the working one, then checks that the new device is set up. */
async function approveAndFinish(a: Page, b: Page): Promise<void> {
  await a.getByTestId("device-link-approve").click();
  await expect(b.getByTestId("device-link-code")).toBeVisible({ timeout: 20_000 });
  const code = (await b.getByTestId("device-link-code").textContent()) ?? "";
  await expect(a.getByTestId("device-link-code-input")).toBeVisible({ timeout: 20_000 });
  await a.getByTestId("device-link-code-input").fill(code.trim());
  await a.locator(".device-link-dialog button[type=submit]").click();
  await expect(b.getByTestId("device-link-result")).toContainText("Device added", { timeout: 20_000 });
  await expect(a.getByTestId("device-link-result")).toContainText("Device added", { timeout: 20_000 });
  await b.getByTestId("device-link-dialog").getByRole("button", { name: /close/i }).click();
  await openSync(b);
  await expect(b.locator('[data-testid^="sync-device-"]')).toHaveCount(2);
}

test("#d9kt7e22: \"Add a device…\" on a working device waits for the new one, then approves it", async () => {
  test.setTimeout(180_000);
  const a = await launch("a");
  await signIn(a.app);
  await openSync(a.window);
  await setupFirstDevice(a.window);

  // Started on the working device, before the new one has asked for anything.
  await a.window.getByTestId("sync-add-device").click();
  const dialog = a.window.getByTestId("device-link-dialog");
  await expect(dialog).toContainText("On the new device, open Gumply");
  await expect(a.window.getByTestId("device-link-approve")).toHaveCount(0);

  const b = await launch("b");
  await signIn(b.app);
  await openSync(b.window);
  await b.window.getByTestId("sync-add-device-approve").click();

  // The same window turns into the approval prompt.
  await expect(dialog).toContainText("A new device wants your keys", { timeout: 20_000 });
  await approveAndFinish(a.window, b.window);
});

test("#d9kt7e22: \"Add a device…\" brings back a request whose prompt was closed", async () => {
  test.setTimeout(180_000);
  const a = await launch("a");
  await signIn(a.app);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await a.window.locator(".sync-dialog .icon-button").click();

  const b = await launch("b");
  await signIn(b.app);
  await openSync(b.window);
  await b.window.getByTestId("sync-add-device-approve").click();
  const dialog = a.window.getByTestId("device-link-dialog");
  await expect(dialog).toContainText("A new device wants your keys", { timeout: 20_000 });
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toHaveCount(0);

  await openSync(a.window);
  await a.window.getByTestId("sync-add-device").click();
  await expect(dialog).toContainText("A new device wants your keys");
  await approveAndFinish(a.window, b.window);
});
