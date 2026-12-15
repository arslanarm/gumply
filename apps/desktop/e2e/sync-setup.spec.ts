import { closeApp, removeScratch, teardownStep } from './support/teardown';
import { scratchRoot } from '../../../test-support/scratch-dir';
/**
 * C3: first-device setup in the real desktop app, against a real sync API
 * (PGlite) and the issuer double. Run only via `npm run desktop:test` and only
 * when TRIAL_RUNNING is absent.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { startTestSyncServer, type TestSyncServer } from "../../../packages/sync-test-server/src/index.js";
import { DESKTOP_CLIENT_ID, startTestIssuer, type TestIssuer } from "./support/oidc-issuer";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const SESSION_VARS = new Set([
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "DESKTOP_SESSION",
  "KDE_FULL_SESSION",
  "KDE_SESSION_VERSION",
  "GNOME_DESKTOP_SESSION_ID",
  "GDK_BACKEND",
  "QT_QPA_PLATFORM",
  "SESSION_MANAGER",
]);

test.skip(
  process.platform === "linux" && (process.env.GUMPLY_DESKTOP_HEADLESS !== "1" || !process.env.GUMPLY_TEST_DBUS),
  "Run via `npm run desktop:test` (virtual display + private D-Bus); refusing to touch the real desktop session.",
);

let scratch: string;
let vault: string;
let userData: string;
let app: ElectronApplication | null = null;
const others: ElectronApplication[] = [];
let issuer: TestIssuer | null = null;
let server: TestSyncServer | null = null;
let token = "";
let accountId = "";
let syncApiUrl = "";

test.beforeEach(async () => {
  scratch = mkdtempSync(join(scratchRoot, "gumply-sync-setup-e2e-"));
  vault = join(scratch, "vault");
  userData = join(scratch, "user-data");
  mkdirSync(userData, { recursive: true });

  issuer = await startTestIssuer();
  server = await startTestSyncServer();
  accountId = server.accountId;
  token = await issuer.issueIdToken("account-ada", DESKTOP_CLIENT_ID);
  syncApiUrl = server.baseUrl;
});

test.afterEach(async ({}, testInfo) => {
  // #dnxgv4cb: every step is bounded and logged, and the tree goes even when a close hangs.
  try {
    if (app) await closeApp(app, "app");
    app = null;
    while (others.length > 0) await closeApp(others.pop()!, `other ${others.length + 1}`);
    await teardownStep("server", () => server?.close());
    await teardownStep("issuer", () => issuer?.close());
  } finally {
    app = null;
    server = null;
    issuer = null;
    removeScratch(scratch, testInfo);
  }
});

function isolatedEnv(name = ""): Record<string, string> {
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

/** `name` launches another device, with its own home, app data and vault under the scratch folder. */
async function launch(name = ""): Promise<{ app: ElectronApplication; window: Page }> {
  const own = name ? { userData: join(scratch, name, "user-data"), vault: join(scratch, name, "vault") } : { userData, vault };
  if (name) mkdirSync(own.userData, { recursive: true });
  const launched = await electron.launch({
    args: ["--ozone-platform=x11", appDir],
    env: {
      ...isolatedEnv(name),
      GUMPLY_DESKTOP_USER_DATA: own.userData,
      GUMPLY_DESKTOP_VAULT: own.vault,
      GUMPLY_SPELLCHECK_DICTIONARY_URL: "http://127.0.0.1:9/",
      GUMPLY_SYNC_DEV: "1",
      GUMPLY_SYNC_ISSUER: issuer!.issuer,
      GUMPLY_SYNC_CLIENT_ID: DESKTOP_CLIENT_ID,
      GUMPLY_SYNC_API_URL: syncApiUrl,
      GUMPLY_SYNC_RESOURCE: "https://sync-api.test",
      GUMPLY_SYNC_PASSWORD_STORE: "basic",
    },
  });
  if (name) others.push(launched);
  else app = launched;
  const window = await launched.firstWindow({ timeout: 60_000 });
  await window.waitForLoadState("domcontentloaded");
  return { app: launched, window };
}

class Cookies {
  private readonly jar = new Map<string, string>();

  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0) headers.set("cookie", [...this.jar].map(([name, value]) => `${name}=${value}`).join("; "));
    const response = await fetch(input, { ...init, headers, redirect: "manual" });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq > 0) this.jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return response;
  }
}

async function completeBrowserLogin(issuerUrl: string, authorizeUrl: string, account: string): Promise<URL> {
  const cookies = new Cookies();
  const issuerOrigin = new URL(issuerUrl).origin;
  let current = new URL(authorizeUrl);
  for (let step = 0; step < 8; step += 1) {
    const response = await cookies.fetch(current);
    const location = response.headers.get("location");
    if (!location) throw new Error(`interaction step ${step}: no redirect`);
    const next = new URL(location, issuerUrl);
    if (next.origin !== issuerOrigin) return next;
    const uid = next.pathname.match(/^\/interaction\/([^/]+)/)?.[1];
    if (!uid) throw new Error(`interaction step ${step}: unexpected ${next.pathname}`);
    const page = await (await cookies.fetch(next)).text();
    const prompt = page.includes('value="login"') ? "login" : "consent";
    const body = prompt === "login" ? `prompt=login&login=${encodeURIComponent(account)}` : "prompt=consent";
    const submitted = await cookies.fetch(next, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    const redirect = submitted.headers.get("location");
    if (!redirect) throw new Error(`interaction step ${step}: ${prompt} gave no redirect`);
    current = new URL(redirect, issuerUrl);
  }
  throw new Error("too many interaction steps");
}

async function signIn(launched: ElectronApplication): Promise<void> {
  await launched.evaluate(({ shell }) => {
    const g = globalThis as { __syncOpened?: string | null };
    g.__syncOpened = null;
    (shell as unknown as { openExternal: (url: string) => Promise<void> }).openExternal = async (url: string) => {
      g.__syncOpened = url;
    };
  });
  const pending = launched.evaluate(async () => {
    const sync = (globalThis as { __gumplySync?: { signIn(): Promise<unknown> } }).__gumplySync;
    if (!sync) throw new Error("sync auth was not enabled");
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
  const callback = await completeBrowserLogin(issuer!.issuer, authorizeUrl, "account-ada");
  await fetch(callback);
  await expect(pending).resolves.toEqual({ signedIn: true, accountId: "account-ada" });
}

async function openSync(window: Page): Promise<void> {
  await window.getByTestId("settings-button").click();
  await window.getByTestId("settings-sync").click();
  await expect(window.getByTestId("sync-dialog")).toBeVisible();
}

test("sets up the first device, shows the words once, lists and revokes a device, and survives a restart", async () => {
  const first = await launch();
  await signIn(first.app);
  await openSync(first.window);
  await first.window.getByTestId("sync-setup").click();
  await expect(first.window.getByTestId("sync-recovery")).toBeVisible();

  const words: string[] = [];
  for (let index = 0; index < 12; index += 1) {
    const text = (await first.window.getByTestId(`sync-word-${index}`).textContent()) ?? "";
    words.push(text.replace(/^\d+/, "").trim());
  }
  expect(words).toHaveLength(12);

  const hint = await first.window.getByTestId("sync-recovery").locator(".mcp-note").filter({ hasText: "Type word" }).innerText();
  const numbers = [...hint.matchAll(/#(\d+)/g)].map((match) => Number(match[1]));
  expect(numbers).toHaveLength(2);
  await first.window.getByTestId("sync-confirm-0").fill(words[numbers[0]! - 1]!);
  await first.window.getByTestId("sync-confirm-1").fill(words[numbers[1]! - 1]!);
  await first.window.getByTestId("sync-confirm").click();
  await expect(first.window.getByTestId("sync-recovery")).toHaveCount(0);
  await expect(first.window.locator('[data-testid^="sync-device-"]')).toHaveCount(1);
  await expect(first.window.locator('[data-testid^="sync-device-"]')).toContainText("this device");

  // Nothing wrote the words; the key envelope must decrypt with safeStorage.
  const keysFile = join(userData, "sync-keys.json");
  expect(existsSync(keysFile)).toBe(true);
  const raw = readFileSync(keysFile, "utf8");
  expect(raw).not.toContain(words.join(" "));
  const envelope = JSON.parse(raw) as { version: number; data: string };
  const material = JSON.parse(
    await first.app.evaluate(({ safeStorage }, data) => safeStorage.decryptString(Buffer.from(data, "base64")), envelope.data),
  ) as { accountId: string; deviceId: string; accountPublicKey: string; accountPrivatePkcs8: string };
  expect(material.accountId).toBe(accountId);
  expect(material.deviceId).toBeTruthy();
  expect(material.accountPublicKey).toBeTruthy();
  expect(material.accountPrivatePkcs8).toBeTruthy();

  // A second device on the server (the test has a real access token for it).
  const other = await fetch(`${syncApiUrl}/api/devices`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      name: "Second device",
      publicKey: Buffer.alloc(32, 4).toString("base64"),
      authPublicKey: Buffer.alloc(32, 5).toString("base64"),
    }),
  });
  expect(other.status).toBe(201);

  await first.window.locator(".sync-dialog .icon-button").click();
  await openSync(first.window);
  await expect(first.window.locator('[data-testid^="sync-device-"]')).toHaveCount(2);
  const second = first.window.locator('[data-testid^="sync-device-"]').filter({ hasNotText: "this device" });
  await second.locator("button").click();
  // It asks first (#e38iyzkh).
  await expect(first.window.getByTestId("sync-revoke-confirm")).toContainText("Second device will stop syncing all your vaults.");
  await expect(first.window.locator('[data-testid^="sync-device-"]')).toHaveCount(2);
  await first.window.getByTestId("sync-revoke-confirm-confirm").click();
  await expect(first.window.locator('[data-testid^="sync-device-"]')).toHaveCount(1);
  await first.window.locator(".sync-dialog .icon-button").click();
  await first.app.close();
  app = null;

  // Restart: the same userData, the device still established, keys from safeStorage.
  const restarted = await launch();
  await expect
    .poll(() => restarted.app.evaluate(() => (globalThis as { __gumplySync?: { status(): Promise<{ signedIn: boolean }> } }).__gumplySync!.status()))
    .toMatchObject({ signedIn: true });
  await openSync(restarted.window);
  await expect(restarted.window.locator('[data-testid^="sync-device-"]')).toHaveCount(1);
  await expect(restarted.window.locator('[data-testid^="sync-device-"]')).toContainText("this device");
  expect(accountId).toBeTruthy();
});

/** The 12 words on screen, and the two numbers the check asks for. */
async function shownWords(window: Page, section: string): Promise<{ words: string[]; numbers: number[] }> {
  const words: string[] = [];
  for (let index = 0; index < 12; index += 1) words.push(((await window.getByTestId(`sync-word-${index}`).textContent()) ?? "").replace(/^\d+/, "").trim());
  const hint = await window.getByTestId(section).locator(".mcp-note").filter({ hasText: "Type word" }).innerText();
  return { words, numbers: [...hint.matchAll(/#(\d+)/g)].map((match) => Number(match[1])) };
}

async function check(window: Page, { words, numbers }: { words: string[]; numbers: number[] }): Promise<void> {
  await window.getByTestId("sync-confirm-0").fill(words[numbers[0]! - 1]!);
  await window.getByTestId("sync-confirm-1").fill(words[numbers[1]! - 1]!);
  await window.getByTestId("sync-confirm").click();
}

test("#4zy8whbt: a second computer is added with the recovery key, and a new key replaces it after the check", async () => {
  test.setTimeout(180_000);
  const first = await launch();
  await signIn(first.app);
  await openSync(first.window);
  await first.window.getByTestId("sync-setup").click();
  const shown = await shownWords(first.window, "sync-recovery");
  await check(first.window, shown);
  await expect(first.window.locator('[data-testid^="sync-device-"]')).toHaveCount(1);
  await first.app.close();
  app = null;
  const recoveryBlob = () => Buffer.from(server!.accountKeys(accountId).find((row) => row.kind === "recovery")!.wrappedKey!).toString("base64");
  const firstBlob = recoveryBlob();

  // The second computer is told to use the key: no Set up button that would only be refused.
  const second = await launch("second");
  await signIn(second.app);
  await openSync(second.window);
  await expect(second.window.getByTestId("sync-recover")).toBeVisible();
  await expect(second.window.getByTestId("sync-setup")).toHaveCount(0);

  // Wrong words: a plain error, and nothing registered or saved.
  const input = second.window.getByTestId("sync-recover-input");
  await input.fill([...shown.words.slice(0, 11), "notaword"].join(" "));
  await second.window.getByTestId("sync-recover-use").click();
  await expect(second.window.getByTestId("sync-error")).toContainText("aren't recovery key words");
  await input.fill(shown.words.slice(0, 11).join(" "));
  await second.window.getByTestId("sync-recover-use").click();
  await expect(second.window.getByTestId("sync-error")).toContainText("all 12 words");
  expect(server!.devices(accountId)).toHaveLength(1);
  expect(existsSync(join(scratch, "second", "user-data", "sync-keys.json"))).toBe(false);

  // The right words, typed loosely: this computer is set up with the account's key.
  await input.fill(`  ${shown.words.slice(0, 6).join(" ").toUpperCase()}\n${shown.words.slice(6).join("  ")} `);
  await second.window.getByTestId("sync-recover-use").click();
  await expect(second.window.getByTestId("sync-recover")).toHaveCount(0);
  await expect(second.window.locator('[data-testid^="sync-device-"]')).toHaveCount(2);
  await expect(second.window.locator('[data-testid^="sync-device-"]').filter({ hasText: "this device" })).toHaveCount(1);
  expect(server!.devices(accountId).every((row) => row.establishedAt !== null)).toBe(true);

  // A new key: it asks first, and the old one works until the check passes.
  await second.window.getByTestId("sync-new-recovery-start").click();
  await expect(second.window.getByTestId("sync-new-recovery-ask")).toContainText("Anyone who sees the new words can read all your vaults");
  await second.window.getByTestId("sync-new-recovery-ask-confirm").click();
  const fresh = await shownWords(second.window, "sync-new-recovery");
  expect(fresh.words.join(" ")).not.toBe(shown.words.join(" "));
  await second.window.getByTestId("sync-new-recovery-cancel").click();
  expect(recoveryBlob()).toBe(firstBlob);
  await second.window.getByTestId("sync-new-recovery-start").click();
  await second.window.getByTestId("sync-new-recovery-ask-confirm").click();
  const replacing = await shownWords(second.window, "sync-new-recovery");
  await check(second.window, replacing);
  await expect(second.window.getByTestId("sync-new-recovery-done")).toBeVisible();
  expect(recoveryBlob()).not.toBe(firstBlob);

  // No word was written anywhere on disk: not in the keys file, not in the log.
  await second.app.close();
  for (const file of [join(scratch, "second", "user-data", "sync-keys.json"), join(scratch, "second", "user-data", "logs", "main.log")]) {
    const text = readFileSync(file, "utf8").toLowerCase();
    // Single words can be ordinary log words ("window", "server"); two in a row from a key can't.
    for (const words of [shown.words, fresh.words, replacing.words]) {
      for (let index = 0; index < 11; index += 1) expect(text).not.toContain(`${words[index]} ${words[index + 1]}`);
    }
  }
});
