import { closeApp, removeScratch, saveFailureState, teardownStep } from './support/teardown';
import { scratchRoot } from '../../../test-support/scratch-dir';
/**
 * U-E2E: two real desktop instances sync one vault, edit, and brake, against
 * the open test server and the issuer double. Run via `npm run desktop:test`.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { startTestSyncServer, type TestSyncServer } from "../../../packages/sync-test-server/src/index.js";
import { DESKTOP_CLIENT_ID, startTestIssuer, type TestIssuer } from "./support/oidc-issuer";
import { startNetProxy, type NetProxy } from "./support/net-proxy";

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
/** A device's own way to the sync server (its network proxy), by launch name. */
const apiUrlFor = new Map<string, string>();
const proxies: NetProxy[] = [];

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
    while (proxies.length > 0) await teardownStep(`proxy ${proxies.length}`, () => proxies.pop()!.close());
    apiUrlFor.clear();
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
      GUMPLY_LIVE_EDITING: "1",
      GUMPLY_DEVICE_NAME: name === "a" ? "Laptop" : "Desktop",
      GUMPLY_SYNC_ISSUER: issuer!.issuer,
      GUMPLY_SYNC_CLIENT_ID: DESKTOP_CLIENT_ID,
      GUMPLY_SYNC_API_URL: apiUrlFor.get(name) ?? syncApiUrl,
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


test("L-E2E: two desktop instances edit one live page at once", async () => {
  test.setTimeout(420_000);
  const a = await launch("a");
  await signIn(a.app);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await resetVault(a.window);
  rmSync(join(a.vault, ".gumply"), { recursive: true, force: true });
  await turnOn(a.window);
  await a.window.locator(".sync-dialog .icon-button").click();

  const pageIds = await createPages(a.window, 2, "Live page");
  const liveId = pageIds[0]!;
  await a.window.evaluate(async (id) => {
    await fetch(`/api/pages/${encodeURIComponent(id)}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "Alpha paragraph.\n\nMiddle paragraph stays.\n\nGamma paragraph.\n\nAn untouched block.\n" }),
    });
  }, liveId);
  // Write the page file directly (not through the page API) so a non-canonical list gap survives
  // on disk, then let the engine commit it before linking.
  const pageFile = join(a.vault, "Live page 0.md");
  await expect.poll(() => noteByPrefix(a.vault, "Live page 0") ?? "", { timeout: 30_000 }).toContain("An untouched block.");
  const seeded = readFileSync(pageFile, "utf8");
  const fmEnd = seeded.indexOf("\n---\n", 4);
  const frontmatter = seeded.slice(0, fmEnd + 5);
  writeFileSync(pageFile, `${frontmatter}Alpha paragraph.\n\nMiddle paragraph stays.\n\nGamma paragraph.\n\n*    sentinel list item\n`);
  await expect.poll(() => syncedVersion(a.userData, "Live page 0.md") === hashOf(pageFile), { timeout: 60_000 }).toBe(true);
  const before = noteByPrefix(a.vault, "Live page 0");
  expect(before).not.toBeNull();
  expect(before!).toContain("*    sentinel list item");

  const b = await openSecondDevice(a, "b", "");
  // Wait for the page to exist in both local vaults before opening it live.
  await expect.poll(() => noteByPrefix(a.vault, "Live page 0") !== null, { timeout: 60_000 }).toBe(true);
  await expect.poll(() => noteByPrefix(b.vault, "Live page 0") !== null, { timeout: 120_000 }).toBe(true);
  await openLive(a.window, "Live page 0");
  await openLive(b.window, "Live page 0");
  // Move the caret in each editor so both publish awareness (a late joiner only learns
  // an already-idle peer from a fresh awareness update).
  await a.window.getByTestId("editor").locator(".ProseMirror").getByText("Middle paragraph stays.", { exact: false }).click();
  await b.window.getByTestId("editor").locator(".ProseMirror").getByText("Middle paragraph stays.", { exact: false }).click();

  // Presence: each sees the other device via the "Live with" line.
  for (const [window, other] of [[a.window, "Desktop"], [b.window, "Laptop"]] as const) {
    const line = window.getByTestId("live-with");
    await expect(line).toBeVisible({ timeout: 30_000 });
    await expect(line).toContainText(other);
    // The remote caret label also carries the peer's device name.
    await expect.poll(async () => {
      const labels = await window.getByTestId("editor").locator(".ProseMirror-yjs-cursor").allInnerTexts();
      return labels.join(" ");
    }, { timeout: 30_000 }).toContain(other);
  }

  // Concurrent typing in different paragraphs.
  const editorA = a.window.getByTestId("editor").locator(".ProseMirror");
  const editorB = b.window.getByTestId("editor").locator(".ProseMirror");
  await editorA.getByText("Alpha paragraph.", { exact: false }).click();
  await editorB.getByText("Gamma paragraph.", { exact: false }).click();
  await a.window.keyboard.press("End");
  await b.window.keyboard.press("End");
  await Promise.all([
    a.window.keyboard.type(" Edit-A", { delay: 20 }),
    b.window.keyboard.type(" Edit-B", { delay: 20 }),
  ]);
  for (const window of [a.window, b.window]) {
    await expect.poll(async () => {
      const text = await window.getByTestId("editor").locator(".ProseMirror").innerText();
      return text.includes("Edit-A") && text.includes("Edit-B");
    }, { timeout: 60_000 }).toBe(true);
  }

  // A's undo reverts only A's text; B's survives. Undo until A's first paragraph is the
  // original again (remote edits are not tracked, so extra undos cannot touch B's text).
  await editorA.getByText("Edit-A", { exact: false }).click();
  const alphaLine = async () => (await editorA.innerText()).split("\n")[0]!;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if ((await alphaLine()) === "Alpha paragraph.") break;
    await a.window.keyboard.press("Control+z");
    await a.window.waitForTimeout(150);
  }
  await expect.poll(alphaLine, { timeout: 30_000 }).toBe("Alpha paragraph.");
  await expect.poll(async () => (await editorA.innerText()).includes("Edit-B"), { timeout: 30_000 }).toBe(true);
  expect(await editorA.innerText()).not.toContain("Edit-A");
  expect(await editorB.innerText()).toContain("Edit-B");

  // Leave the page on both; the last editor's close commits the session.
  await openPage(a.window, "Live page 1");
  await openPage(b.window, "Live page 1");

  // Exact bytes: the pre-session body with only " Edit-B" inserted (A's edit was undone);
  // the frontmatter keeps everything except the `updated` timestamp.
  const bodyOf = (text: string): string => {
    const close = text.indexOf("\n---\n", 4);
    return close < 0 ? text : text.slice(close + 5);
  };
  const frontmatterOf = (text: string): string => {
    const close = text.indexOf("\n---\n", 4);
    const head = close < 0 ? "" : text.slice(0, close);
    return head.split("\n").filter((line) => !line.startsWith("updated:")).join("\n");
  };
  const expectedBody = bodyOf(before!).replace("Gamma paragraph.", "Gamma paragraph. Edit-B");
  await expect.poll(() => {
    const after = noteByPrefix(a.vault, "Live page 0");
    return after !== null && bodyOf(after) === expectedBody;
  }, { timeout: 120_000 }).toBe(true);
  await expect.poll(() => {
    const after = noteByPrefix(b.vault, "Live page 0");
    return after !== null && bodyOf(after) === expectedBody;
  }, { timeout: 120_000 }).toBe(true);

  await expect.poll(() => noteByPrefix(a.vault, "Live page 0") === noteByPrefix(b.vault, "Live page 0"), {
    timeout: 120_000,
  }).toBe(true);
  const fileA = noteByPrefix(a.vault, "Live page 0")!;
  const fileB = noteByPrefix(b.vault, "Live page 0")!;
  expect(bodyOf(fileA)).toBe(expectedBody);
  expect(bodyOf(fileB)).toBe(expectedBody);
  expect(fileA).toBe(fileB);
  expect(frontmatterOf(fileA)).toBe(frontmatterOf(before!));

  // Step 6: each device's History names the other device.
  for (const [window, other] of [[a.window, "Desktop"], [b.window, "Laptop"]] as const) {
    await openLive(window, "Live page 0");
    await window.keyboard.press("Control+k");
    const input = window.getByTestId("quick-switcher-input");
    await input.fill("Show page history");
    await window.waitForTimeout(300);
    await window.keyboard.press("Enter");
    await expect(window.getByTestId("history-dialog")).toBeVisible({ timeout: 20_000 });
    await expect(window.getByTestId("history-list")).toContainText(`Live with ${other}`, { timeout: 20_000 });
    await window.getByTestId("history-close").click();
  }
});

/**
 * Catches "Reload / Keep mine" on screen at any moment from now on, however briefly. The returned
 * check waits first: a live page shows a conflict only once it has lasted 5 s
 * (LIVE_CONFLICT_GRACE_MS). It's a soft check, so a failure also shows what the file held.
 */
async function watchForPrompt(window: Page): Promise<() => Promise<void>> {
  await window.evaluate(() => {
    const seen = window as unknown as { __prompts: number };
    seen.__prompts = 0;
    const look = () => { if (document.querySelector('[data-testid="conflict-keep-mine"]')) seen.__prompts += 1; };
    look();
    new MutationObserver(look).observe(document.body, { childList: true, subtree: true });
  });
  return async () => {
    await window.waitForTimeout(10_000);
    expect.soft(await window.evaluate(() => (window as unknown as { __prompts: number }).__prompts), "page changes with the conflict prompt on screen").toBe(0);
  };
}

/** Two devices that synced `<prefix> 0` and `<prefix> 1`, neither of them open. */
async function syncedPages(prefix: string) {
  const a = await launch("a");
  await signIn(a.app);
  await openSync(a.window);
  await setupFirstDevice(a.window);
  await resetVault(a.window);
  rmSync(join(a.vault, ".gumply"), { recursive: true, force: true });
  await turnOn(a.window);
  await a.window.locator(".sync-dialog .icon-button").click();
  const ids = await createPages(a.window, 2, prefix);
  await a.window.evaluate(async (id) => {
    await fetch(`/api/pages/${encodeURIComponent(id)}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "First line.\n\nSecond line.\n" }),
    });
  }, ids[0]!);
  const b = await openSecondDevice(a, "b", "");
  await expect.poll(() => noteByPrefix(b.vault, `${prefix} 0`)?.includes("Second line.") ?? false, { timeout: 120_000 }).toBe(true);
  return { a, b, file: join(a.vault, `${prefix} 0.md`) };
}

/** Two devices with `<prefix> 0` open and live on both. */
async function openLivePage(prefix: string) {
  const { a, b, file } = await syncedPages(prefix);
  // A starts the room; B joins it once A is in, so both are live with the synced text.
  await openLive(a.window, `${prefix} 0`);
  await openLive(b.window, `${prefix} 0`);
  // Focus both editors: a late joiner learns its peers from a fresh awareness update.
  await a.window.getByTestId("editor").locator(".ProseMirror").click();
  await b.window.getByTestId("editor").locator(".ProseMirror").click();
  await expect(a.window.getByTestId("live-with")).toBeVisible({ timeout: 30_000 });
  await expect(b.window.getByTestId("live-with")).toBeVisible({ timeout: 30_000 });
  return { a, b, file };
}

/**
 * Each device leaves the live page for a page of its own: A for a new one, B for `page`. On one
 * page together they'd start a room, which stays up as long as both are in it (#7d9z4jjh), and
 * `idleOnBoth` would race its end.
 */
async function leaveApart(a: { window: Page }, b: { window: Page }, page: string) {
  await createPages(a.window, 1, "Elsewhere");
  await openPage(a.window, "Elsewhere 0");
  await openPage(b.window, page);
}

const conflictCopies = (vault: string) => readdirSync(vault).filter((name) => /sync conflict/i.test(name));

test("L-E3b C: tags changed outside are taken into a live page, with no copy, and stay", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await openLivePage("Tags");
  const other = join(b.vault, "Tags 0.md");
  const newTag = /^tags:(\n  - new| \[new\])$/m;
  const holds = (path: string, text: string) => () => {
    const now = readFileSync(path, "utf8");
    return newTag.test(now) && now.includes(text);
  };
  const outside = readFileSync(file, "utf8").replace(/tags: .*\n/, "tags:\n  - new\n");
  expect(outside).toMatch(newTag);
  const expectNoPrompt = await watchForPrompt(a.window);
  writeFileSync(file, outside);

  // The open page shows the new tag, and the file is left as the other program wrote it.
  await expect(a.window.getByTestId("property-value-tags")).toContainText("new", { timeout: 30_000 });
  expect(readFileSync(file, "utf8")).toBe(outside);

  // Autosave keeps both, still live and without asking.
  await typeInto(a.window, " edited");
  await expect.poll(holds(file, "Second line. edited"), { timeout: 30_000 }).toBe(true);
  await expectNoPrompt();
  await expect(a.window.getByTestId("live-with")).toBeVisible();
  await expect(a.window.getByTestId("live-outside")).toHaveCount(0);

  // So does the end of the session: A made the last edit, so it ends when A leaves. B still has
  // the page open, and gets the tag now, in its file and on the page.
  await openPage(a.window, "Tags 1");
  for (const path of [file, other]) await expect.poll(holds(path, "Second line. edited"), { timeout: 120_000 }).toBe(true);
  await expect(b.window.getByTestId("live-with")).toHaveCount(0);
  await expect(b.window.getByTestId("property-value-tags")).toContainText("new", { timeout: 30_000 });
  await expect(b.window.getByTestId("editor").locator(".ProseMirror")).toContainText("Second line. edited");

  // And one more edit after it.
  await openPage(b.window, "Tags 1");
  await openPage(a.window, "Tags 0");
  await expect(a.window.getByTestId("property-value-tags")).toContainText("new");
  await typeInto(a.window, " again");
  await expect.poll(holds(file, "Second line. edited again"), { timeout: 30_000 }).toBe(true);
  await openPage(a.window, "Tags 1");
  await expect.poll(holds(other, "Second line. edited again"), { timeout: 120_000 }).toBe(true);
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
});

/** The page's row in a device's sync index: the version it last synced, and the file's when last scanned. */
function syncedVersion(userData: string, path: string): string | null {
  const root = join(userData, "sync");
  for (const name of existsSync(root) ? readdirSync(root) : []) {
    const file = join(root, name, "index.json");
    if (!existsSync(file)) continue;
    const { rows } = JSON.parse(readFileSync(file, "utf8")) as { rows: Array<{ localPath: string; base?: string; scanHash?: string }> };
    const row = rows.find((entry) => entry.localPath === path);
    if (row?.base && row.base === row.scanHash) return row.base;
  }
  return null;
}

const hashOf = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** A leaves `<prefix> 0` while B, who typed last, keeps the session; A's file is synced by then. */
async function leaveWithBStaying(prefix: string) {
  const { a, b, file } = await openLivePage(prefix);
  await typeInto(b.window, " fromB");
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toContain("Second line. fromB");
  const before = syncedVersion(a.userData, `${prefix} 0.md`);
  await openPage(a.window, `${prefix} 1`);
  await expect.poll(() => syncedVersion(a.userData, `${prefix} 0.md`), { timeout: 60_000 }).not.toBe(before);
  await expect.poll(() => syncedVersion(a.userData, `${prefix} 0.md`), { timeout: 60_000 }).not.toBeNull();
  await expect(b.window.getByTestId("editor").locator(".ProseMirror")).toContainText("Second line. fromB");
  return { a, b, file };
}

/** Another program changes A's file while A is away from the page, and A syncs it. */
async function changeWhileAway(a: { userData: string }, file: string, path: string, change: (text: string) => string): Promise<string> {
  const before = syncedVersion(a.userData, path);
  const outside = change(readFileSync(file, "utf8"));
  expect(outside).not.toBe(readFileSync(file, "utf8"));
  writeFileSync(file, outside);
  await expect.poll(() => {
    const now = syncedVersion(a.userData, path);
    return now !== null && now !== before;
  }, { timeout: 60_000 }).toBe(true);
  return outside;
}

/** This device's sync state ("idle" once it has nothing left to do). */
const syncStateOf = (window: Page) => window.evaluate(async () => {
  const bridge = (window as unknown as { gumplySync: { command(name: string): Promise<{ ok: boolean; result?: { state?: string }; error?: string }> } }).gumplySync;
  const response = await bridge.command("sync.state");
  return response.ok ? response.result?.state ?? "none" : `error:${response.error}`;
});

/** No live session on either device, and both have synced what they had. */
async function idleOnBoth(devices: Array<{ window: Page }>): Promise<void> {
  for (const { window } of devices) await expect(window.getByTestId("live-with")).toHaveCount(0, { timeout: 60_000 });
  for (const { window } of devices) await expect.poll(() => syncStateOf(window), { timeout: 60_000 }).toBe("idle");
}

/** Pauses or resumes this device's sync, as Stop and Resume in the many-changes review do. */
async function setSync(window: Page, on: boolean): Promise<void> {
  await window.evaluate(async (on) => {
    const bridge = (window as unknown as { gumplySync: { command(name: string): Promise<{ ok: boolean; error?: string }> } }).gumplySync;
    const response = await bridge.command(on ? "sync.resume" : "sync.brake.stop");
    if (!response.ok) throw new Error(response.error ?? "sync command failed");
  }, on);
}

/** Every version in a page's History. */
async function historyOf(window: Page, pageId: string): Promise<string[]> {
  return window.evaluate(async (id) => {
    const list = await (await fetch(`/api/history/${encodeURIComponent(id)}`)).json() as { items: Array<{ file: string }> };
    return Promise.all(list.items.map(async ({ file }) => (await fetch(`/api/history/${encodeURIComponent(id)}/${encodeURIComponent(file)}`)).text()));
  }, pageId);
}

test("#fedvuk46: a change made outside while away from a live page is merged into it on coming back", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await leaveWithBStaying("Back");
  const other = join(b.vault, "Back 0.md");
  const editor = (window: Page) => window.getByTestId("editor").locator(".ProseMirror");

  // Coming back with nothing changed but B's typing: no copy, and B's text is there.
  await typeInto(b.window, " more");
  await openPage(a.window, "Back 0");
  await expect(editor(a.window)).toContainText("Second line. fromB more", { timeout: 30_000 });
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
  await typeInto(b.window, "!");
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toContain("Second line. fromB more!");
  await openPage(a.window, "Back 1");

  await changeWhileAway(a, file, "Back 0.md", (text) => text.replace("First line.", "First line, outside."));
  await typeInto(b.window, " last");
  await openPage(a.window, "Back 0");
  for (const { window } of [a, b]) {
    await expect(editor(window)).toContainText("First line, outside.", { timeout: 30_000 });
    await expect(editor(window)).toContainText("Second line. fromB more! last", { timeout: 30_000 });
  }
  // The next autosave writes the page over the file: both texts are in it, on both devices.
  await typeInto(a.window, " again");
  for (const path of [file, other]) {
    await expect.poll(() => {
      const text = readFileSync(path, "utf8");
      return text.includes("First line, outside.") && text.includes("Second line. fromB more! last again");
    }, { timeout: 30_000 }).toBe(true);
  }
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
});

test("#fedvuk46: a change made outside while away that can't be merged is kept in a conflict copy", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await leaveWithBStaying("Clash");
  const outside = await changeWhileAway(a, file, "Clash 0.md", (text) => text.replace("Second line. fromB", "Rewritten outside."));
  await typeInto(b.window, " last");
  await openPage(a.window, "Clash 0");
  await expect(a.window.getByTestId("editor").locator(".ProseMirror")).toContainText("Second line. fromB last", { timeout: 30_000 });
  await expect(a.window.getByTestId("live-outside")).toBeVisible({ timeout: 30_000 });
  const copies = conflictCopies(a.vault);
  expect(copies).toHaveLength(1);
  expect(readFileSync(join(a.vault, copies[0]!), "utf8")).toBe(outside);
  // And in the page's History.
  expect((await historyOf(a.window, "Clash 0")).some((version) => version.includes("Rewritten outside."))).toBe(true);
  await typeInto(a.window, " again");
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toContain("Second line. fromB last again");
  expect(conflictCopies(a.vault)).toEqual(copies);
  expect(readFileSync(join(a.vault, copies[0]!), "utf8")).toBe(outside);
});

test("#4mftbax5: a device joining a live page for the first time merges a change of its own", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await syncedPages("First");
  const editor = (window: Page) => window.getByTestId("editor").locator(".ProseMirror");
  const inBoth = async (page: string, ...texts: string[]) => {
    for (const { vault } of [a, b]) {
      await expect.poll(() => texts.filter((text) => !readFileSync(join(vault, page), "utf8").includes(text)), { timeout: 30_000 }).toEqual([]);
    }
  };

  // Joining with an unchanged file after the page has moved on: nothing to keep, so no copy.
  await changeWhileAway(a, join(a.vault, "First 1.md"), "First 1.md", (text) => `${text.trimEnd()}\n\nStart.\n`);
  await expect.poll(() => readFileSync(join(b.vault, "First 1.md"), "utf8"), { timeout: 60_000 }).toContain("Start.");
  await openLive(b.window, "First 1");
  await typeInto(b.window, " fromB");
  await expect.poll(() => readFileSync(join(b.vault, "First 1.md"), "utf8"), { timeout: 30_000 }).toContain("Start. fromB");
  await openLive(a.window, "First 1");
  await expect(editor(a.window)).toContainText("Start. fromB", { timeout: 30_000 });
  await typeInto(a.window, " again");
  await inBoth("First 1.md", "Start. fromB again");
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);

  // B starts First 0. A, never in that room, has sync paused, and another program changes A's file:
  // A's synced version is what the room started from, so the change is A's own, and merged.
  await setSync(a.window, false);
  await openLive(b.window, "First 0");
  await typeInto(b.window, " fromB");
  await expect.poll(() => readFileSync(join(b.vault, "First 0.md"), "utf8"), { timeout: 30_000 }).toContain("Second line. fromB");
  writeFileSync(file, readFileSync(file, "utf8").replace("First line.", "First line, outside."));
  await openLive(a.window, "First 0");
  for (const { window } of [a, b]) {
    await expect(editor(window)).toContainText("First line, outside.", { timeout: 30_000 });
    await expect(editor(window)).toContainText("Second line. fromB", { timeout: 30_000 });
  }
  await typeInto(a.window, " again");
  await inBoth("First 0.md", "First line, outside.", "Second line. fromB again");
  await setSync(a.window, true);

  // Still so once the session has ended and both devices have synced the result.
  await openLive(b.window, "First 1");
  await openLive(a.window, "First 1");
  await expect.poll(() => readFileSync(file, "utf8") === readFileSync(join(b.vault, "First 0.md"), "utf8"), { timeout: 60_000 }).toBe(true);
  await inBoth("First 0.md", "First line, outside.", "Second line. fromB again");
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
});

test("#4mftbax5: a change a first-time joiner synced before that can't be merged is kept in a conflict copy", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await syncedPages("Joins");
  await openLive(b.window, "Joins 0");
  await typeInto(b.window, " fromB");
  await expect.poll(() => readFileSync(join(b.vault, "Joins 0.md"), "utf8"), { timeout: 30_000 }).toContain("Second line. fromB");
  const outside = await changeWhileAway(a, file, "Joins 0.md", (text) => text.replace("Second line.", "Rewritten outside."));
  await openLive(a.window, "Joins 0");
  await expect(a.window.getByTestId("editor").locator(".ProseMirror")).toContainText("Second line. fromB", { timeout: 30_000 });
  await expect(a.window.getByTestId("live-outside")).toBeVisible({ timeout: 30_000 });
  const copies = conflictCopies(a.vault);
  expect(copies).toHaveLength(1);
  expect(readFileSync(join(a.vault, copies[0]!), "utf8")).toBe(outside);
  expect((await historyOf(a.window, "Joins 0")).some((version) => version.includes("Rewritten outside."))).toBe(true);

  // With nobody typing, A's file takes the page's text.
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toContain("Second line. fromB");
  // The page goes on with the room's text on both devices.
  await typeInto(a.window, " again");
  for (const path of [file, join(b.vault, "Joins 0.md")]) {
    await expect.poll(() => readFileSync(path, "utf8"), { timeout: 30_000 }).toContain("Second line. fromB again");
  }

  // The end of the session meets the version A synced before: the page's text wins. If B leaves
  // before A's text is synced, B's round meets that version again, and finds A's copy of it: still
  // one copy (#md2pi5xe).
  await openPage(b.window, "Joins 1");
  await openPage(a.window, "Joins 1");
  for (const { userData, vault } of [a, b]) {
    const page = join(vault, "Joins 0.md");
    await expect.poll(() => syncedVersion(userData, "Joins 0.md") === hashOf(page), { timeout: 60_000 }).toBe(true);
    expect(readFileSync(page, "utf8")).toContain("First line.\n\nSecond line. fromB again");
  }
  expect(hashOf(join(b.vault, "Joins 0.md"))).toBe(hashOf(file));
  await expect.poll(() => conflictCopies(a.vault).join() === conflictCopies(b.vault).join(), { timeout: 60_000 }).toBe(true);
  const kept = conflictCopies(a.vault);
  expect(kept).toEqual(copies);
  for (const { vault } of [a, b]) for (const name of kept) expect(readFileSync(join(vault, name), "utf8")).toBe(outside);
});

test("#4mftbax5: a room started from text not synced yet keeps it when a synced device joins (review Must)", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await syncedPages("Older");
  const fileB = join(b.vault, "Older 0.md");
  const before = readFileSync(file, "utf8");
  // B's sync is paused, its file gets an edit, and B starts the room with it.
  await setSync(b.window, false);
  writeFileSync(fileB, readFileSync(fileB, "utf8").replace("Second line.", "Second line, edited by B."));
  await openLive(b.window, "Older 0");
  await expect(b.window.getByTestId("editor").locator(".ProseMirror")).toContainText("Second line, edited by B.");
  // A is synced: its file is the older version. Joining must not take B's edit back out.
  await openLive(a.window, "Older 0");
  for (const { window } of [a, b]) {
    await expect(window.getByTestId("editor").locator(".ProseMirror")).toContainText("Second line, edited by B.", { timeout: 30_000 });
  }
  await typeInto(a.window, " again");
  for (const path of [file, fileB]) {
    await expect.poll(() => readFileSync(path, "utf8"), { timeout: 30_000 }).toContain("Second line, edited by B. again");
  }
  // At most one copy, and it holds A's own file as it was.
  const copies = conflictCopies(a.vault);
  expect(copies.length).toBeLessThanOrEqual(1);
  for (const name of copies) expect(readFileSync(join(a.vault, name), "utf8")).toBe(before);
  // Both are in the room together, and each shows it.
  for (const { window } of [a, b]) await expect(window.getByTestId("live-with")).toBeVisible({ timeout: 30_000 });
  await setSync(b.window, true);
  // #7d9z4jjh: then each goes to a page of its own. (Two devices on one open page are in a room
  // together for as long as both stay: "Live with" there is right, and the room doesn't end.)
  const [elsewhere] = await createPages(a.window, 1, "Elsewhere");
  expect(elsewhere).toBeTruthy();
  await openPage(b.window, "Older 1");
  await openPage(a.window, "Elsewhere 0");
  // The session is over and both devices have nothing left to sync: only then must the index match
  // the file. "Synced" over a file that isn't is a bug, not a slow round (b135); on failure the
  // afterEach keeps both logs, index rows and file hashes.
  await idleOnBoth([a, b]);
  for (const { userData, vault } of [a, b]) {
    const page = join(vault, "Older 0.md");
    await expect.poll(() => syncedVersion(userData, "Older 0.md") === hashOf(page), { timeout: 60_000, message: `${vault}: index row matches the file` }).toBe(true);
    expect(readFileSync(page, "utf8")).toContain("Second line, edited by B. again");
  }
});

test("L-E3b: typing on two live devices leaves no conflict copy", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await openLivePage("Typing");
  // Each autosave of either device is a write its own file watcher sees.
  for (const [window, words] of [[a.window, " one"], [b.window, " two"], [a.window, " three"]] as const) {
    await typeInto(window, words);
    for (const path of [file, join(b.vault, "Typing 0.md")]) {
      await expect.poll(() => readFileSync(path, "utf8"), { timeout: 30_000 }).toContain(words);
    }
    // Pacing only: lets a wrongly made copy of this save appear before the next one.
    await window.waitForTimeout(1000);
  }
  for (const device of [a, b]) {
    expect(conflictCopies(device.vault)).toEqual([]);
    await expect(device.window.getByTestId("live-outside")).toHaveCount(0);
    await expect(device.window.getByTestId("conflict-keep-mine")).toHaveCount(0);
  }
  await openPage(a.window, "Typing 1");
  await openPage(b.window, "Typing 1");
  await expect.poll(() => readFileSync(file, "utf8") === readFileSync(join(b.vault, "Typing 0.md"), "utf8"), { timeout: 60_000 }).toBe(true);
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
});

/** Whether a device's sync index holds a change its round put off (a page held by a live session). */
function hasPutOff(userData: string): boolean {
  const root = join(userData, "sync");
  return (existsSync(root) ? readdirSync(root) : []).some((name) => {
    const file = join(root, name, "index.json");
    if (!existsSync(file)) return false;
    const { deferred } = JSON.parse(readFileSync(file, "utf8")) as { deferred?: unknown[] };
    return (deferred?.length ?? 0) > 0;
  });
}

test("#2cfkvgw7: one device leaves, the other goes on typing on the same line and leaves: no copy", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await openLivePage("Trail");
  const other = join(b.vault, "Trail 0.md");
  // Both type on one line; A types last, so the room goes on when B leaves.
  await typeInto(b.window, " fromB");
  await expect(a.window.getByTestId("editor").locator(".ProseMirror")).toContainText("Second line. fromB", { timeout: 30_000 });
  await typeInto(a.window, " fromA");
  await expect.poll(() => readFileSync(other, "utf8"), { timeout: 30_000 }).toContain("Second line. fromB fromA");
  // B leaves: its round commits the room's text of that moment. A goes on typing on that line,
  // so its round, A still holding the page, puts B's version off.
  await openPage(b.window, "Trail 1");
  await typeInto(a.window, " again");
  await expect.poll(() => hasPutOff(a.userData), { timeout: 120_000 }).toBe(true);
  await typeInto(a.window, " more");
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toContain("Second line. fromB fromA again more");
  // A leaves: B's version was a text of the room, so it is the merge base, not a clash.
  await createPages(a.window, 1, "Elsewhere");
  await openPage(a.window, "Elsewhere 0");
  await idleOnBoth([a, b]);
  for (const path of [file, other]) await expect.poll(() => readFileSync(path, "utf8"), { timeout: 60_000 }).toContain("Second line. fromB fromA again more");
  expect(readFileSync(other, "utf8")).toBe(readFileSync(file, "utf8"));
  expect(hasPutOff(a.userData)).toBe(false);
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
});

/** Each synced file's id in a device's index, by path (Trash left out). */
function fileIds(userData: string): Record<string, string> {
  const root = join(userData, "sync");
  const ids: Record<string, string> = {};
  for (const name of existsSync(root) ? readdirSync(root) : []) {
    const file = join(root, name, "index.json");
    if (!existsSync(file)) continue;
    const { rows } = JSON.parse(readFileSync(file, "utf8")) as { rows: Array<{ localPath: string; fileId: string }> };
    for (const row of rows) if (!row.localPath.startsWith(".trash/")) ids[row.localPath] = row.fileId;
  }
  return ids;
}

test("#rf6fcmj9: a page renamed while live stays one page with one id, with what both typed", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await openLivePage("Ren");
  const id = fileIds(a.userData)["Ren 0.md"];
  expect(id).toBeDefined();
  await typeInto(b.window, " fromB");
  await expect(a.window.getByTestId("editor").locator(".ProseMirror")).toContainText("Second line. fromB", { timeout: 30_000 });
  // A renames from the title field, as a person does.
  await a.window.getByTestId("page-title").click();
  const titleA = a.window.getByTestId("page-title-input");
  await titleA.fill("Renamed");
  await titleA.press("Enter");
  const renamed = join(a.vault, "Renamed.md");
  await expect.poll(() => existsSync(renamed) && !existsSync(file), { timeout: 30_000 }).toBe(true);
  // B goes on typing in the page it has open; it reaches A's renamed file.
  await typeInto(b.window, " afterRename");
  await expect.poll(() => readFileSync(renamed, "utf8"), { timeout: 30_000 }).toContain("Second line. fromB afterRename");
  // Both leave: the rename goes out as a move of the same file, with the typing.
  await leaveApart(a, b, "Ren 1");
  await idleOnBoth([a, b]);
  for (const device of [a, b]) {
    await expect.poll(() => readdirSync(device.vault).filter((name) => name.startsWith("Ren")).sort(), { timeout: 60_000 }).toEqual(["Ren 1.md", "Renamed.md"]);
    expect(readFileSync(join(device.vault, "Renamed.md"), "utf8")).toContain("Second line. fromB afterRename");
    expect(fileIds(device.userData)["Renamed.md"]).toBe(id);
    expect(conflictCopies(device.vault)).toEqual([]);
  }
  // B shows the new title once its session is over.
  await openPage(b.window, "Renamed");
  await expect(b.window.getByTestId("page-title")).toContainText("Renamed");
});

/** Two live devices; A renames `<prefix> 0` to `<title>` from the title field, and B, still live, follows. */
async function renamedWhileLive(prefix: string, title: string) {
  const { a, b, file } = await openLivePage(prefix);
  const id = fileIds(a.userData)[`${prefix} 0.md`];
  expect(id).toBeDefined();
  await typeInto(b.window, " fromB");
  await expect(a.window.getByTestId("editor").locator(".ProseMirror")).toContainText("Second line. fromB", { timeout: 30_000 });
  // The editor B has open: following the rename must not replace it (nothing reloaded).
  await b.window.getByTestId("editor").locator(".ProseMirror").evaluate((element) => element.setAttribute("data-kept", "yes"));
  await a.window.getByTestId("page-title").click();
  const titleA = a.window.getByTestId("page-title-input");
  await titleA.fill(title);
  await titleA.press("Enter");
  const renamedA = join(a.vault, `${title}.md`);
  const renamedB = join(b.vault, `${title}.md`);
  await expect.poll(() => existsSync(renamedA) && !existsSync(file), { timeout: 30_000 }).toBe(true);
  // B follows while still live: its file moves, with the new title, and the page shows it.
  await expect.poll(() => existsSync(renamedB) && !existsSync(join(b.vault, `${prefix} 0.md`)), { timeout: 60_000 }).toBe(true);
  await expect.poll(() => readFileSync(renamedB, "utf8"), { timeout: 30_000 }).toMatch(new RegExp(`^title: ${title}$`, "m"));
  await expect(b.window.getByTestId("page-title")).toContainText(title, { timeout: 30_000 });
  await expect(b.window.getByTestId("live-with")).toBeVisible();
  await expect(b.window.locator('[data-kept="yes"]')).toHaveCount(1);
  await expect(b.window.getByTestId("editor").locator(".ProseMirror")).toContainText("Second line. fromB");
  return { a, b, id, renamedA, renamedB };
}

test("#kzkvfbg7: a page renamed while live follows on the other device at once; an outside write to the new name merges", async () => {
  test.setTimeout(420_000);
  const { a, b, id, renamedA, renamedB } = await renamedWhileLive("Follow", "Renamed");
  // Another program writes to the new name on A: it's taken into the room, with no copy.
  const expectNoPrompt = await watchForPrompt(a.window);
  await a.window.waitForTimeout(1000);
  writeFileSync(renamedA, readFileSync(renamedA, "utf8").replace("First line.", "First line, outside."));
  for (const device of [a, b]) await expect(device.window.getByTestId("editor").locator(".ProseMirror")).toContainText("First line, outside.", { timeout: 30_000 });
  // Both go on typing; each sees the other's before they leave.
  await typeInto(b.window, " laterB");
  await expect(a.window.getByTestId("editor").locator(".ProseMirror")).toContainText("fromB laterB", { timeout: 30_000 });
  await typeInto(a.window, " laterA");
  for (const device of [a, b]) await expect(device.window.getByTestId("editor").locator(".ProseMirror")).toContainText("fromB laterB laterA", { timeout: 30_000 });
  await expectNoPrompt();
  await leaveApart(a, b, "Follow 1");
  await idleOnBoth([a, b]);
  for (const [device, renamed] of [[a, renamedA], [b, renamedB]] as const) {
    await expect.poll(() => readdirSync(device.vault).filter((name) => name.startsWith("Follow") || name.startsWith("Renamed")).sort(), { timeout: 60_000 }).toEqual(["Follow 1.md", "Renamed.md"]);
    await expect.poll(() => readFileSync(renamed, "utf8"), { timeout: 60_000 }).toContain("Second line. fromB laterB laterA");
    expect(readFileSync(renamed, "utf8")).toContain("First line, outside.");
    expect(readFileSync(renamed, "utf8")).toMatch(/^title: Renamed$/m);
    expect(fileIds(device.userData)["Renamed.md"]).toBe(id);
    expect(conflictCopies(device.vault)).toEqual([]);
  }
  expect(readFileSync(renamedA, "utf8")).toBe(readFileSync(renamedB, "utf8"));
});

test("#kzkvfbg7: an outside write to a renamed live page that can't be mapped keeps one copy, and the session goes on", async () => {
  test.setTimeout(420_000);
  const { a, b, renamedA } = await renamedWhileLive("Unmapped", "Moved");
  const expectNoPrompt = await watchForPrompt(a.window);
  await a.window.waitForTimeout(1000);
  // Tags and text together can't be mapped (L-E3b), as on a page that wasn't renamed.
  const unmappable = readFileSync(renamedA, "utf8").replace(/tags: .*\n/, "tags:\n  - new\n").replace("First line.", "Rewritten.");
  writeFileSync(renamedA, unmappable);
  await expect(a.window.getByTestId("live-outside")).toBeVisible({ timeout: 30_000 });
  const copies = conflictCopies(a.vault);
  expect(copies).toHaveLength(1);
  expect(readFileSync(join(a.vault, copies[0]!), "utf8")).toBe(unmappable);
  await typeInto(a.window, " laterA");
  await expect(b.window.getByTestId("editor").locator(".ProseMirror")).toContainText("fromB laterA", { timeout: 30_000 });
  await expect.poll(() => readFileSync(renamedA, "utf8"), { timeout: 30_000 }).toContain("Second line. fromB laterA");
  await expectNoPrompt();
  for (const device of [a, b]) await expect(device.window.getByTestId("live-with")).toBeVisible();
  expect(conflictCopies(a.vault)).toEqual(copies);
});

test("L-E3b: an outside body edit of a live page merges with the typing, with no prompt", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await openLivePage("Outside");
  // An autosave first, so the outside edit starts from bytes newer than the synced version.
  await typeInto(a.window, " saved");
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toContain(" saved");
  const expectNoPrompt = await watchForPrompt(a.window);
  writeFileSync(file, readFileSync(file, "utf8").replace("First line.", "First line, outside."));
  await typeInto(a.window, " edited");

  // Still live: the autosave goes on from the outside version.
  await expectNoPrompt();
  await expect.poll(() => {
    const text = readFileSync(file, "utf8");
    return text.includes("First line, outside.") && text.includes(" saved edited");
  }, { timeout: 30_000 }).toBe(true);
  await expect(b.window.getByTestId("editor").locator(".ProseMirror")).toContainText("First line, outside.", { timeout: 30_000 });
  await expect(a.window.getByTestId("live-with")).toBeVisible();
  await expect(a.window.getByTestId("live-outside")).toHaveCount(0);
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);

  // One that can't be mapped (tags and text together) still keeps a copy, and says so.
  // Pacing only: a separate write, not one that settles together with the autosave above.
  await a.window.waitForTimeout(1000);
  const unmappable = readFileSync(file, "utf8").replace(/tags: .*\n/, "tags:\n  - new\n").replace("First line, outside.", "Rewritten.");
  writeFileSync(file, unmappable);
  await expect(a.window.getByTestId("live-outside")).toBeVisible({ timeout: 30_000 });
  const copies = conflictCopies(a.vault);
  expect(copies).toHaveLength(1);
  expect(readFileSync(join(a.vault, copies[0]!), "utf8")).toBe(unmappable);
  // Still live: the typed text is saved, without asking.
  await typeInto(a.window, " last");
  await expectNoPrompt();
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toContain(" saved edited last");
  await expect(a.window.getByTestId("live-with")).toBeVisible();
  expect(conflictCopies(a.vault)).toEqual(copies);
  expect(readFileSync(join(a.vault, copies[0]!), "utf8")).toBe(unmappable);
});

test("L-E3b: an outside edit right where you type keeps a copy and the typed text", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await openLivePage("Touching");
  const outside = `${readFileSync(file, "utf8").trimEnd()}\n\nOutside line.\n`;
  // The typing is in the document, not saved yet, when another program appends at the same spot.
  const expectNoPrompt = await watchForPrompt(a.window);
  await typeInto(a.window, " typed");
  expect(readFileSync(file, "utf8")).not.toContain(" typed");
  writeFileSync(file, outside);

  await expect(a.window.getByTestId("live-outside")).toBeVisible({ timeout: 30_000 });
  const copies = conflictCopies(a.vault);
  expect(copies).toHaveLength(1);
  expect(readFileSync(join(a.vault, copies[0]!), "utf8")).toBe(outside);

  // The session goes on, on both devices, and its text is what the page ends with.
  await typeInto(a.window, " more");
  await expect(b.window.getByTestId("editor").locator(".ProseMirror")).toContainText("Second line. typed more", { timeout: 30_000 });
  // Still live: the typed text is saved, without asking.
  await expectNoPrompt();
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toContain("Second line. typed more");
  await expect(a.window.getByTestId("live-with")).toBeVisible();
  await openPage(a.window, "Touching 1");
  await openPage(b.window, "Touching 1");
  for (const path of [file, join(b.vault, "Touching 0.md")]) {
    await expect.poll(() => readFileSync(path, "utf8"), { timeout: 120_000 }).toContain("Second line. typed more");
  }
  expect(readFileSync(join(a.vault, copies[0]!), "utf8")).toBe(outside);
});

test("L-E3b: with nobody typing after a conflict copy, the file goes back to the live page's text", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await openLivePage("Quiet");
  const body = (text: string) => text.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
  const page = body(readFileSync(file, "utf8"));
  expect(page).toBe("First line.\n\nSecond line.");
  // Tags and text together can't be mapped, so this write goes to a copy.
  const outside = readFileSync(file, "utf8").replace(/tags: .*\n/, "tags:\n  - new\n").replace("First line.", "Rewritten.");
  const expectNoPrompt = await watchForPrompt(a.window);
  writeFileSync(file, outside);
  await expect(a.window.getByTestId("live-outside")).toBeVisible({ timeout: 30_000 });

  await expect.poll(() => body(readFileSync(file, "utf8")), { timeout: 30_000 }).toBe(page);
  await expectNoPrompt();
  // Still live, on both devices, with one copy that holds the outside bytes.
  for (const device of [a, b]) {
    await expect(device.window.getByTestId("live-with")).toBeVisible();
    await expect(device.window.getByTestId("editor").locator(".ProseMirror")).toContainText("First line.");
  }
  expect(body(readFileSync(file, "utf8"))).toBe(page);
  // Only the text is the session's: the outside tags stay in the file.
  expect(readFileSync(file, "utf8")).toMatch(/^tags:(\n  - new| \[new\])$/m);
  const copies = conflictCopies(a.vault);
  expect(copies).toHaveLength(1);
  expect(readFileSync(join(a.vault, copies[0]!), "utf8")).toBe(outside);
});

test("#aa4fgpva: a tag added in Gumply during a session reaches both devices, with no copy", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await openLivePage("Prop");
  const other = join(b.vault, "Prop 0.md");
  if (await a.window.getByTestId("property-value-tags").count() === 0) {
    await a.window.getByTestId("property-add").click();
    await a.window.getByTestId("property-add-input").fill("tags");
    await a.window.getByTestId("property-add-input").press("Enter");
  }
  const tags = a.window.getByTestId("property-value-tags").locator("input");
  await tags.fill("new");
  await tags.press("Enter");
  const tagged = /^tags:(\n\s*- new| \[new\])$/m;
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toMatch(tagged);
  await typeInto(a.window, " edited");
  for (const path of [file, other]) await expect.poll(() => readFileSync(path, "utf8"), { timeout: 30_000 }).toContain("Second line. edited");
  await expect(a.window.getByTestId("live-with")).toBeVisible();

  // A leaves and ends the session; B read A's commit while it still held the page.
  await openPage(a.window, "Prop 1");
  await expect(b.window.getByTestId("live-with")).toHaveCount(0, { timeout: 60_000 });
  await expect.poll(() => readFileSync(other, "utf8"), { timeout: 60_000 }).toMatch(tagged);
  await expect(b.window.getByTestId("property-value-tags")).toContainText("new", { timeout: 30_000 });

  // B's next rounds don't put its older page back.
  writeFileSync(join(b.vault, "Poke.md"), "poke\n");
  await expect.poll(() => existsSync(join(a.vault, "Poke.md")), { timeout: 60_000 }).toBe(true);
  await expect.poll(() => readFileSync(file, "utf8") === readFileSync(other, "utf8"), { timeout: 60_000 }).toBe(true);
  expect(readFileSync(file, "utf8")).toMatch(tagged);
  expect(readFileSync(file, "utf8")).toContain("Second line. edited");
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
});

const holdSocket = (app: ElectronApplication, on: boolean) => app.evaluate((_electron, value) => {
  const hold = (globalThis as { __gumplyHoldLiveSocket?: (on: boolean) => void }).__gumplyHoldLiveSocket;
  if (typeof hold !== "function") throw new Error("__gumplyHoldLiveSocket is missing");
  hold(value);
}, on);

/** Every live state the window's pages report, from now on. */
async function recordLiveStates(window: Page): Promise<() => Promise<Array<{ pageId: string; active: boolean }>>> {
  await window.evaluate(() => {
    const seen = window as unknown as { __liveStates: Array<{ pageId: string; active: boolean }> };
    seen.__liveStates = [];
    window.addEventListener("gumply:live-page-state", (event) => {
      const detail = (event as CustomEvent<{ pageId: string; active: boolean }>).detail;
      seen.__liveStates.push({ pageId: detail.pageId, active: detail.active });
    });
  });
  return () => window.evaluate(() => (window as unknown as { __liveStates: Array<{ pageId: string; active: boolean }> }).__liveStates);
}

test("#4qkzg8zp: a page opened with no connection can be edited at once, syncs as usual, and goes live by itself once the connection is back (#5tuxvscu)", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await syncedPages("Offline");
  const editor = (window: Page) => window.getByTestId("editor").locator(".ProseMirror");
  const states = await recordLiveStates(a.window);
  await holdSocket(a.app, true);
  const opened = Date.now();
  await openPage(a.window, "Offline 0");
  await typeInto(a.window, " offline");
  await expect(editor(a.window)).toContainText("Second line. offline");
  // Within a moment, not after the 15 s a hang would take; and it says why it isn't live.
  await expect(a.window.getByTestId("live-unavailable")).toBeVisible({ timeout: 5_000 });
  expect(Date.now() - opened).toBeLessThan(12_000);
  // Saved, and synced as a normal page: B, which hasn't opened it, gets it.
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toContain("Second line. offline");
  await expect.poll(() => readFileSync(join(b.vault, "Offline 0.md"), "utf8"), { timeout: 60_000 }).toContain("Second line. offline");

  // #5tuxvscu: the connection is back, and the page goes live by itself: no reopen, no edit, no
  // focus. The notice goes with it.
  const back = Date.now();
  await holdSocket(a.app, false);
  await expect.poll(async () => (await states()).some((state) => state.pageId === "Offline 0" && state.active), { timeout: 20_000 }).toBe(true);
  console.log(`[5tuxvscu] live again ${Date.now() - back} ms after the connection came back`);
  await expect(a.window.getByTestId("live-unavailable")).toHaveCount(0);
  // Nothing typed offline was lost on the way: it is in the file B has.
  await expect.poll(() => readFileSync(join(b.vault, "Offline 0.md"), "utf8"), { timeout: 60_000 }).toContain("Second line. offline");

  // Live: B joins, and typing goes both ways at once.
  await openLive(b.window, "Offline 0");
  await typeInto(b.window, " fromB");
  await expect(editor(a.window)).toContainText("Second line. offline fromB", { timeout: 30_000 });
  await typeInto(a.window, " fromA");
  await expect(editor(b.window)).toContainText("Second line. offline fromB fromA", { timeout: 30_000 });
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
});

test("#5tuxvscu: a page opened at start-up, and right after a vault switch, goes live by itself", async () => {
  test.setTimeout(480_000);
  const { a, b } = await openLivePage("Start");
  const editor = (window: Page) => window.getByTestId("editor").locator(".ProseMirror");
  // A second vault on A, to switch to and back.
  const other = join(scratch, "a", "other-vault");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "Elsewhere.md"), "Another vault.\n");
  await a.app.close();
  await b.app.close();
  const config = join(a.userData, "gumply-desktop.json");
  const saved = JSON.parse(readFileSync(config, "utf8")) as { recentVaults?: string[] };
  writeFileSync(config, JSON.stringify({ ...saved, recentVaults: [...new Set([...(saved.recentVaults ?? []), a.vault, other])] }));

  // Both start again and open the page at once, before their sync is up.
  const [a2, b2] = await Promise.all([launch("a"), launch("b")]);
  const started = Date.now();
  await Promise.all([openPage(a2.window, "Start 0"), openPage(b2.window, "Start 0")]);
  await expect(a2.window.getByTestId("live-with")).toBeVisible({ timeout: 30_000 });
  await expect(b2.window.getByTestId("live-with")).toBeVisible({ timeout: 30_000 });
  console.log(`[5tuxvscu] start-up: "Live with" on both ${Date.now() - started} ms after the page opened`);
  await typeInto(b2.window, " fromB");
  await expect(editor(a2.window)).toContainText("fromB", { timeout: 15_000 });

  // A switches to the other vault and back, and opens the page at once.
  await a2.window.locator(`[data-testid="vault-rail-item"][data-vault-path="${other}"]`).click();
  await expect.poll(() => titles(a2.window, "/api/pages").catch(() => []), { timeout: 60_000 }).toContain("Elsewhere");
  await a2.window.locator(`[data-testid="vault-rail-item"][data-vault-path="${a.vault}"]`).click();
  await expect.poll(() => titles(a2.window, "/api/pages").catch(() => []), { timeout: 60_000 }).toContain("Start 0");
  const switched = Date.now();
  await openPage(a2.window, "Start 0");
  await expect(a2.window.getByTestId("live-with")).toBeVisible({ timeout: 30_000 });
  console.log(`[5tuxvscu] vault switch: "Live with" ${Date.now() - switched} ms after the page opened`);
  await typeInto(a2.window, " fromA");
  await expect(editor(b2.window)).toContainText("fromB fromA", { timeout: 15_000 });
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
});

test("#icrzufn7: after its room ended, the page rejoins on the next edit", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await openLivePage("Rejoin");
  const editor = (window: Page) => window.getByTestId("editor").locator(".ProseMirror");
  const bStates = await recordLiveStates(b.window);
  const bLog = join(b.userData, "logs", "main.log");
  const bLogged = (code: string) => () => (existsSync(bLog) ? readFileSync(bLog, "utf8").includes(code) : false);
  const tagged = /^tags:(\n\s*- new| \[new\])$/m;
  // A tags the page and makes the last edit, then leaves the page: its close ends the room
  // while B is still on it, and the end commit changes both the tag and the body on disk.
  if (await a.window.getByTestId("property-value-tags").count() === 0) {
    await a.window.getByTestId("property-add").click();
    await a.window.getByTestId("property-add-input").fill("tags");
    await a.window.getByTestId("property-add-input").press("Enter");
  }
  const tags = a.window.getByTestId("property-value-tags").locator("input");
  await tags.fill("new");
  await tags.press("Enter");
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toMatch(tagged);
  await typeInto(a.window, " fromA");
  await expect(editor(b.window)).toContainText("Second line. fromA", { timeout: 30_000 });
  await openPage(a.window, "Rejoin 1");
  await expect(b.window.getByTestId("live-with")).toHaveCount(0, { timeout: 60_000 });
  await expect.poll(async () => (await bStates()).at(-1)?.active, { timeout: 20_000 }).toBe(false);

  // A's end commit with the new tag lands on B's disk before B types.
  const bFile = join(b.vault, "Rejoin 0.md");
  await expect.poll(() => readFileSync(bFile, "utf8"), { timeout: 60_000 }).toMatch(tagged);

  // B's page is a normal one now; typing while A's end commit is newer takes the normal
  // changed-elsewhere prompt. The person chooses Keep mine (their text saved), then the next
  // focus reopens live from the settled page and logs live_reopen_ok.
  await typeInto(b.window, " afterEnd");
  await expect(editor(b.window)).toContainText("Second line. fromA afterEnd", { timeout: 10_000 });
  const prompt = b.window.getByTestId("conflict-keep-mine");
  await expect(prompt).toBeVisible({ timeout: 30_000 });
  console.log("[icrzufn7] rejoin outcome=prompt");
  await prompt.click();
  await expect.poll(() => readFileSync(bFile, "utf8"), { timeout: 30_000 }).toContain("Second line. fromA afterEnd");
  // The overwritten disk version (A's end commit) is kept as one visible synced conflict copy on
  // B, while B's page keeps the text the person chose to keep.
  await expect.poll(() => conflictCopies(b.vault).length, { timeout: 30_000 }).toBe(1);
  const [keptCopy] = conflictCopies(b.vault);
  expect(keptCopy).toMatch(/^Rejoin 0 \(Gumply sync conflict \d{4}-\d{2}-\d{2} \d{6}\)\.md$/);
  const overwritten = readFileSync(join(b.vault, keptCopy!), "utf8");
  expect(overwritten).toMatch(tagged);
  expect(overwritten).toContain("Second line. fromA");
  expect(overwritten).not.toContain("afterEnd");
  expect(readFileSync(bFile, "utf8")).toContain("Second line. fromA afterEnd");
  await b.window.evaluate(() => {
    const el = document.querySelector<HTMLElement>(".ProseMirror");
    el?.blur();
    el?.focus();
  });
  await expect.poll(async () => (await bStates()).at(-1)?.active, { timeout: 20_000 }).toBe(true);
  await expect.poll(bLogged("live_reopen_ok"), { timeout: 10_000 }).toBe(true);

  // B leaves: its room commits the new text; A syncs the page and the visible copy, keeping both
  // versions reachable and one copy on each device.
  await openPage(b.window, "Rejoin 1");
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 60_000 }).toContain("Second line. fromA afterEnd");
  await expect.poll(() => conflictCopies(a.vault), { timeout: 120_000 }).toEqual([keptCopy!]);
  expect(conflictCopies(b.vault)).toEqual([keptCopy!]);
  expect(readFileSync(join(a.vault, keptCopy!), "utf8")).toBe(overwritten);
  expect(readFileSync(bFile, "utf8")).toContain("Second line. fromA afterEnd");
});

test("#89eck9ze: after a room ends, typing right away shows the changed-elsewhere prompt and overwrites nothing", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await openLivePage("AfterEnd");
  const other = join(b.vault, "AfterEnd 0.md");
  const editor = (window: Page) => window.getByTestId("editor").locator(".ProseMirror");
  const tagged = /^tags:(\n\s*- new| \[new\])$/m;
  if (await a.window.getByTestId("property-value-tags").count() === 0) {
    await a.window.getByTestId("property-add").click();
    await a.window.getByTestId("property-add-input").fill("tags");
    await a.window.getByTestId("property-add-input").press("Enter");
  }
  const tags = a.window.getByTestId("property-value-tags").locator("input");
  await tags.fill("new");
  await tags.press("Enter");
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toMatch(tagged);

  // A makes the last edit and leaves: the room ends under B with A's tag in the end commit.
  await typeInto(a.window, " fromA");
  await expect(editor(b.window)).toContainText("fromA", { timeout: 30_000 });
  await openPage(a.window, "AfterEnd 1");
  await expect(b.window.getByTestId("live-with")).toHaveCount(0, { timeout: 60_000 });
  await expect.poll(() => readFileSync(other, "utf8"), { timeout: 60_000 }).toMatch(tagged);

  // B types at once, before its open page has reloaded A's commit. With a newer disk version the
  // normal save hits 409 and B shows the "changed elsewhere" prompt in every case: nothing is
  // overwritten on either device before the person chooses.
  await typeInto(b.window, " rightAfter");
  const prompt = b.window.getByTestId("conflict-keep-mine");
  await expect(prompt).toBeVisible({ timeout: 30_000 });
  expect(readFileSync(other, "utf8")).toMatch(tagged);
  expect(readFileSync(other, "utf8")).not.toContain("rightAfter");
  expect(readFileSync(file, "utf8")).toMatch(tagged);
  await expect(editor(b.window)).toContainText("Second line. fromA rightAfter", { timeout: 30_000 });
  // The person has not chosen: both texts are still intact on both devices. Settle the prompt
  // with Reload so the test leaves no unsaved dialog (the choice itself is not under test here).
  // Cleanup only: Reload discards B's rightAfter from B's editor by design.
  expect(readFileSync(file, "utf8")).toContain("fromA");
  await b.window.getByTestId("conflict-reload").click();
  await expect(prompt).toHaveCount(0, { timeout: 30_000 });
});

test("#89eck9ze body variant: A's post-end body comes through sync; typing shows the prompt and nothing is overwritten unseen", async () => {
  test.setTimeout(420_000);
  const { a, b, file } = await openLivePage("AfterBody");
  const other = join(b.vault, "AfterBody 0.md");
  const editor = (window: Page) => window.getByTestId("editor").locator(".ProseMirror");
  const tagged = /^tags:(\n\s*- new| \[new\])$/m;
  if (await a.window.getByTestId("property-value-tags").count() === 0) {
    await a.window.getByTestId("property-add").click();
    await a.window.getByTestId("property-add-input").fill("tags");
    await a.window.getByTestId("property-add-input").press("Enter");
  }
  const tags = a.window.getByTestId("property-value-tags").locator("input");
  await tags.fill("new");
  await tags.press("Enter");
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 30_000 }).toMatch(tagged);

  await typeInto(a.window, " fromA");
  await expect(editor(b.window)).toContainText("fromA", { timeout: 30_000 });
  await openPage(a.window, "AfterBody 1");
  await expect(b.window.getByTestId("live-with")).toHaveCount(0, { timeout: 60_000 });
  await expect.poll(() => readFileSync(other, "utf8"), { timeout: 60_000 }).toMatch(tagged);

  // A changes the body on A's device after the room ended; sync brings it to B's disk.
  writeFileSync(file, readFileSync(file, "utf8").replace("Second line. fromA", "Second line. fromA A-after-end"));
  await expect.poll(() => readFileSync(other, "utf8"), { timeout: 60_000, intervals: [50] }).toContain("A-after-end");
  await typeInto(b.window, " rightAfter");

  const prompt = b.window.getByTestId("conflict-keep-mine");
  await expect(prompt).toBeVisible({ timeout: 30_000 });
  console.log("[89eck9ze] body variant outcome=prompt");
  // Nothing is overwritten on either device before the person chooses: A's newer body+tag and
  // B's typing are both still there (B's in its editor).
  expect(readFileSync(other, "utf8")).toContain("A-after-end");
  expect(readFileSync(other, "utf8")).toMatch(tagged);
  expect(readFileSync(other, "utf8")).not.toContain("rightAfter");
  expect(readFileSync(file, "utf8")).toContain("A-after-end");
  await expect(editor(b.window)).toContainText("rightAfter", { timeout: 10_000 });
  // The person has not chosen: B's typing stays in B's editor and A's after-end body+tag is still
  // in both A's and B's files. Settle with Reload so no unsaved dialog is left behind; the choice
  // itself is not under test here. Cleanup only: Reload discards B's rightAfter by design.
  expect(readFileSync(other, "utf8")).toMatch(tagged);
  expect(readFileSync(file, "utf8")).toMatch(tagged);
  await b.window.getByTestId("conflict-reload").click();
  await expect(prompt).toHaveCount(0, { timeout: 30_000 });
});

test("#9gq4f5u7: Keep mine writes a visible conflict copy that syncs to the other device", async () => {
  test.setTimeout(420_000);
  const { a, b } = await syncedPages("KeepCopy");
  const bFile = join(b.vault, "KeepCopy 0.md");
  const aFile = join(a.vault, "KeepCopy 0.md");
  const editor = (window: Page) => window.getByTestId("editor").locator(".ProseMirror");
  await openPage(b.window, "KeepCopy 0");
  await expect(editor(b.window)).toContainText("Second line.", { timeout: 30_000 });
  await expect.poll(() => existsSync(bFile), { timeout: 30_000 }).toBe(true);
  // Another program changes B's file after the page was opened, then B types and chooses Keep mine.
  const external = readFileSync(bFile, "utf8").replace("Second line.", "Second line. external");
  writeFileSync(bFile, external);
  await typeInto(b.window, " mine");
  const prompt = b.window.getByTestId("conflict-keep-mine");
  await expect(prompt).toBeVisible({ timeout: 30_000 });
  await prompt.click();
  await expect.poll(() => readFileSync(bFile, "utf8"), { timeout: 30_000 }).toContain("Second line. mine");

  // A visible sync conflict copy sits beside the page with the overwritten bytes; the hidden
  // backup is still kept too.
  await expect.poll(() => conflictCopies(b.vault).length, { timeout: 30_000 }).toBe(1);
  const copy = conflictCopies(b.vault)[0]!;
  expect(copy).toMatch(/^KeepCopy 0 \(Gumply sync conflict \d{4}-\d{2}-\d{2} \d{6}\)\.md$/);
  expect(readFileSync(join(b.vault, copy), "utf8")).toBe(external);
  expect(existsSync(join(b.vault, ".gumply", "conflicts"))).toBe(true);

  // The copy syncs to the other device as an ordinary file, and the page keeps B's text there.
  await expect.poll(() => conflictCopies(a.vault), { timeout: 120_000 }).toContain(copy);
  expect(readFileSync(join(a.vault, copy), "utf8")).toBe(external);
  await expect.poll(() => readFileSync(aFile, "utf8"), { timeout: 120_000 }).toContain("Second line. mine");
});

test("#4qkzg8zp: what is typed right after opening a live page is kept", async () => {
  test.setTimeout(420_000);
  const { a, b } = await syncedPages("Quick");
  const editor = (window: Page) => window.getByTestId("editor").locator(".ProseMirror");
  await openLive(b.window, "Quick 0");
  await typeInto(b.window, " fromB");
  await expect(editor(b.window)).toContainText("Second line. fromB");
  // Keys typed into the page before this open's room state was in.
  await a.window.evaluate(() => {
    const seen = window as unknown as { __keysBefore: number[]; __keys: number };
    seen.__keysBefore = [];
    seen.__keys = 0;
    document.addEventListener("keydown", (event) => {
      if ((event.target as Element | null)?.closest?.(".ProseMirror")) seen.__keys += 1;
    }, true);
    window.addEventListener("gumply:live-page-state", (event) => {
      const detail = (event as CustomEvent<{ pageId: string; active: boolean }>).detail;
      if (detail.pageId === "Quick 0" && detail.active) seen.__keysBefore.push(seen.__keys);
    });
  });
  // Under load a join takes seconds; here it can beat the first key. Make it as slow as there.
  await a.app.evaluate(() => { (globalThis as { __gumplyLiveJoinDelayMs?: number }).__gumplyLiveJoinDelayMs = 3_000; });
  // A types at the end of the first line. B's " fromB" is in the room as updates after its first
  // text: typed at the same spot, the two would land in either order.
  let expected = "First line.";
  const joined = () => a.window.evaluate(() => (window as unknown as { __keysBefore: number[] }).__keysBefore.length);
  for (const [round, word] of [" one", " two", " three"].entries()) {
    await a.window.evaluate(() => { (window as unknown as { __keys: number }).__keys = 0; });
    // No wait for the room, nor for the page to be editable: click and type as soon as its text shows.
    await dismissDialogs(a.window);
    await a.window.getByText("Quick 0", { exact: false }).first().click();
    await expect(editor(a.window)).toContainText("First line.");
    await editor(a.window).click();
    await a.window.keyboard.press("Control+Home");
    await a.window.keyboard.press("End");
    await a.window.keyboard.type(word, { delay: 10 });
    expected += word;
    // #3z2af36d: A shows its own keys at once, but B's text only once this open's room is in (3 s
    // late on purpose, more under a full run's load): wait for that, not for a fixed 5 s.
    await expect.poll(joined, { timeout: 60_000 }).toBeGreaterThanOrEqual(round + 1);
    for (const window of [a.window, b.window]) {
      await expect(editor(window)).toContainText(expected, { timeout: 30_000 });
      await expect(editor(window)).toContainText("Second line. fromB", { timeout: 30_000 });
    }
    await openPage(a.window, "Quick 1");
  }
  // Every open was typed into while it waited, or this test proves nothing.
  const before = await a.window.evaluate(() => (window as unknown as { __keysBefore: number[] }).__keysBefore);
  expect(before.length).toBe(3);
  expect(before.every((keys) => keys > 0), `keys typed before each room came: ${before.join(", ")}`).toBe(true);
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
});

test("#k45ep9f4: a device cut off past the idle time comes back, and what both typed is in the page, with no copy", async () => {
  test.setTimeout(600_000);
  // B reaches the server only through its proxy: its whole connection can be cut (HTTP and live).
  const proxy = await startNetProxy(new URL(syncApiUrl));
  proxies.push(proxy);
  apiUrlFor.set("b", proxy.url);
  const { a, b, file } = await openLivePage("Cut");
  const fileB = join(b.vault, "Cut 0.md");
  const body = (window: Page) => window.getByTestId("editor").locator(".ProseMirror");
  // The page's text, without the other device's caret and its name label.
  const pageText = (window: Page) => body(window).evaluate((element) => {
    const copy = element.cloneNode(true) as HTMLElement;
    for (const caret of copy.querySelectorAll(".ProseMirror-yjs-cursor")) caret.remove();
    return copy.textContent ?? "";
  });

  proxy.mode("cut");
  // Each also deletes a key while B is away (a delete is in no state vector): the deletes merge too.
  await typeInto(a.window, " A-while-B-awayZ");
  await a.window.keyboard.press("Backspace");
  await typeInto(b.window, " B-while-awayY");
  await b.window.keyboard.press("Backspace");
  // Longer than a session's idle end (30 s): the room must still be there when B is back.
  await a.window.waitForTimeout(45_000);
  proxy.mode("pass");

  // B rejoins (its reconnect backs off, so allow for that) and both editors get both texts.
  for (const window of [a.window, b.window]) {
    await expect(body(window)).toContainText("A-while-B-away", { timeout: 120_000 });
    await expect(body(window)).toContainText("B-while-away", { timeout: 120_000 });
    await expect.poll(() => pageText(window), { timeout: 30_000 }).not.toMatch(/awayZ|awayY/);
  }
  await typeInto(a.window, " A-after");
  await typeInto(b.window, " B-after");
  await expect.poll(async () => (await pageText(a.window)) === (await pageText(b.window)), { timeout: 30_000 }).toBe(true);
  for (const word of ["A-after", "B-after"]) await expect(body(a.window)).toContainText(word);

  // Both leave the page: one file on both, with everything, synced, and no copy anywhere.
  await openPage(a.window, "Cut 1");
  await openPage(b.window, "Cut 1");
  await expect.poll(() => existsSync(fileB) && readFileSync(file, "utf8") === readFileSync(fileB, "utf8") && syncedVersion(a.userData, "Cut 0.md") === hashOf(file), { timeout: 120_000 }).toBe(true);
  const text = readFileSync(file, "utf8");
  for (const word of ["A-while-B-away", "B-while-away", "A-after", "B-after"]) expect(text).toContain(word);
  expect(text).not.toMatch(/awayZ|awayY/);
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
});

test("#tazsvybk: a pause longer than the idle time doesn't end a room both devices are in", async () => {
  test.setTimeout(300_000);
  const { a, b, file } = await openLivePage("Pause");
  const fileB = join(b.vault, "Pause 0.md");
  const body = (window: Page) => window.getByTestId("editor").locator(".ProseMirror");

  // Each session this device ends or joins is a line in its log. (A page whose room ended joins a
  // new one at once here, so "Live with" alone can't tell that the room went on.)
  const sessionLines = (userData: string) => {
    const log = join(userData, "logs", "main.log");
    return existsSync(log) ? (readFileSync(log, "utf8").match(/live_history_saved|live_outbox_size/g) ?? []).length : 0;
  };

  await typeInto(a.window, " A-before");
  await expect(body(b.window)).toContainText("A-before", { timeout: 30_000 });
  const before = [a, b].map((device) => sessionLines(device.userData));
  // Longer than the idle end (30 s): A typed last, but B is still on the page.
  await a.window.waitForTimeout(45_000);
  for (const window of [a.window, b.window]) await expect(window.getByTestId("live-with")).toBeVisible();
  expect([a, b].map((device) => sessionLines(device.userData))).toEqual(before);

  // Still one room: what each types now reaches the other at once.
  await typeInto(b.window, " B-after-pause");
  await expect(body(a.window)).toContainText("B-after-pause", { timeout: 10_000 });
  await typeInto(a.window, " A-after-pause");
  await expect(body(b.window)).toContainText("A-after-pause", { timeout: 10_000 });

  await openPage(a.window, "Pause 1");
  await openPage(b.window, "Pause 1");
  await expect.poll(() => existsSync(fileB) && readFileSync(file, "utf8") === readFileSync(fileB, "utf8") && syncedVersion(a.userData, "Pause 0.md") === hashOf(file), { timeout: 120_000 }).toBe(true);
  const text = readFileSync(file, "utf8");
  for (const word of ["A-before", "B-after-pause", "A-after-pause"]) expect(text).toContain(word);
  expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
});

test("#pqr5yrq9: after sleep (a frozen network, then dead connections) the page says so, and typing crosses again on wake", async () => {
  test.setTimeout(600_000);
  // B reaches the server only through its proxy, so its whole network can sleep (HTTP and live).
  const proxy = await startNetProxy(new URL(syncApiUrl));
  proxies.push(proxy);
  apiUrlFor.set("b", proxy.url);
  const { a, b, file } = await openLivePage("Sleep");
  const fileB = join(b.vault, "Sleep 0.md");
  const editorOf = (window: Page) => window.getByTestId("editor").locator(".ProseMirror");
  await typeInto(a.window, " A-before-sleep");
  await expect(editorOf(b.window)).toContainText("A-before-sleep", { timeout: 30_000 });
  // B's page states from here on: it must come back live, not just stop saying it's offline.
  const statesOfB = await b.window.evaluate(() => {
    const seen = window as unknown as { __sleepStates: string[] };
    seen.__sleepStates = [];
    window.addEventListener("gumply:live-page-state", (event) => {
      const detail = (event as CustomEvent<{ active?: boolean; offline?: boolean }>).detail;
      seen.__sleepStates.push(`${detail.active ? "active" : "inactive"}${detail.offline ? "+offline" : ""}`);
    });
  }).then(() => () => b.window.evaluate(() => (window as unknown as { __sleepStates: string[] }).__sleepStates));

  await test.step("sleep", async () => {
    proxy.mode("freeze");
    // The heartbeat finds the silent socket (5 s pings, so within about 10 s) and the page says so.
    await expect(b.window.getByTestId("live-offline")).toBeVisible({ timeout: 20_000 });
    await typeInto(a.window, " A-while-B-sleeps");
    // Long enough for B's reconnects and sync requests to hang in the frozen network too.
    await a.window.waitForTimeout(20_000);
  });

  const woke = Date.now();
  await test.step("wake", async () => {
    proxy.wakeHalfOpen();
    // What powerMonitor's resume does: a handshake begun while asleep is given up, and B reconnects now.
    await b.app.evaluate(() => (globalThis as { __gumplyWakeLiveSocket?: () => void }).__gumplyWakeLiveSocket?.());
    await expect(b.window.getByTestId("live-offline")).toBeHidden({ timeout: 30_000 });
    test.info().annotations.push({ type: "B page states", description: (await statesOfB()).join(" → ") });
    expect((await statesOfB()).at(-1), "B is live again (not ended)").toBe("active");
    await expect(b.window.getByTestId("live-with")).toBeVisible({ timeout: 30_000 });
    await expect(editorOf(b.window)).toContainText("A-while-B-sleeps", { timeout: 30_000 });
  });

  await test.step("typing crosses after wake", async () => {
    await typeInto(b.window, " B-after-wake");
    await typeInto(a.window, " A-after-wake");
    await expect(editorOf(a.window)).toContainText("B-after-wake", { timeout: 30_000 });
    await expect(editorOf(b.window)).toContainText("A-after-wake", { timeout: 30_000 });
    test.info().annotations.push({ type: "crossed after wake", description: `${Math.round((Date.now() - woke) / 1000)} s` });
  });

  await test.step("both leave the page: one synced file, no copy", async () => {
    await openPage(a.window, "Sleep 1");
    await openPage(b.window, "Sleep 1");
    const same = () => existsSync(fileB) && readFileSync(file, "utf8") === readFileSync(fileB, "utf8") && syncedVersion(a.userData, "Sleep 0.md") === hashOf(file);
    await expect.poll(same, { timeout: 120_000 }).toBe(true).catch((error) => {
      // What each device ended with, for the report.
      writeFileSync(test.info().outputPath("files.txt"), `A: ${JSON.stringify(readFileSync(file, "utf8"))}\nB: ${JSON.stringify(existsSync(fileB) ? readFileSync(fileB, "utf8") : null)}\n`);
      throw error;
    });
    const text = readFileSync(file, "utf8");
    for (const word of ["A-before-sleep", "A-while-B-sleeps", "B-after-wake", "A-after-wake"]) expect(text).toContain(word);
    expect([...conflictCopies(a.vault), ...conflictCopies(b.vault)]).toEqual([]);
  });
});

/** Bytes in every live outbox under a device's app data. */
function outboxBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += outboxBytes(path);
    else if (entry.name.endsWith(".outbox")) total += statSync(path).size;
  }
  return total;
}

test("#5tuxvscu: text typed while the room is unreachable, with the app killed before it saves, is kept after the room ends", async () => {
  test.setTimeout(480_000);
  const marker = "typed-before-the-crash";
  const { a, b, file } = await openLivePage("Crash");
  // A's next open of the page saves only after ten minutes, so the kill always comes first.
  await a.window.evaluate(() => { (window as unknown as { __gumplySaveDelayMs?: number }).__gumplySaveDelayMs = 600_000; });
  await openPage(a.window, "Crash 1");
  await openLive(a.window, "Crash 0");

  // The room can't be reached: what A types goes to its outbox only.
  await holdSocket(a.app, true);
  const before = outboxBytes(a.userData);
  await typeInto(a.window, ` ${marker}`);
  await expect.poll(() => outboxBytes(a.userData), { timeout: 20_000 }).toBeGreaterThan(before);
  // The page's live state (`.ydoc`) is written 250 ms after an edit: let it land.
  await a.window.waitForTimeout(1_000);
  expect(readFileSync(file, "utf8")).not.toContain(marker);
  const killed = a.app.process();
  killed.kill("SIGKILL");
  await expect.poll(() => killed.exitCode !== null || killed.signalCode !== null, { timeout: 20_000 }).toBe(true);
  expect(readFileSync(file, "utf8")).not.toContain(marker);

  // B types and leaves: the last editor to leave ends the room.
  const bLog = join(b.userData, "logs", "main.log");
  const ends = () => (readFileSync(bLog, "utf8").match(/live_presence:end_sent/g) ?? []).length;
  const endsBefore = ends();
  await typeInto(b.window, " fromB");
  await openPage(b.window, "Crash 1");
  await expect.poll(ends, { timeout: 30_000 }).toBeGreaterThan(endsBefore);

  // A starts again, gets B's text by the usual sync, and opens the page: a new room.
  const a2 = await launch("a");
  await expect.poll(() => readFileSync(file, "utf8").includes("fromB"), { timeout: 120_000 }).toBe(true);
  await expect.poll(() => syncStateOf(a2.window), { timeout: 120_000 }).toBe("idle");
  await openLive(a2.window, "Crash 0");
  const body = a2.window.getByTestId("editor").locator(".ProseMirror");
  // The typed text is on the page or in a copy beside it, never gone.
  const kept = async () => ((await body.textContent()) ?? "").includes(marker)
    || readdirSync(a.vault).some((name) => name.endsWith(".md") && readFileSync(join(a.vault, name), "utf8").includes(marker));
  await expect.poll(kept, { timeout: 60_000 }).toBe(true);
  expect(readFileSync(join(a.userData, "logs", "main.log"), "utf8")).toMatch(/live_earlier_kept:\d+/);
});
