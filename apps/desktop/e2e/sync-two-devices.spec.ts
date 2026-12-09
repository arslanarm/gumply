import { removeScratch } from './support/teardown';
/**
 * C5: two real desktop instances link a new device by approval, against the real
 * sync API (PGlite) and the issuer double. Run only via `npm run desktop:test`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createTokenVerifier } from "../../sync-api/src/auth.js";
import { createDevicesRepository } from "../../sync-api/src/devices.js";
import { createKeysRepository } from "../../sync-api/src/keys.js";
import { createLinksRepository } from "../../sync-api/src/links.js";
import { createLogger } from "../../sync-api/src/logger.js";
import { migrate } from "../../sync-api/src/migrate.js";
import { startSyncApi } from "../../sync-api/src/start.js";
import { createVaultsRepository } from "../../sync-api/src/vaults.js";
import { DESKTOP_CLIENT_ID, startTestIssuer, type TestIssuer } from "../../sync-api/test/support/oidc-issuer";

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
let db: PGlite | null = null;
let syncApi: Awaited<ReturnType<typeof startSyncApi>> | null = null;
let syncApiUrl = "";
let accountId = "";
const apps: ElectronApplication[] = [];

test.beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), "gumply-sync-link-e2e-"));
  db = new PGlite();
  await migrate(db);
  issuer = await startTestIssuer();
  const { rows } = await db.query<{ id: string }>(
    "insert into accounts (oidc_issuer, oidc_subject) values ($1, $2) returning id",
    [issuer.issuer, "account-ada"],
  );
  accountId = rows[0]!.id;
  const logger = createLogger({ level: "error", sink: () => undefined });
  const links = createLinksRepository({ db });
  syncApi = await startSyncApi({
    config: { env: "test", host: "127.0.0.1", port: 0, databaseUrl: null, logLevel: "error", oidc: null },
    deps: {
      logger,
      auth: {
        logger,
        verify: createTokenVerifier({ issuer: issuer.issuer, audience: DESKTOP_CLIENT_ID, jwksUri: issuer.jwksUri }),
        resolveAccount: async () => ({ id: accountId }),
      },
      isAllowlisted: async () => true,
      devices: createDevicesRepository({ db }),
      keys: createKeysRepository({ db }),
      vaults: createVaultsRepository(db),
      links,
    },
  });
  syncApiUrl = `http://${syncApi.host}:${syncApi.port}`;
});

test.afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close().catch(() => undefined);
  await syncApi?.close().catch(() => undefined);
  syncApi = null;
  await issuer?.close().catch(() => undefined);
  issuer = null;
  await db?.close().catch(() => undefined);
  db = null;
  removeScratch(scratch);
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

async function turnOn(window: Page): Promise<void> {
  await window.getByTestId("sync-vault-start").click();
  await window.getByTestId("sync-vault-new").click();
  await expect(window.getByTestId("sync-vault-progress")).toHaveCount(0, { timeout: 30_000 });
}

async function linkFolder(window: Page): Promise<void> {
  await window.getByTestId("sync-vault-start").click();
  await window.getByTestId("sync-vault-link").click();
  const row = window.locator('[data-testid^="sync-vault-"]').filter({ hasNot: window.locator('[data-testid="sync-vault-link"]') }).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.click();
  await expect(window.getByTestId("sync-vault-preview")).toBeVisible();
  await window.getByTestId("sync-vault-continue").click();
  await expect(window.getByTestId("sync-vault-preview")).toHaveCount(0, { timeout: 30_000 });
}

async function createPages(window: Page, count: number): Promise<string[]> {
  return window.evaluate(async (n) => {
    const ids: string[] = [];
    for (let index = 0; index < n; index += 1) {
      const response = await fetch("/api/pages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: `Sync page ${index}` }),
      });
      const page = (await response.json()) as { id: string };
      ids.push(page.id);
    }
    return ids;
  }, count);
}

async function deletePages(window: Page, ids: string[]): Promise<void> {
  await window.evaluate(async (list) => {
    for (const id of list) await fetch(`/api/pages/${encodeURIComponent(id)}`, { method: "DELETE" });
  }, ids);
}

test("two instances: turn on, link, edit, brake, Stop, Resume, Continue", async () => {
  test.setTimeout(300_000);
  const a = await launch("a");
  await signIn(a.app);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await turnOn(a.window);
  await a.window.locator(".sync-dialog .icon-button").click();

  const b = await launch("b");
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

  await createPages(a.window, 1);
  const [editId] = await a.window.evaluate(async () => {
    const response = await fetch("/api/pages");
    const pages = (await response.json()) as Array<{ id: string }>;
    return [pages[0]!.id];
  });
  await a.window.evaluate(async (id) => {
    await fetch(`/api/pages/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "edited on A\n" }),
    });
  }, editId);
  await expect.poll(async () => b.window.evaluate(async () => (await (await fetch("/api/pages")).json() as Array<{ id: string }>).length), { timeout: 60_000 }).toBeGreaterThan(0);

  const ids = await createPages(a.window, 60);
  await deletePages(a.window, ids);
  await expect(b.window.getByTestId("sync-brake")).toBeVisible({ timeout: 60_000 });
  await b.window.getByTestId("sync-brake-stop").click();
  await expect(b.window.getByTestId("sync-paused")).toBeVisible();
  await b.window.getByTestId("sync-resume").click();
  await expect(b.window.getByTestId("sync-brake")).toBeVisible({ timeout: 60_000 });
  await b.window.getByTestId("sync-brake-continue").click();
  await expect.poll(async () => b.window.evaluate(async () => {
    const items = (await (await fetch("/api/trash")).json()) as Array<{ title: string; children?: Array<{ title: string }> }>;
    const titles = new Set<string>();
    for (const item of items) {
      if (item.title.startsWith("Sync page")) titles.add(item.title);
      for (const child of item.children ?? []) if (child.title.startsWith("Sync page")) titles.add(child.title);
    }
    return titles.size;
  }), { timeout: 120_000 }).toBeGreaterThanOrEqual(60);
});
