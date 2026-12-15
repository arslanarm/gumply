import { closeApp, removeScratch, teardownStep } from './support/teardown';
import { scratchRoot } from '../../../test-support/scratch-dir';
/**
 * U-E2E: two real desktop instances sync one vault, edit, and brake, against
 * the open test server and the issuer double. Run via `npm run desktop:test`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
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


/** A syncs its vault; B is added to the same account and has Vault settings open. */
async function twoDevices(): Promise<{ a: Awaited<ReturnType<typeof launch>>; b: Awaited<ReturnType<typeof launch>> }> {
  const a = await launch("a");
  await signIn(a.app);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await resetVault(a.window);
  rmSync(join(a.vault, ".gumply"), { recursive: true, force: true });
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
  // The sidebar keeps the status where it was, and gets one on the new device (#4h7in88q).
  await expect(a.window.getByTestId("sync-status")).toContainText("Synced");
  await expect(b.window.getByTestId("sync-status")).toContainText("Sync off");
  await b.window.getByTestId("device-link-dialog").getByRole("button", { name: /close/i }).click();
  await openVault(b.window);
  return { a, b };
}

test("two instances: turn on, link, edit, brake, Stop, Resume, Continue", async () => {
  test.setTimeout(300_000);
  const { a, b } = await twoDevices();
  await linkFolder(b.window);
  await b.window.locator(".sync-dialog .icon-button").click();

  const [editId] = await createPages(a.window, 1, "Edited page");
  await a.window.evaluate(async (id) => {
    const response = await fetch(`/api/pages/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "edited on A\n" }),
    });
    if (!response.ok) throw new Error(`edit failed ${response.status}`);
  }, editId);
  await a.window.waitForTimeout(2000);
  await expect.poll(async () => {
    const page = await b.window.evaluate(async (id) => {
      const pages = (await (await fetch("/api/pages")).json()) as Array<{ id: string; title: string }>;
      const found = pages.find((item) => item.id === id || item.title.startsWith("Edited page"));
      if (!found) return "";
      const full = (await (await fetch(`/api/pages/${encodeURIComponent(found.id)}`)).json()) as { content?: string };
      return full.content ?? "";
    }, editId);
    return page.includes("edited on A");
  }, { timeout: 120_000 }).toBe(true);

  // #9cdwggcy: B's History names the device the pulled version came from (A's name, which
  // main.ts takes from the host name; both instances run on this machine).
  const pulledId = await b.window.evaluate(async () => {
    const pages = (await (await fetch("/api/pages")).json()) as Array<{ id: string; title: string }>;
    return pages.find((item) => item.title.startsWith("Edited page"))?.id ?? "";
  });
  expect(pulledId).not.toBe("");
  const aDeviceName = hostname().trim().slice(0, 100) || "This device";
  // Open the page, then History through Cmd+K (as e2e/version-history.spec.ts does).
  await b.window.evaluate((id) => { window.location.hash = `#/${encodeURIComponent(id)}`; }, pulledId);
  await expect(b.window.getByTestId("editor-content")).toContainText("edited on A");
  await b.window.keyboard.press("Control+k");
  await b.window.getByTestId("quick-switcher-input").fill("history");
  await b.window.getByRole("option", { name: "Show page history" }).click();
  const history = b.window.getByTestId("history-dialog");
  await expect(history).toBeVisible();
  await expect(history.locator('[data-testid="history-item"][data-source="sync"]').filter({ hasText: `From ${aDeviceName}` }).first()).toBeVisible();
  await expect(history).not.toContainText("history.source");
  await b.window.keyboard.press("Escape");
  await expect(history).toBeHidden();

  await createPages(a.window, 60, "Brake page");
  await expect.poll(async () => {
    const pages = await titles(b.window, "/api/pages");
    return pages.filter((title) => title.startsWith("Brake page")).length;
  }, { timeout: 90_000 }).toBeGreaterThanOrEqual(60);
  for (const name of readdirSync(a.vault)) {
    if (name.startsWith("Brake page") && name.endsWith(".md")) rmSync(join(a.vault, name));
  }

  // §8: every outgoing delete trips the brake on the device that made it.
  await expect(a.window.getByTestId("sync-brake")).toBeVisible({ timeout: 90_000 });
  await expect(a.window.getByTestId("sync-brake")).toContainText(/\b60\b/);
  await a.window.getByTestId("sync-brake-continue").click();
  for (let round = 0; round < 10; round += 1) {
    await a.window.waitForTimeout(500);
    if (!(await a.window.getByTestId("sync-brake").isVisible().catch(() => false))) break;
    // The review can close between the check and the click: look again instead of waiting for a gone button.
    await a.window.getByTestId("sync-brake-continue").click({ timeout: 2_000 }).catch(() => undefined);
  }

  // B's first brake: Stop shows the paused banner; Resume re-decides it.
  await expect(b.window.getByTestId("sync-brake")).toBeVisible({ timeout: 90_000 });
  await b.window.getByTestId("sync-brake-stop").click();
  await expect(b.window.getByTestId("sync-paused")).toBeVisible();
  const held = await titles(b.window, "/api/pages");
  expect(held.filter((title) => title.startsWith("Brake page")).length).toBeGreaterThanOrEqual(60);
  await b.window.getByTestId("sync-resume").click();

  // §8.1: B waits for every part of the split round, then shows one brake
  // with the full count. Continue once and all 60 land in Trash.
  await expect(b.window.getByTestId("sync-brake")).toBeVisible({ timeout: 90_000 });
  await expect(b.window.getByTestId("sync-brake")).toContainText(/\b60\b/);
  await b.window.getByTestId("sync-brake-continue").click();
  await expect.poll(async () => {
    const trash = await titles(b.window, "/api/trash");
    return new Set(trash.filter((title) => title.startsWith("Brake page"))).size;
  }, { timeout: 120_000 }).toBe(60);
  const remaining = await titles(b.window, "/api/pages");
  expect(remaining.filter((title) => title.startsWith("Brake page"))).toHaveLength(0);
});

test("#xc7as36c: the vault changes between the link preview and Continue, and linking still finishes", async () => {
  test.setTimeout(180_000);
  const { a, b } = await twoDevices();
  await createPages(b.window, 1, "Only on B");

  await b.window.getByTestId("sync-vault-start").click();
  await b.window.getByTestId("sync-vault-link").click();
  const row = b.window.getByTestId(/^sync-vault-[0-9a-f-]{36}$/).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  const vaultId = ((await row.getAttribute("data-testid")) ?? "").slice("sync-vault-".length);
  await row.click();
  await expect(b.window.getByTestId("sync-vault-preview")).toBeVisible();

  // A commits while B is still looking at the preview.
  const before = server!.headSeq(vaultId);
  await createPages(a.window, 1, "Late page");
  await expect.poll(() => server!.headSeq(vaultId), { timeout: 60_000 }).toBeGreaterThan(before);

  await b.window.getByTestId("sync-vault-continue").click();
  await expect(b.window.getByTestId("sync-vault-preview")).toHaveCount(0, { timeout: 30_000 });
  await expect(b.window.getByTestId("sync-vault-error")).toHaveCount(0);

  const linked = async (window: Page) => {
    const all = await titles(window, "/api/pages");
    return ["Late page 0", "Only on B 0"].filter((title) => all.includes(title));
  };
  await expect.poll(() => linked(b.window), { timeout: 60_000 }).toEqual(["Late page 0", "Only on B 0"]);
  await expect.poll(() => linked(a.window), { timeout: 60_000 }).toEqual(["Late page 0", "Only on B 0"]);
  await expect(b.window.getByTestId("sync-brake")).toHaveCount(0);
});

test("#abdpia7m: another folder at the vault's path uploads nothing and can be linked again", async () => {
  test.setTimeout(240_000);
  const { a, b } = await twoDevices();
  await createPages(a.window, 3, "Shared page");
  // Without the starter pages: too few deletes for the many-changes review, so nothing else would stop them.
  await resetVault(b.window);
  await linkFolder(b.window);
  const shared = async (window: Page) => new Set((await titles(window, "/api/pages")).filter((title) => title.startsWith("Shared page"))).size;
  await expect.poll(() => shared(b.window), { timeout: 60_000 }).toBe(3);
  const vaultId = (JSON.parse(readFileSync(join(b.userData, "sync", "vaults.json"), "utf8")) as { bindings: Array<{ vaultId: string }> }).bindings[0]!.vaultId;

  await b.app.close();
  rmSync(b.vault, { recursive: true });
  mkdirSync(b.vault);
  for (const name of ["Stranger 1", "Stranger 2"]) writeFileSync(join(b.vault, `${name}.md`), `${name}\n`);
  const before = server!.headSeq(vaultId);

  const again = await launch("b");
  // Long enough for several rounds: startup, the watcher and the poll.
  await again.window.waitForTimeout(10_000);
  expect(server!.headSeq(vaultId)).toBe(before);
  expect(await shared(a.window)).toBe(3);
  expect(await shared(again.window)).toBe(0);
  await openVault(again.window);
  await expect(again.window.getByTestId("sync-folder-replaced")).toBeVisible();

  await again.window.getByTestId("sync-folder-link-again").click();
  await expect(again.window.getByTestId("sync-vault-preview")).toBeVisible({ timeout: 20_000 });
  await again.window.getByTestId("sync-vault-continue").click();
  await expect(again.window.getByTestId("sync-vault-preview")).toHaveCount(0, { timeout: 30_000 });
  await expect(again.window.getByTestId("sync-folder-replaced")).toHaveCount(0);
  await expect.poll(() => shared(again.window), { timeout: 60_000 }).toBe(3);
  await expect.poll(async () => (await titles(a.window, "/api/pages")).filter((title) => title.startsWith("Stranger")).sort(), { timeout: 60_000 })
    .toEqual(["Stranger 1", "Stranger 2"]);
  expect(await shared(a.window)).toBe(3);
});

test("#qbasczih: a vault is listed by its name, also after a rename on the other device", async () => {
  test.setTimeout(180_000);
  const { a, b } = await twoDevices();
  const listed = async () => {
    await b.window.getByTestId("sync-vault-link").click();
    return (await b.window.getByTestId(/^sync-vault-[0-9a-f-]{36}$/).first().textContent({ timeout: 20_000 })) ?? "";
  };
  await b.window.getByTestId("sync-vault-start").click();
  // Named after A's folder when A turned sync on.
  expect(await listed()).toMatch(/^vault( · \d+ files)?$/);

  const state = (window: Page) => window.evaluate(() =>
    (globalThis as unknown as { gumplySync: { command(name: string, args: unknown): Promise<unknown> } }).gumplySync.command("sync.state", {}));
  expect(await state(a.window)).toMatchObject({ ok: true, result: { vaultName: "vault" } });
  // A renames it in Vault settings (#m9tgvbeg).
  await a.window.getByTestId("device-link-dialog").getByRole("button", { name: /close/i }).click();
  await openVault(a.window);
  await expect(a.window.getByTestId("vault-settings-name-input")).toHaveValue("vault", { timeout: 20_000 });
  await a.window.getByTestId("vault-settings-name-input").fill("Home notes");
  await a.window.getByTestId("vault-settings-rename").click();
  await expect(a.window.getByTestId("vault-settings-rename")).toHaveCount(0, { timeout: 30_000 });
  await expect(a.window.getByTestId("vault-settings-name-error")).toHaveCount(0);
  expect(await state(a.window)).toMatchObject({ ok: true, result: { vaultName: "Home notes" } });
  await b.window.locator(".sync-dialog .icon-button").click();
  await openVault(b.window);
  await b.window.getByTestId("sync-vault-start").click();
  expect(await listed()).toMatch(/^Home notes( · \d+ files)?$/);

  // B links under another folder name; the vault keeps its own.
  await b.window.getByTestId(/^sync-vault-[0-9a-f-]{36}$/).first().click();
  await expect(b.window.getByTestId("sync-vault-preview")).toBeVisible();
  await b.window.getByTestId("sync-vault-continue").click();
  await expect(b.window.getByTestId("sync-vault-preview")).toHaveCount(0, { timeout: 30_000 });
  const nameIn = (vault: string) => (JSON.parse(readFileSync(join(vault, ".gumply", "vault.json"), "utf8")) as { name: string }).name;
  expect([nameIn(a.vault), nameIn(b.vault)]).toEqual(["Home notes", "Home notes"]);
  expect(await state(b.window)).toMatchObject({ ok: true, result: { vaultName: "Home notes" } });
});

test("#be38en24: a page renamed on one device and edited on the other stays one page with both changes", async () => {
  test.setTimeout(240_000);
  const { a, b } = await twoDevices();
  writeFileSync(join(a.vault, "Plan.md"), "first\n");
  await linkFolder(b.window);
  const plans = (vault: string) => Object.fromEntries(readdirSync(vault).filter((name) => /^(Plan|Mine)/.test(name)).sort().map((name) => [name, readFileSync(join(vault, name), "utf8")]));
  await expect.poll(() => plans(b.vault), { timeout: 60_000 }).toEqual({ "Plan.md": "first\n" });
  const vaultId = (JSON.parse(readFileSync(join(b.userData, "sync", "vaults.json"), "utf8")) as { bindings: Array<{ vaultId: string }> }).bindings[0]!.vaultId;

  // B renames it while it is off, and A's edit is on the server before B is back.
  await b.app.close();
  renameSync(join(b.vault, "Plan.md"), join(b.vault, "Mine.md"));
  const before = server!.headSeq(vaultId);
  writeFileSync(join(a.vault, "Plan.md"), "first\nfrom A\n");
  await expect.poll(() => server!.headSeq(vaultId), { timeout: 60_000 }).toBeGreaterThan(before);

  await launch("b");
  const both = { "Mine.md": "first\nfrom A\n" };
  await expect.poll(() => plans(b.vault), { timeout: 60_000 }).toEqual(both);
  await expect.poll(() => plans(a.vault), { timeout: 60_000 }).toEqual(both);
  // And the next edit on B reaches A without undoing A's.
  writeFileSync(join(b.vault, "Mine.md"), "first\nfrom A\nfrom B\n");
  await expect.poll(() => plans(a.vault), { timeout: 60_000 }).toEqual({ "Mine.md": "first\nfrom A\nfrom B\n" });
  expect(plans(b.vault)).toEqual({ "Mine.md": "first\nfrom A\nfrom B\n" });
});

/** Every file under a folder, by path and bytes. */
function filesUnder(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) out[join(entry.parentPath, entry.name)] = readFileSync(join(entry.parentPath, entry.name)).toString("latin1");
  }
  return out;
}

test("#e38iyzkh: Download… makes a new vault beside the open one, and Open goes to it and back", async () => {
  test.setTimeout(240_000);
  const { a, b } = await twoDevices();
  await a.window.getByTestId("device-link-dialog").getByRole("button", { name: /close/i }).click();
  await createPages(a.window, 2, "From A");
  const bindings = () => (JSON.parse(readFileSync(join(b.userData, "sync", "vaults.json"), "utf8")) as { bindings: Array<{ vaultId: string; localFolder: string }> }).bindings;
  const vaultId = (JSON.parse(readFileSync(join(a.userData, "sync", "vaults.json"), "utf8")) as { bindings: Array<{ vaultId: string }> }).bindings[0]!.vaultId;
  // Both pages are on the server before B downloads.
  await expect(a.window.getByTestId("sync-status")).toContainText("Synced");
  const serverHas = async () => {
    const head = server!.headSeq(vaultId);
    await a.window.waitForTimeout(4_000);
    return server!.headSeq(vaultId) === head && head > 1;
  };
  await expect.poll(serverHas, { timeout: 60_000 }).toBe(true);

  // B's own vault is open, not synced and not empty.
  writeFileSync(join(b.vault, "My diary.md"), "only on this computer\n");
  await expect.poll(() => titles(b.window, "/api/pages"), { timeout: 30_000 }).toContain("My diary");
  await b.window.locator(".sync-dialog .icon-button").click();
  await openSync(b.window);
  const row = b.window.getByTestId(`sync-your-vault-${vaultId}`);
  await expect(row).toContainText("vault", { timeout: 30_000 });
  await expect(row).toContainText("Not on this computer");
  await b.window.getByTestId(`sync-your-vault-download-${vaultId}`).click();
  const folder = ((await b.window.getByTestId("sync-download-folder").textContent()) ?? "").trim();
  expect(folder.startsWith(join(scratch, "b", "home"))).toBe(true);
  expect(existsSync(folder)).toBe(false);

  const before = filesUnder(b.vault);
  const head = server!.headSeq(vaultId);
  await b.window.getByTestId("sync-download-confirm").click();
  // The window reloads on the new vault: the dialog goes away by itself.
  await expect(b.window.getByTestId("sync-dialog")).toHaveCount(0, { timeout: 60_000 });
  await expect(b.window.getByTestId("settings-button")).toBeVisible({ timeout: 30_000 });
  const pages = (folder: string) => Object.fromEntries(readdirSync(folder).filter((name) => name.endsWith(".md")).sort().map((name) => [name, readFileSync(join(folder, name), "utf8")]));
  await expect.poll(() => pages(folder), { timeout: 60_000 }).toEqual(pages(a.vault));
  expect(Object.keys(pages(folder))).toEqual(["From A 0.md", "From A 1.md"]);
  expect(bindings().map((binding) => binding.localFolder)).toEqual([folder]);
  expect(filesUnder(b.vault)).toEqual(before);

  // A few rounds later B still sent nothing, and only the new folder is connected.
  await b.window.waitForTimeout(6_000);
  expect(server!.headSeq(vaultId)).toBe(head);
  expect(filesUnder(b.vault)).toEqual(before);
  expect(await titles(a.window, "/api/pages")).not.toContain("My diary");

  // Back to B's own vault by the rail, and to the downloaded one by Open.
  await openSync(b.window);
  await expect(row).toContainText("Open now", { timeout: 30_000 });
  await expect(b.window.getByTestId(`sync-your-vault-open-${vaultId}`)).toHaveCount(0);
  await b.window.locator(".sync-dialog .icon-button").click();
  await b.window.locator(`[data-testid="vault-rail-item"][data-vault-path="${b.vault}"]`).click();
  await expect.poll(() => titles(b.window, "/api/pages").catch(() => []), { timeout: 60_000 }).toContain("My diary");
  await openSync(b.window);
  await b.window.getByTestId(`sync-your-vault-open-${vaultId}`).click({ timeout: 30_000 });
  await expect(b.window.getByTestId("sync-dialog")).toHaveCount(0, { timeout: 60_000 });
  await expect.poll(() => titles(b.window, "/api/pages").catch(() => []), { timeout: 60_000 }).toContain("From A 0");
  expect(pages(folder)).toEqual(pages(a.vault));
});

test("#huc7dtwk: an edit made right after sync wrote the page is sent, and sync's own writes send nothing", async () => {
  test.setTimeout(240_000);
  const { a, b } = await twoDevices();
  await linkFolder(b.window);
  await b.window.locator(".sync-dialog .icon-button").click();
  await a.window.getByTestId("device-link-dialog").getByRole("button", { name: /close/i }).click();
  const vaultId = (JSON.parse(readFileSync(join(a.userData, "sync", "vaults.json"), "utf8")) as { bindings: Array<{ vaultId: string }> }).bindings[0]!.vaultId;
  await createPages(a.window, 1, "Turns");
  const page = (window: Page) => window.evaluate(async () => {
    const pages = (await (await fetch("/api/pages")).json()) as Array<{ id: string; title: string }>;
    const found = pages.find((item) => item.title === "Turns 0");
    if (!found) return null;
    const full = (await (await fetch(`/api/pages/${encodeURIComponent(found.id)}`)).json()) as { content?: string };
    return { id: found.id, content: full.content ?? "" };
  });
  const save = (window: Page, id: string, content: string) => window.evaluate(async ({ id, content }) => {
    const response = await fetch(`/api/pages/${encodeURIComponent(id)}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ content }) });
    if (!response.ok) throw new Error(`save failed ${response.status}`);
  }, { id, content });
  const arrived = (window: Page, text: string) => expect.poll(async () => (await page(window))?.content ?? "", { timeout: 60_000, intervals: [100] }).toContain(text);
  // Sent within the usual delay; before #huc7dtwk only the 5-minute check sent it.
  const sentSoon = (window: Page, text: string) => expect.poll(async () => (await page(window))?.content ?? "", { timeout: 20_000, intervals: [200] }).toContain(text);
  await arrived(b.window, "");

  // Turn 1: A writes; B edits in Gumply as soon as A's text is there.
  const onA = (await page(a.window))!;
  await save(a.window, onA.id, "one from A\n");
  await arrived(b.window, "one from A");
  await save(b.window, (await page(b.window))!.id, "one from A\ntwo from B\n");
  await sentSoon(a.window, "two from B");

  // Turn 2: A writes again; on B another app edits the file at once.
  await save(a.window, onA.id, "one from A\ntwo from B\nthree from A\n");
  await arrived(b.window, "three from A");
  const file = readdirSync(b.vault).find((name) => name.startsWith("Turns 0"))!;
  writeFileSync(join(b.vault, file), "one from A\ntwo from B\nthree from A\nfour from B\n");
  await sentSoon(a.window, "four from B");
  await arrived(b.window, "four from B");

  // Both sides settle: nothing more is sent, so sync's own writes didn't start rounds back and forth.
  await expect.poll(async () => {
    const head = server!.headSeq(vaultId);
    await a.window.waitForTimeout(8_000);
    return server!.headSeq(vaultId) === head;
  }, { timeout: 60_000 }).toBe(true);
  for (const window of [a.window, b.window]) {
    const content = (await page(window))!.content;
    expect(content.trimEnd(), JSON.stringify(content)).toBe("one from A\ntwo from B\nthree from A\nfour from B");
  }
  expect(readdirSync(b.vault).filter((name) => name.startsWith("Turns 0"))).toEqual([file]);
});
