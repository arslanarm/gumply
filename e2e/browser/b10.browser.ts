import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  importAccountPrivateKey,
  importAccountPublicKey,
  recoveryAesKeyFromWords,
  unwrapAccountPrivateKey,
  type AccountKeyPair,
} from "@gumply/sync-crypto";
import "@gumply/sync-engine"; // Node platform install (test-side desktop A)
import { SyncApiClient } from "@gumply/sync-engine/client";
import { createHttpRemote } from "@gumply/sync-engine/remote";
import { startFirstDevice, type Binding } from "@gumply/sync-engine/onboarding";
import { VaultSync, type LoopParams } from "@gumply/sync-engine/loop";
import { VaultStore } from "../../apps/server/src/vault-store.js";
import { startTestSyncServer } from "../../packages/sync-test-server/src/index.js";
import { startTestIssuer } from "../support/test-issuer.js";

/**
 * B10a: open a server vault in a fresh browser vault and keep it in sync while
 * the tab is open; a tab closed between a local edit and the round finishes on
 * the next open.
 */

const ACCOUNT = "00000000-0000-4000-8000-00000000b10a";
const CLIENT = "gumply-b10-test";
const TEST_URL = process.env.GUMPLY_SYNC_TEST_URL;
const AUTH_URL = process.env.GUMPLY_AUTH_TEST_URL;
if (!TEST_URL || !AUTH_URL) throw new Error("B10 e2e needs the test server and issuer URLs");

async function configure(page: Page): Promise<void> {
  await page.addInitScript((clientId) => {
    localStorage.setItem(
      "gumply:auth-config",
      JSON.stringify({ issuer: `${location.origin}/__auth`, clientId, apiUrl: `${location.origin}/__sync-test` }),
    );
  }, CLIENT);
}

async function signInAndSetUp(page: Page): Promise<string[]> {
  await page.goto("/");
  await page.getByTestId("browser-start-demo").click();
  await page.getByTestId("browser-first-run-continue").click();
  await page.getByTestId("editor-content").waitFor({ state: "visible", timeout: 60_000 });
  await page.getByTestId("settings-button").click();
  await page.getByTestId("settings-account").click();
  await page.getByTestId("browser-account-sign-in").click();
  await page.waitForURL((url) => url.pathname === "/" && !url.search);
  await expect(page.getByTestId("browser-account")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("browser-account-setup-first").click();
  await expect(page.getByTestId("browser-account-recovery-words")).toBeVisible({ timeout: 30_000 });
  const words = await page.getByTestId("browser-account-recovery-words").locator("li").allTextContents();
  const hint = await page.getByTestId("browser-account-recovery-words").textContent();
  const numbers = [...(hint ?? "").matchAll(/\d+/g)].map((match) => Number(match[0]));
  await page.getByTestId("browser-account-confirm-0").fill(words[numbers[numbers.length - 2]! - 1]!);
  await page.getByTestId("browser-account-confirm-1").fill(words[numbers[numbers.length - 1]! - 1]!);
  await page.getByTestId("browser-account-confirm").click();
  await expect(page.getByTestId("browser-account-ready")).toBeVisible({ timeout: 20_000 });
  return words;
}

async function browserMaterial(page: Page): Promise<{ deviceId: string; session: string; accountId: string }> {
  return await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("gumply-keys");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const value = await new Promise<{ deviceId: string; accountId: string; session?: { token: string } }>((resolve, reject) => {
      const request = db.transaction("keys", "readonly").objectStore("keys").get("material");
      request.onsuccess = () => resolve(request.result as { deviceId: string; accountId: string; session?: { token: string } });
      request.onerror = () => reject(request.error);
    });
    db.close();
    return { deviceId: value.deviceId, session: value.session?.token ?? "", accountId: value.accountId };
  });
}

interface Desktop {
  vaultId: string;
  binding: Binding;
  syncDir: string;
  root: string;
  store: VaultStore;
  params: LoopParams;
  close(): Promise<void>;
}

async function createDesktopA(browser: { deviceId: string; session: string }, words: string[]): Promise<Desktop> {
  const dir = await mkdtemp(join(tmpdir(), "gumply-b10-a-"));
  const root = join(dir, "vault");
  await writeFile(join(dir, "seed"), "");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "note.md"), "# Note\n\nhello B10\n");
  const store = new VaultStore(root);
  await store.init();
  const client = new SyncApiClient({
    baseUrl: () => TEST_URL!,
    getAccessToken: async () => "test",
    getDeviceSession: async () => browser.session,
  });
  const { publicKey } = await client.getAccountPublic();
  if (!publicKey) throw new Error("browser setup did not store the account public key");
  const accountPublicKey = Uint8Array.from(Buffer.from(publicKey, "base64"));
  const binding = { accountId: ACCOUNT, accountPublicKey };
  const { blob } = await client.getRecovery();
  if (!blob) throw new Error("no recovery blob");
  const recoveryKey = await recoveryAesKeyFromWords(words.join(" "), binding);
  const pkcs8 = await unwrapAccountPrivateKey(recoveryKey, Uint8Array.from(Buffer.from(blob, "base64")), binding);
  const account: AccountKeyPair = {
    privateKey: await importAccountPrivateKey(pkcs8, false),
    publicKey: await importAccountPublicKey(accountPublicKey),
  };
  const remote = createHttpRemote({
    baseUrl: () => TEST_URL!,
    getAccessToken: async () => "test",
    getDeviceSession: async () => browser.session,
  });
  const syncDir = join(dir, "appdata");
  const first = await startFirstDevice({
    syncDir,
    root,
    remote,
    store,
    accountId: ACCOUNT,
    account,
    author: { account: ACCOUNT, device: browser.deviceId, deviceName: "Desktop A" },
    env: {},
  });
  const params: LoopParams = {
    root,
    bindingDir: join(syncDir, first.binding.bindingId),
    vaultId: first.binding.vaultId,
    remote,
    store,
    vaultKey: first.vaultKey,
    keysByEpoch: new Map([[first.epoch, first.vaultKey]]),
    epoch: first.epoch,
    author: { account: ACCOUNT, device: browser.deviceId, deviceName: "Desktop A" },
  };
  return {
    vaultId: first.binding.vaultId,
    binding: first.binding,
    syncDir,
    root,
    store,
    params,
    close: async () => {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

async function openServerVault(page: Page, vaultId: string): Promise<void> {
  await page.getByTestId("browser-account-close").click();
  // The Worker may still be restarting its sync service; wait until it lists
  // the vault, then reopen the dialog so the UI renders it.
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const listed = await page.evaluate(async (id) => {
      try {
        const facts = (await (globalThis as { __gumplySyncCommand?: (name: string) => Promise<unknown> }).__gumplySyncCommand!("sync.vault.list")) as Array<{ vaultId: string }>;
        return facts.some((fact) => fact.vaultId === id);
      } catch {
        return false;
      }
    }, vaultId);
    if (listed) break;
    await page.waitForTimeout(500);
  }
  await page.getByTestId("settings-button").click();
  await page.getByTestId("settings-account").click();
  await page.getByTestId(`browser-account-open-${vaultId}`).click({ timeout: 20_000 });
  // Open reloads into the new vault; wait for the Worker to be ready.
  await page.waitForFunction(() => Boolean((globalThis as { __gumplyEngineReady?: unknown }).__gumplyEngineReady), null, { timeout: 30_000 });
}

async function waitForPage(page: Page, marker: string): Promise<{ id: string; content: string }> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const found = await page.evaluate(async () => {
      const hook = (globalThis as { __gumplyEngineFetch?: (url: string, init?: RequestInit) => Promise<Response> }).__gumplyEngineFetch;
      if (!hook) return null;
      const response = await hook("/api/pages");
      if (!response.ok) return null;
      const list = (await response.json()) as Array<{ id: string; title: string; updated: string }>;
      return list[0] ?? null;
    });
    if (found) {
      const content = await page.evaluate(async (id: string) => {
        const hook = (globalThis as { __gumplyEngineFetch?: (url: string, init?: RequestInit) => Promise<Response> }).__gumplyEngineFetch!;
        const response = await hook(`/api/pages/${encodeURIComponent(id)}`);
        return ((await response.json()) as { content: string }).content;
      }, found.id);
      if (content.includes(marker)) return { id: found.id, content };
    }
    await page.waitForTimeout(300);
  }
  throw new Error(`page with ${marker} did not arrive`);
}


async function assertVaultKeysProtected(page: Page): Promise<void> {
  const facts = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("gumply-keys");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const material = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const request = db.transaction("keys", "readonly").objectStore("keys").get("material");
      request.onsuccess = () => resolve(request.result as Record<string, unknown>);
      request.onerror = () => reject(request.error);
    });
    db.close();
    const byVault = material.vaultKeys as Map<string, Map<number, CryptoKey>>;
    let keys = 0;
    let allCrypto = true;
    let extractable = false;
    for (const epochs of byVault.values()) {
      for (const key of epochs.values()) {
        keys += 1;
        if (!(key instanceof CryptoKey)) allCrypto = false;
        if (key.extractable) extractable = true;
        try {
          await crypto.subtle.exportKey("raw", key);
          extractable = true;
        } catch {
          // expected
        }
      }
    }
    const hasRawField = Object.entries(material).some(
      ([name, value]) => /vault|private/i.test(name) && (value instanceof Uint8Array || value instanceof ArrayBuffer),
    );
    return { keys, allCrypto, extractable, hasRawField };
  });
  expect(facts.keys).toBeGreaterThan(0);
  expect(facts.allCrypto).toBe(true);
  expect(facts.extractable).toBe(false);
  expect(facts.hasRawField).toBe(false);
}

async function browserFileBytes(page: Page, path: string): Promise<number[]> {
  return await page.evaluate(async (path) => {
    const hook = (globalThis as { __gumplyEngineFetch?: (url: string, init?: RequestInit) => Promise<Response> }).__gumplyEngineFetch!;
    const response = await hook(`/api/files/${path.split("/").map(encodeURIComponent).join("/")}`);
    if (!response.ok) throw new Error(`file ${path}: ${response.status}`);
    return Array.from(new Uint8Array(await response.arrayBuffer()));
  }, path);
}

async function putPage(page: Page, id: string, content: string): Promise<void> {
  await page.evaluate(
    async ({ id, content }) => {
      const hook = (globalThis as { __gumplyEngineFetch?: (url: string, init?: RequestInit) => Promise<Response> }).__gumplyEngineFetch!;
      const current = await hook(`/api/pages/${encodeURIComponent(id)}`);
      const page = (await current.json()) as { updated: string };
      const response = await hook(`/api/pages/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content, expectedUpdated: page.updated }),
      });
      if (!response.ok) throw new Error(`PUT failed ${response.status}`);
    },
    { id, content },
  );
}

test.describe("B10a: synced vaults in the browser", () => {
  test.describe.configure({ timeout: 120_000 });

  const start = async (browser: import("@playwright/test").Browser) => {
    const server = await startTestSyncServer({
      accountId: ACCOUNT,
      port: Number(new URL(TEST_URL!).port),
      auth: {
        verify: async () => ({ subject: "browser" }),
        resolveAccount: async () => ({ id: ACCOUNT }),
        isAllowlisted: async () => true,
      },
    });
    const issuer = await startTestIssuer({ port: Number(new URL(AUTH_URL!).port), path: "/__auth", clientId: CLIENT });
    const context = await browser.newContext();
    const page = await context.newPage();
    await configure(page);
    return { server, issuer, context, page };
  };

  test("B10-1: a vault turned on on desktop A opens in the browser", async ({ browser }) => {
    const { server, issuer, context, page } = await start(browser);
    let desktop: Desktop | null = null;
    try {
      const words = await signInAndSetUp(page);
      desktop = await createDesktopA(await browserMaterial(page), words);
      await openServerVault(page, desktop.vaultId);
      const opened = await waitForPage(page, "hello B10");
      expect(opened.content).toContain("hello B10");
      expect(await browserFileBytes(page, "note.md")).toEqual(Array.from(await readFile(join(desktop.root, "note.md"))));
      await assertVaultKeysProtected(page);
    } finally {
      await desktop?.close();
      await context.close();
      await issuer.close();
      await server.close();
    }
  });

  test("B10-2: edits cross both ways while the tab is open", async ({ browser }) => {
    const { server, issuer, context, page } = await start(browser);
    let desktop: Desktop | null = null;
    try {
      const words = await signInAndSetUp(page);
      desktop = await createDesktopA(await browserMaterial(page), words);
      await openServerVault(page, desktop.vaultId);
      const opened = await waitForPage(page, "hello B10");
      await putPage(page, opened.id, `${opened.content}\nbrowser edit\n`);
      await expect
        .poll(
          async () => {
            await new VaultSync(desktop.params).run();
            return readFile(join(desktop.root, "note.md"), "utf8");
          },
          { timeout: 20_000, intervals: [500] },
        )
        .toContain("browser edit");

      await writeFile(join(desktop.root, "note.md"), `${await readFile(join(desktop.root, "note.md"), "utf8")}desktop edit\n`);
      await new VaultSync(desktop.params).run();
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const afterDesktop = await waitForPage(page, "desktop edit");
      expect(afterDesktop.content).toContain("desktop edit");
    } finally {
      await desktop?.close();
      await context.close();
      await issuer.close();
      await server.close();
    }
  });

  test("B10-4: an edit just before closing finishes on the next open", async ({ browser }) => {
    const { server, issuer, context, page } = await start(browser);
    let desktop: Desktop | null = null;
    try {
      const words = await signInAndSetUp(page);
      desktop = await createDesktopA(await browserMaterial(page), words);
      await openServerVault(page, desktop.vaultId);
      const opened = await waitForPage(page, "hello B10");
      // Go offline before the edit: the round writes the outbox and fails,
      // then the tab closes. The next open must finish it.
      await context.setOffline(true);
      await putPage(page, opened.id, `${opened.content}\nclosed-tab edit\n`);
      // Wait for the offline round to fail (state "error"), which means the
      // outbox is written; nothing can have reached the server.
      await expect
        .poll(
          () =>
            page.evaluate(async () => {
              const state = (await (globalThis as { __gumplySyncCommand?: (name: string) => Promise<unknown> }).__gumplySyncCommand!("sync.state")) as { state?: string };
              return state.state ?? "";
            }),
          { timeout: 20_000, intervals: [250] },
        )
        .toBe("error");
      await new VaultSync(desktop.params).run();
      expect(await readFile(join(desktop.root, "note.md"), "utf8")).not.toContain("closed-tab edit");
      await page.close();
      await context.setOffline(false);
      await new Promise((resolve) => setTimeout(resolve, 2_000));

      const next = await context.newPage();
      await configure(next);
      await next.goto("/");
      await next.waitForTimeout(2_000);
      const deadline = Date.now() + 30_000;
      let content = "";
      while (Date.now() < deadline) {
        await new VaultSync(desktop.params).run();
        content = await readFile(join(desktop.root, "note.md"), "utf8");
        if (content.includes("closed-tab edit")) break;
        await next.waitForTimeout(1000);
      }
      expect(content).toContain("closed-tab edit");
      await next.close();
    } finally {
      await desktop?.close();
      await context.close();
      await issuer.close();
      await server.close();
    }
  });

  test("B10c: a desktop edit reaches the open tab through the WebSocket within 5 s", async ({ browser }) => {
    const { server, issuer, context, page } = await start(browser);
    let desktop: Desktop | null = null;
    try {
      const words = await signInAndSetUp(page);
      desktop = await createDesktopA(await browserMaterial(page), words);
      await openServerVault(page, desktop.vaultId);
      const opened = await waitForPage(page, "hello B10");
      await writeFile(join(desktop.root, "note.md"), `${await readFile(join(desktop.root, "note.md"), "utf8")}socket edit\n`);
      await new VaultSync(desktop.params).run();
      // No poll (30 s) and no focus event: only the Worker socket can deliver this.
      await expect
        .poll(
          () =>
            page.evaluate(async (id) => {
              const hook = (globalThis as { __gumplyEngineFetch?: (url: string, init?: RequestInit) => Promise<Response> }).__gumplyEngineFetch!;
              const response = await hook(`/api/pages/${encodeURIComponent(id)}`);
              return ((await response.json()) as { content: string }).content;
            }, opened.id),
          { timeout: 5_000, intervals: [200] },
        )
        .toContain("socket edit");
    } finally {
      await desktop?.close();
      await context.close();
      await issuer.close();
      await server.close();
    }
  });
})