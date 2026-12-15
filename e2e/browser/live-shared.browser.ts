import { createServer } from "node:net";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import {
  fromBase64,
  importAccountPrivateKey,
  importAccountPublicKey,
  recoveryAesKeyFromWords,
  unwrapAccountPrivateKey,
  unwrapVaultKeyWithKey,
  wrapVaultKey,
  type AccountKeyPair,
} from "@gumply/sync-crypto";
import { SyncApiClient } from "@gumply/sync-engine/client";
import { createHttpRemote } from "@gumply/sync-engine/remote";
import { startTestSyncServer } from "../../packages/sync-test-server/src/index.js";
import { startTestIssuer } from "../support/test-issuer.js";

/**
 * #sy2rben6: two accounts on a shared vault in the browser. The owner has a synced vault and opens
 * a page live; the member (edit or read) opens the same page in their own browser. The member must
 * join the room and follow the owner's edits, including when the owner reloads the page with no
 * new changes (case a), and a read member stays read-only.
 */

const ADA = "00000000-0000-4000-8000-0000000000a1";
const BOB = "00000000-0000-4000-8000-0000000000b2";
const ADA_EMAIL = "ada@example.test";
const BOB_EMAIL = "bob@example.test";
const CLIENT = "gumply-live-shared-test";
const PAGE_TEXT = "Shared plan body";
const TEST_URL = process.env.GUMPLY_SYNC_TEST_URL;
const WEB_PORT = process.env.GUMPLY_BROWSER_WEB_PORT ?? "5291";
const BASE_URL = `http://127.0.0.1:${WEB_PORT}`;
if (!TEST_URL) throw new Error("live shared browser e2e needs the test server URL");

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function configure(page: Page): Promise<void> {
  await page.addInitScript((clientId) => {
    localStorage.setItem(
      "gumply:auth-config",
      JSON.stringify({ issuer: `${location.origin}/__auth`, clientId, apiUrl: `${location.origin}/__sync-test` }),
    );
  }, CLIENT);
}

async function routeAuth(context: BrowserContext, issuerPort: number): Promise<void> {
  await context.route("**/__auth/**", async (route) => {
    const url = new URL(route.request().url());
    const response = await route.fetch({ url: `http://127.0.0.1:${issuerPort}${url.pathname}${url.search}`, maxRedirects: 0 });
    await route.fulfill({ response });
  });
}

async function closeAccountDialog(page: Page): Promise<void> {
  const dialog = page.getByTestId("browser-account");
  await expect(async () => {
    if (await dialog.isVisible()) await page.getByTestId("browser-account-close").click({ timeout: 2_000 });
    await expect(dialog).toBeHidden({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

async function startAccount(page: Page): Promise<string[]> {
  await page.goto("/");
  await page.getByTestId("browser-start-empty").click();
  await page.getByTestId("browser-first-run-continue").click();
  await page.getByTestId("settings-button").waitFor({ state: "visible", timeout: 60_000 });
  await page.getByTestId("settings-button").click();
  await page.getByTestId("settings-account").click();
  await expect(page.getByTestId("browser-account")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("browser-account-sign-in").click();
  await page.waitForURL((url) => url.pathname === "/" && !url.search);
  await expect(page.getByTestId("browser-account")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("browser-account-setup-first").click();
  await expect(page.getByTestId("browser-account-recovery-words")).toBeVisible({ timeout: 30_000 });
  const words = await page.getByTestId("browser-account-recovery-words").locator("li").allTextContents();
  const hint = (await page.getByTestId("browser-account-recovery-words").textContent()) ?? "";
  const numbers = [...hint.matchAll(/\d+/g)].map((match) => Number(match[0]));
  await page.getByTestId("browser-account-confirm-0").fill(words[numbers[numbers.length - 2]! - 1]!);
  await page.getByTestId("browser-account-confirm-1").fill(words[numbers[numbers.length - 1]! - 1]!);
  await page.getByTestId("browser-account-confirm").click();
  await expect(page.getByTestId("browser-account-ready")).toBeVisible({ timeout: 20_000 });
  return words;
}

async function material(page: Page): Promise<{ deviceId: string; session: string; accountId: string }> {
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

async function createLocalPage(page: Page, title: string, content: string): Promise<void> {
  await page.evaluate(async ({ title, content }) => {
    const hook = (globalThis as { __gumplyEngineFetch?: (url: string, init?: RequestInit) => Promise<Response> }).__gumplyEngineFetch!;
    const response = await hook("/api/pages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title, content }),
    });
    if (!response.ok) throw new Error(`create page: ${response.status}`);
  }, { title, content });
}

async function waitForPage(page: Page, marker: string): Promise<string> {
  // A fresh synced vault can take longer than 30 s to download/round under a loaded host.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const id = await page.evaluate(async (text) => {
      const hook = (globalThis as { __gumplyEngineFetch?: (url: string, init?: RequestInit) => Promise<Response> }).__gumplyEngineFetch;
      if (!hook) return null;
      const response = await hook("/api/pages");
      if (!response.ok) return null;
      for (const row of (await response.json()) as Array<{ id: string }>) {
        const page = await hook(`/api/pages/${encodeURIComponent(row.id)}`);
        if (((await page.json()) as { content: string }).content.includes(text)) return row.id;
      }
      return null;
    }, marker);
    if (id) return id;
    await page.waitForTimeout(300);
  }
  throw new Error(`page with ${marker} did not arrive`);
}

async function openServerVault(page: Page, vaultId: string): Promise<void> {
  await closeAccountDialog(page);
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
  await page.waitForFunction(() => Boolean((globalThis as { __gumplyEngineReady?: unknown }).__gumplyEngineReady), null, { timeout: 30_000 });
}

async function openLive(page: Page, pageId: string, editable = true): Promise<void> {
  await page.evaluate((id) => {
    const seen = window as unknown as { __liveActive?: Set<string>; __liveUnavailable?: number };
    seen.__liveActive ??= new Set();
    seen.__liveUnavailable = 0;
    window.addEventListener("gumply:live-page-state", (event) => {
      const detail = (event as CustomEvent<{ pageId?: string; active?: boolean }>).detail;
      if (detail?.pageId === id && detail.active) seen.__liveActive!.add(id);
    });
    window.addEventListener("gumply:live-unavailable", (event) => {
      if ((event as CustomEvent<{ pageId?: string }>).detail?.pageId === id) seen.__liveUnavailable! += 1;
    });
  }, pageId);
  const isLive = () => page.evaluate((id) => (window as unknown as { __liveActive: Set<string> }).__liveActive.has(id), pageId);
  for (let attempt = 0; attempt < 3 && !(await isLive()); attempt += 1) {
    await page.evaluate((id) => {
      (window as unknown as { __liveUnavailable: number }).__liveUnavailable = 0;
      location.hash = "#/";
      setTimeout(() => { location.hash = `#/${encodeURIComponent(id)}`; }, 100);
    }, pageId);
    await expect
      .poll(async () => (await isLive()) || (await page.evaluate(() => (window as unknown as { __liveUnavailable: number }).__liveUnavailable > 0)), { timeout: 30_000 })
      .toBe(true);
    if (!(await isLive())) await page.waitForTimeout(1_000);
  }
  expect(await isLive()).toBe(true);
  await expect(page.getByTestId("editor").locator(".ProseMirror")).toHaveAttribute("contenteditable", String(editable), { timeout: 30_000 });
}

async function accountFromRecovery(words: string[], accountId: string, token: string, session: string): Promise<{ account: AccountKeyPair; accountPublicKey: Uint8Array }> {
  const client = new SyncApiClient({
    baseUrl: () => TEST_URL!,
    getAccessToken: async () => token,
    getDeviceSession: async () => session,
  });
  const { publicKey } = await client.getAccountPublic();
  if (!publicKey) throw new Error("no account public key");
  const accountPublicKey = fromBase64(publicKey);
  const binding = { accountId, accountPublicKey };
  const recoveryKey = await recoveryAesKeyFromWords(words.join(" "), binding);
  const { blob } = await client.getRecovery();
  if (!blob) throw new Error("no recovery blob");
  const pkcs8 = await unwrapAccountPrivateKey(recoveryKey, fromBase64(blob), binding);
  const account: AccountKeyPair = {
    privateKey: await importAccountPrivateKey(pkcs8, false),
    publicKey: await importAccountPublicKey(accountPublicKey),
  };
  return { account, accountPublicKey };
}

function captureLiveLogs(page: Page): string[] {
  const logs: string[] = [];
  page.on("console", (message) => {
    const text = message.text();
    if (text.startsWith("[gumply live]") || text.startsWith("[live]")) logs.push(text);
  });
  return logs;
}

async function sharedVault(browser: Browser): Promise<{
  setUp: (role: "edit" | "read") => Promise<{
    owner: Page;
    member: Page;
    ownerPageId: string;
    memberPageId: string;
    cleanup: () => Promise<void>;
    logs: { owner: string[]; member: string[] };
  }>;
}> {
  const server = await startTestSyncServer({
    accountId: ADA,
    port: Number(new URL(TEST_URL!).port),
    auth: {
      verify: async (token) => {
        if (token === "ada-token" || token.startsWith("access-ada-")) return { subject: "ada" };
        if (token === "bob-token" || token.startsWith("access-bob-")) return { subject: "bob" };
        return { subject: "unknown" };
      },
      resolveAccount: async (identity) => {
        const subject = (identity as { subject: string }).subject;
        return { id: subject === "ada" ? ADA : subject === "bob" ? BOB : "unknown" };
      },
      isAllowlisted: async () => true,
    },
  });
  server.createAccount(BOB);
  server.setAccountEmail(ADA, ADA_EMAIL);
  server.setAccountEmail(BOB, BOB_EMAIL);
  const adaPort = await freePort();
  const bobPort = await freePort();
  const issuerAda = await startTestIssuer({ port: adaPort, path: "/__auth", clientId: CLIENT, publicIssuer: `${BASE_URL}/__auth`, subject: "ada" });
  const issuerBob = await startTestIssuer({ port: bobPort, path: "/__auth", clientId: CLIENT, publicIssuer: `${BASE_URL}/__auth`, subject: "bob" });
  const contexts: BrowserContext[] = [];
  const cleanup = async () => {
    for (const context of contexts) await context.close();
    await issuerAda.close();
    await issuerBob.close();
    await server.close();
  };
  try {
    const ownerContext = await browser.newContext();
    contexts.push(ownerContext);
    await routeAuth(ownerContext, adaPort);
    const owner = await ownerContext.newPage();
    await configure(owner);
    const ownerLogs = captureLiveLogs(owner);
    const ownerWords = await startAccount(owner);
    await closeAccountDialog(owner);
    await createLocalPage(owner, "Shared plan", `${PAGE_TEXT}\n\nHello from Ada`);
    await owner.getByTestId("settings-button").click();
    await owner.getByTestId("settings-sync").click();
    await expect(owner.getByTestId("sync-vault-setup")).toBeVisible({ timeout: 20_000 });
    const turned = await owner.evaluate(async () => {
      try {
        return { ok: true, result: await (globalThis as { __gumplySyncCommand?: (name: string, args?: unknown) => Promise<unknown> }).__gumplySyncCommand!("sync.vault.turnOn", { root: "/vault", confirmNotSynced: true }) };
      } catch (error) {
        return { ok: false, error: String((error as { message?: unknown }).message ?? error), code: (error as { code?: unknown }).code };
      }
    });
    expect(turned.ok, JSON.stringify(turned)).toBe(true);
    await owner.keyboard.press("Escape");
    await expect(owner.getByTestId("sync-dialog")).toHaveCount(0);
    const vaultId = ((turned.result as { vaultId: string }).vaultId);
    const ownerMaterial = await material(owner);
    const ownerAccount = await accountFromRecovery(ownerWords, ADA, "ada-token", ownerMaterial.session);
    const ownerRemote = createHttpRemote({
      baseUrl: () => TEST_URL!,
      getAccessToken: async () => "ada-token",
      getDeviceSession: async () => ownerMaterial.session,
    });
    const info = await ownerRemote.getVaultInfo!(vaultId);
    if (!info) throw new Error("owner vault missing");
    const ownerWrapping = await ownerRemote.getWrapping!(vaultId, info.keyEpoch);
    if (!ownerWrapping) throw new Error("no owner wrapping");
    const vaultKey = await unwrapVaultKeyWithKey({
      wrapped: ownerWrapping,
      recipientPrivateKey: ownerAccount.account.privateKey,
      recipientPublicKey: ownerAccount.accountPublicKey,
      trustedSenderPublicKey: ownerAccount.accountPublicKey,
      vaultId,
      epoch: info.keyEpoch,
    });
    const ownerPageId = await waitForPage(owner, PAGE_TEXT);

    const memberContext = await browser.newContext();
    contexts.push(memberContext);
    await routeAuth(memberContext, bobPort);
    const member = await memberContext.newPage();
    await configure(member);
    const memberLogs = captureLiveLogs(member);
    const memberWords = await startAccount(member);
    const memberMaterial = await material(member);
    await closeAccountDialog(member);

    return {
      setUp: async (role) => {
        // Invite the member and wrap the vault key for them; the member accepts and re-wraps to itself.
        const found = await ownerRemote.lookupAccount!(BOB_EMAIL);
        const invite = await ownerRemote.createInvite!(vaultId, BOB, role);
        const wrappedForBob = await wrapVaultKey({
          vaultKey,
          sender: ownerAccount.account,
          recipientPublicKey: found.publicKey,
          vaultId,
          epoch: info.keyEpoch,
        });
        await ownerRemote.putMemberWrapping!(vaultId, info.keyEpoch, BOB, wrappedForBob);
        const accepted = await fetch(`${TEST_URL}/api/invites/${invite.inviteId}/accept`, {
          method: "POST",
          headers: { authorization: "Bearer bob-token", "x-gumply-device-session": memberMaterial.session },
        });
        expect(accepted.status).toBe(200);
        const memberAccount = await accountFromRecovery(memberWords, BOB, "bob-token", memberMaterial.session);
        const selfWrapped = await wrapVaultKey({
          vaultKey,
          sender: memberAccount.account,
          recipientPublicKey: memberAccount.accountPublicKey,
          vaultId,
          epoch: info.keyEpoch,
        });
        const putSelf = await fetch(`${TEST_URL}/api/vaults/${vaultId}/wrappings/${info.keyEpoch}`, {
          method: "PUT",
          headers: { authorization: "Bearer bob-token", "x-gumply-device-session": memberMaterial.session, "content-type": "application/json" },
          body: JSON.stringify({ blob: Buffer.from(selfWrapped).toString("base64") }),
        });
        expect(putSelf.status).toBe(200);

        await openServerVault(member, vaultId);
        const memberPageId = await waitForPage(member, PAGE_TEXT);
        expect(memberPageId).toBe(ownerPageId);
        return { owner, member, ownerPageId, memberPageId, cleanup, logs: { owner: ownerLogs, member: memberLogs } };
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test.describe("#sy2rben6: shared vault live in the browser", () => {
  test.describe.configure({ timeout: 240_000 });

  test("an edit member joins the owner's live page and stays live across the owner's reload with nothing new", async ({ browser }) => {
    const { setUp } = await sharedVault(browser);
    const run = await setUp("edit");
    try {
      const { owner, member, ownerPageId, memberPageId, logs } = run;
      await openLive(owner, ownerPageId);
      await expect(owner.getByTestId("editor").locator(".ProseMirror")).toContainText(PAGE_TEXT, { timeout: 20_000 });
      await openLive(member, memberPageId);
      await expect(member.getByTestId("live-with")).toBeVisible({ timeout: 20_000 });
      await expect(member.getByTestId("editor").locator(".ProseMirror")).toContainText(PAGE_TEXT);

      // Case (a): the owner reloads the page with nothing new (a rejoin, no new text to send).
      await owner.reload();
      await expect(owner.getByTestId("editor").locator(".ProseMirror")).toContainText(PAGE_TEXT, { timeout: 30_000 });
      await expect(member.getByTestId("live-with")).toBeVisible({ timeout: 20_000 });
      await expect(member.getByTestId("live-unavailable")).toHaveCount(0);
      await owner.getByTestId("editor").locator(".ProseMirror").click();
      await owner.keyboard.press("Control+End");
      await owner.keyboard.type(" after rejoin", { delay: 10 });
      await expect(member.getByTestId("editor").locator(".ProseMirror")).toContainText("after rejoin", { timeout: 40_000 });
      test.info().annotations.push({ type: "live-logs", description: JSON.stringify(logs) });
    } finally {
      await run.cleanup();
    }
  });

  test("a read member joining the shared page first follows the owner and stays read-only", async ({ browser }) => {
    const { setUp } = await sharedVault(browser);
    const run = await setUp("read");
    try {
      const { owner, member, ownerPageId, memberPageId, logs } = run;
      // The reader opens the page first: the room starts empty, the owner's fresh join seeds it.
      await openLive(member, memberPageId, false);
      await openLive(owner, ownerPageId);
      await expect(member.getByTestId("live-with")).toBeVisible({ timeout: 20_000 });
      await expect(member.getByTestId("editor").locator(".ProseMirror")).toContainText(PAGE_TEXT);
      await owner.getByTestId("editor").locator(".ProseMirror").click();
      await owner.keyboard.press("Control+End");
      await owner.keyboard.type(" owner edits", { delay: 10 });
      await expect(member.getByTestId("editor").locator(".ProseMirror")).toContainText("owner edits", { timeout: 40_000 });
      await expect(member.getByTestId("editor").locator(".ProseMirror")).toHaveAttribute("contenteditable", "false");
      // The reader's page follows the room on screen but never writes a local edit: the stored
      // page keeps the synced text (no reader `updated:` save that would clash with the owner).
      await member.waitForTimeout(2_000);
      const stored = await member.evaluate(async (id) => {
        const hook = (globalThis as { __gumplyEngineFetch?: (url: string, init?: RequestInit) => Promise<Response> }).__gumplyEngineFetch!;
        const response = await hook(`/api/pages/${encodeURIComponent(id)}`);
        return (await response.json()) as { content: string; updated: string };
      }, memberPageId);
      expect(stored.content).toContain(PAGE_TEXT);
      expect(stored.content).not.toContain("owner edits");
      test.info().annotations.push({ type: "live-logs", description: JSON.stringify(logs) });
    } finally {
      await run.cleanup();
    }
  });
});
