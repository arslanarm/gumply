import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import * as Y from "yjs";
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import { exportAccountPrivateKey, exportAccountPublicKey, frameKeyFor, fromBase64, generateAccountKeyPair } from "@gumply/sync-crypto";
import "@gumply/sync-engine"; // Node platform install (the desktop device here)
import WebSocket from "ws";
import { SyncApiClient, deviceSessionMessage } from "@gumply/sync-engine/client";
import { createHttpRemote } from "@gumply/sync-engine/remote";
import { startFirstDevice } from "@gumply/sync-engine/onboarding";
import { loadIndex } from "@gumply/sync-engine/local-index";
import { startLiveSession, type LivePage, type LiveSession } from "@gumply/sync-engine/live/live-sessions";
import { createLiveOutbox } from "@gumply/sync-engine/live/live-outbox";
import { runExistingDeviceLink } from "../../apps/desktop/src/sync/device-link.js";
import { startDeviceSocket, type DeviceSocket } from "../../apps/desktop/src/sync/device-socket.js";
import { VaultStore } from "../../apps/server/src/vault-store.js";
import { startTestSyncServer } from "../../packages/sync-test-server/src/index.js";
import { startTestIssuer } from "../support/test-issuer.js";

/**
 * #rhvuk939: live editing in the browser. Browsers join the same rooms as the desktop, as
 * other devices of the account: two browsers on one page both type and see each other's text
 * and caret; a desktop device (the desktop's own live session code and `ws` device socket, run
 * here outside Electron) and a browser do the same.
 *
 * Helpers below follow b10.browser.ts (a spec file can't import another's without running its
 * tests twice).
 */

const ACCOUNT = "00000000-0000-4000-8000-0000000071be";
const CLIENT = "gumply-live-browser-test";
const TEST_URL = process.env.GUMPLY_SYNC_TEST_URL;
const AUTH_URL = process.env.GUMPLY_AUTH_TEST_URL;
if (!TEST_URL || !AUTH_URL) throw new Error("live browser e2e needs the test server and issuer URLs");

const PAGE_TEXT = "Shared plan";

async function configure(page: Page): Promise<void> {
  await page.addInitScript((clientId) => {
    localStorage.setItem(
      "gumply:auth-config",
      JSON.stringify({ issuer: `${location.origin}/__auth`, clientId, apiUrl: `${location.origin}/__sync-test` }),
    );
  }, CLIENT);
}

async function closeAccountDialog(page: Page): Promise<void> {
  const dialog = page.getByTestId("browser-account");
  await expect(async () => {
    if (await dialog.isVisible()) await page.getByTestId("browser-account-close").click({ timeout: 2_000 });
    await expect(dialog).toBeHidden({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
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

/** The synced page's id, once its text has arrived in this browser. */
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

/** A desktop device of the account, with the vault turned on and the page in it. */
async function createDesktopDevice(server: Awaited<ReturnType<typeof startTestSyncServer>>) {
  const dir = await mkdtemp(join(tmpdir(), "gumply-live-browser-"));
  const root = join(dir, "vault");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "plan.md"), `# Plan\n\n${PAGE_TEXT}\n`);
  const account = await generateAccountKeyPair();
  const accountPublic = await exportAccountPublicKey(account);
  const accountPrivate = await exportAccountPrivateKey(account);
  const device = await generateAccountKeyPair();
  const auth = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const deviceId = server.registerDevice(ACCOUNT, {
    name: "Desktop A",
    publicKey: await exportAccountPublicKey(device),
    authPublicKey: new Uint8Array(await crypto.subtle.exportKey("raw", auth.publicKey)),
    established: true,
  });
  let session = "";
  const client = new SyncApiClient({ baseUrl: () => TEST_URL!, getAccessToken: async () => "test", getDeviceSession: async () => session });
  const challenge = await client.challenge(deviceId);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "Ed25519" }, auth.privateKey, deviceSessionMessage(challenge.challenge, ACCOUNT, deviceId) as unknown as BufferSource),
  );
  session = (await client.openSession(deviceId, challenge.challenge, Buffer.from(signature).toString("base64"))).token;
  await client.putAccountPublic(Buffer.from(accountPublic).toString("base64"));
  const store = new VaultStore(root);
  await store.init();
  const remote = createHttpRemote({ baseUrl: () => TEST_URL!, getAccessToken: async () => "test", getDeviceSession: async () => session });
  const first = await startFirstDevice({
    syncDir: join(dir, "appdata"),
    root,
    remote,
    store,
    accountId: ACCOUNT,
    account,
    author: { account: ACCOUNT, device: deviceId, deviceName: "Desktop A" },
    env: {},
  });
  const index = await loadIndex(join(dir, "appdata", first.binding.bindingId, "index.json"));
  const fileId = index.rows.find((row) => row.path === "plan.md")?.fileId;
  if (!fileId) throw new Error("plan.md has no file id");
  return {
    dir,
    vaultId: first.binding.vaultId,
    vaultKey: first.vaultKey,
    epoch: first.epoch,
    fileId,
    deviceId,
    session,
    accountPrivate,
    close: () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}
type Desktop = Awaited<ReturnType<typeof createDesktopDevice>>;

function listenLinkEvents(session: string): { next: () => Promise<{ rid: string }>; stop: () => void } {
  const socket = new WebSocket(`${TEST_URL!.replace(/^http/, "ws")}/api/ws`, {
    headers: { authorization: "Bearer test", "x-gumply-device-session": session },
  });
  const queue: Array<{ rid: string }> = [];
  const waiters: Array<(value: { rid: string }) => void> = [];
  socket.on("message", (data, binary) => {
    if (binary) return;
    const event = JSON.parse(String(data)) as { event?: string; rid?: string };
    if (event.event !== "link.updated" || !event.rid) return;
    const waiter = waiters.shift();
    if (waiter) waiter({ rid: event.rid });
    else queue.push({ rid: event.rid });
  });
  return {
    next: () => (queue.length ? Promise.resolve(queue.shift()!) : new Promise((resolve) => waiters.push(resolve))),
    stop: () => socket.close(),
  };
}

const usedRids = new Set<string>();

/** A fresh browser signs in and becomes a device of the account, approved by the desktop. */
async function linkBrowser(browser: Browser, server: Awaited<ReturnType<typeof startTestSyncServer>>, desktop: Desktop, links: ReturnType<typeof listenLinkEvents>) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await configure(page);
  await page.goto("/");
  // This helper links the browser and opens the desktop's vault; the local demo vault and its
  // editor are not used. Start empty (the demo path has its own first-run test) and wait for the
  // app's settings button: the demo seed's file writes are not part of this fixture.
  await page.getByTestId("browser-start-empty").click();
  await page.getByTestId("browser-first-run-continue").click();
  await page.getByTestId("settings-button").waitFor({ state: "visible", timeout: 60_000 });
  await page.getByTestId("settings-button").click();
  await page.getByTestId("settings-account").click();
  await page.getByTestId("browser-account-sign-in").click();
  await page.waitForURL((url) => url.pathname === "/" && !url.search);
  await expect(page.getByTestId("browser-account-link")).toBeVisible({ timeout: 30_000 });
  let provideCode: (code: string) => void = () => undefined;
  const codePromise = new Promise<string>((resolve) => { provideCode = resolve; });
  await page.getByTestId("browser-account-link").click();
  // Every step of an earlier link is an event too: take this browser's request.
  let event = await links.next();
  while (usedRids.has(event.rid)) event = await links.next();
  usedRids.add(event.rid);
  const raw = server.linkTransport(ACCOUNT, desktop.deviceId);
  const transport = {
    ...raw,
    start: (pkN: string) => raw.start(fromBase64(pkN)),
    commit: (rid: string, pkE: string, commitment: string) => raw.commit(rid, fromBase64(pkE), fromBase64(commitment)),
    nonce: (rid: string, nN: string) => raw.nonce(rid, fromBase64(nN)),
    reveal: (rid: string, nE: string) => raw.reveal(rid, fromBase64(nE)),
    payload: (rid: string, ct: string) => raw.payload(rid, fromBase64(ct)),
  };
  const view = (await transport.view(event.rid)) as { newDeviceId: string };
  const approved = runExistingDeviceLink({
    transport,
    accountId: ACCOUNT,
    deviceId: desktop.deviceId,
    rid: event.rid,
    accountPrivatePkcs8: desktop.accountPrivate,
    newDeviceId: view.newDeviceId,
    deviceName: "Desktop A",
    requestedAt: new Date().toISOString(),
    approve: async () => true,
    readCode: () => codePromise,
  });
  await expect(page.getByTestId("browser-account-link-state")).toContainText(/\d{3} \d{3}/, { timeout: 20_000 });
  provideCode(((await page.getByTestId("browser-account-link-state").textContent()) ?? "").match(/\d{3} \d{3}/)?.[0] ?? "");
  expect((await approved).ok).toBe(true);
  await expect(page.getByTestId("browser-account-ready")).toBeVisible({ timeout: 20_000 });
  await openServerVault(page, desktop.vaultId);
  return { context, page, pageId: await waitForPage(page, PAGE_TEXT) };
}

/**
 * Open the page in the editor and wait until it is live. A page opened before the Worker's socket
 * is up is a normal page until it is opened again (as on the desktop): then open it again.
 */
async function openLive(page: Page, pageId: string): Promise<void> {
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
  await expect(page.getByTestId("editor").locator(".ProseMirror")).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
}

async function typeAtEnd(page: Page, text: string): Promise<void> {
  await page.getByTestId("editor").locator(".ProseMirror").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text, { delay: 10 });
}

/** The desktop's live session code over its `ws` device socket, with a plain Yjs page. */
class DesktopPeer implements LivePage {
  doc = new Y.Doc();
  awareness = new Awareness(this.doc);
  readonly awarenessFrom = new Set<string>();
  private readonly handlers = new Set<(update: Uint8Array, origin: unknown) => void>();
  private socket: DeviceSocket | null = null;
  private session: LiveSession | null = null;
  private outboxDir = "";
  private beat: ReturnType<typeof setInterval> | null = null;

  async join(desktop: Desktop): Promise<void> {
    this.outboxDir = await mkdtemp(join(tmpdir(), "gumply-live-peer-"));
    const socket = startDeviceSocket({
      baseUrl: () => TEST_URL!,
      getAccessToken: async () => "test",
      getDeviceSession: async () => desktop.session,
      onText: () => undefined,
      log: () => undefined,
    });
    this.socket = socket;
    await expect.poll(() => socket.isOpen(), { timeout: 15_000 }).toBe(true);
    const frameKey = await frameKeyFor(desktop.vaultKey, desktop.vaultId);
    this.session = startLiveSession({
      socket,
      identity: { account: ACCOUNT, device: desktop.deviceId, deviceName: "Desktop A" },
      vaultId: desktop.vaultId,
      fileId: desktop.fileId,
      page: this,
      outbox: createLiveOutbox({ dir: this.outboxDir, vaultId: desktop.vaultId, fileId: desktop.fileId, keyForEpoch: async () => frameKey }),
      frameKey: async () => ({ epoch: desktop.epoch, key: frameKey }),
      seedAllowed: false,
      onAwareness: (info) => { this.awarenessFrom.add(info.device); },
    });
    await this.session.start();
    // As the desktop's editor does: its awareness is renewed every 15 s while the page is open.
    this.beat = setInterval(() => this.session?.awareness(encodeAwarenessUpdate(this.awareness, [this.doc.clientID])), 15_000);
  }

  resetTo(state: Uint8Array): void {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state, "remote");
    this.awareness.destroy();
    this.doc.destroy();
    this.doc = doc;
    this.awareness = new Awareness(doc);
    for (const handler of this.handlers) this.doc.on("update", handler);
  }
  applyUpdate(update: Uint8Array): void {
    Y.applyUpdate(this.doc, update, "remote");
  }
  onLocalUpdate(listener: (update: Uint8Array) => void): () => void {
    const handler = (update: Uint8Array, origin: unknown) => { if (origin !== "remote") listener(update); };
    this.handlers.add(handler);
    this.doc.on("update", handler);
    return () => {
      this.handlers.delete(handler);
      this.doc.off("update", handler);
    };
  }

  text(): string {
    return this.doc.getXmlFragment("prosemirror").toString();
  }

  /** A paragraph typed at the end, and the caret left in it. */
  type(text: string): void {
    const fragment = this.doc.getXmlFragment("prosemirror");
    const paragraph = new Y.XmlElement("paragraph");
    const run = new Y.XmlText();
    run.insert(0, text);
    paragraph.insert(0, [run]);
    fragment.push([paragraph]);
    const at = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(run, text.length));
    this.awareness.setLocalStateField("user", { name: "Desktop A", color: "#E5484D" });
    this.awareness.setLocalStateField("cursor", { anchor: at, head: at });
    this.session?.awareness(encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
  }

  async close(): Promise<void> {
    if (this.beat) clearInterval(this.beat);
    this.session?.stop();
    this.socket?.stop();
    if (this.outboxDir) await rm(this.outboxDir, { recursive: true, force: true });
  }
}

test.describe("#rhvuk939: live editing in the browser", () => {
  test.describe.configure({ timeout: 240_000 });

  const start = async () => {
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
    return { server, issuer };
  };

  test("L-B1: two browsers on one page both type and see each other's text and caret", async ({ browser }) => {
    const { server, issuer } = await start();
    let desktop: Desktop | null = null;
    let links: ReturnType<typeof listenLinkEvents> | null = null;
    const contexts: Array<import("@playwright/test").BrowserContext> = [];
    try {
      desktop = await createDesktopDevice(server);
      links = listenLinkEvents(desktop.session);
      const a = await linkBrowser(browser, server, desktop, links);
      contexts.push(a.context);
      const b = await linkBrowser(browser, server, desktop, links);
      contexts.push(b.context);
      expect(b.pageId).toBe(a.pageId);

      await openLive(a.page, a.pageId);
      await openLive(b.page, b.pageId);
      await typeAtEnd(a.page, " typed in A");
      await expect(b.page.getByTestId("editor").locator(".ProseMirror")).toContainText("typed in A", { timeout: 15_000 });
      await typeAtEnd(b.page, " typed in B");
      await expect(a.page.getByTestId("editor").locator(".ProseMirror")).toContainText("typed in B", { timeout: 15_000 });
      await expect(b.page.getByTestId("editor").locator(".ProseMirror")).toContainText("typed in A");
      // Each sees the other's caret, and who is on the page.
      await expect(a.page.getByTestId("editor").locator(".ProseMirror-yjs-cursor")).not.toHaveCount(0, { timeout: 15_000 });
      await expect(b.page.getByTestId("editor").locator(".ProseMirror-yjs-cursor")).not.toHaveCount(0, { timeout: 15_000 });
      await expect(a.page.getByTestId("live-with")).toBeVisible({ timeout: 15_000 });
      await expect(b.page.getByTestId("live-with")).toBeVisible({ timeout: 15_000 });
    } finally {
      links?.stop();
      for (const context of contexts) await context.close();
      await desktop?.close();
      await issuer.close();
      await server.close();
    }
  });

  test("L-B2: a browser and a desktop device on one page both type and see each other's text and caret", async ({ browser }) => {
    const { server, issuer } = await start();
    let desktop: Desktop | null = null;
    let links: ReturnType<typeof listenLinkEvents> | null = null;
    let context: import("@playwright/test").BrowserContext | null = null;
    const peer = new DesktopPeer();
    try {
      desktop = await createDesktopDevice(server);
      links = listenLinkEvents(desktop.session);
      const a = await linkBrowser(browser, server, desktop, links);
      context = a.context;
      // The browser starts the room from its page; the desktop joins it.
      await openLive(a.page, a.pageId);
      await peer.join(desktop);
      await expect.poll(() => peer.text(), { timeout: 15_000 }).toContain(PAGE_TEXT);

      await typeAtEnd(a.page, " typed in the browser");
      await expect.poll(() => peer.text(), { timeout: 15_000 }).toContain("typed in the browser");
      await a.page.getByTestId("editor").locator(".ProseMirror").click();
      await expect.poll(() => peer.awarenessFrom.size, { timeout: 15_000 }).toBeGreaterThan(0);

      peer.type("typed on the desktop");
      await expect(a.page.getByTestId("editor").locator(".ProseMirror")).toContainText("typed on the desktop", { timeout: 15_000 });
      await expect(a.page.getByTestId("editor").locator(".ProseMirror-yjs-cursor")).toContainText("Desktop A", { timeout: 15_000 });
    } finally {
      await peer.close();
      links?.stop();
      await context?.close();
      await desktop?.close();
      await issuer.close();
      await server.close();
    }
  });

  test("#tazsvybk: a pause longer than the idle time doesn't end the browser's room while the desktop is in it", async ({ browser }) => {
    test.setTimeout(180_000);
    const { server, issuer } = await start();
    let desktop: Desktop | null = null;
    let links: ReturnType<typeof listenLinkEvents> | null = null;
    let context: import("@playwright/test").BrowserContext | null = null;
    const peer = new DesktopPeer();
    try {
      desktop = await createDesktopDevice(server);
      links = listenLinkEvents(desktop.session);
      const a = await linkBrowser(browser, server, desktop, links);
      context = a.context;
      await openLive(a.page, a.pageId);
      await peer.join(desktop);
      await expect.poll(() => peer.text(), { timeout: 15_000 }).toContain(PAGE_TEXT);

      // The browser types last, then nobody types for longer than the idle end (30 s).
      await typeAtEnd(a.page, " before the pause");
      await expect.poll(() => peer.text(), { timeout: 15_000 }).toContain("before the pause");
      await a.page.waitForTimeout(45_000);
      await expect(a.page.getByTestId("live-with")).toBeVisible();

      // Still one room, both ways.
      peer.type("desktop after the pause");
      await expect(a.page.getByTestId("editor").locator(".ProseMirror")).toContainText("desktop after the pause", { timeout: 10_000 });
      await typeAtEnd(a.page, " browser after the pause");
      await expect.poll(() => peer.text(), { timeout: 10_000 }).toContain("browser after the pause");
    } finally {
      await peer.close();
      links?.stop();
      await context?.close();
      await desktop?.close();
      await issuer.close();
      await server.close();
    }
  });

  test("L-B4 #acbkcdbh: the browser's network goes and comes back: the page says so, and typing crosses again within seconds, with no copy", async ({ browser }) => {
    const { server, issuer } = await start();
    let desktop: Desktop | null = null;
    let links: ReturnType<typeof listenLinkEvents> | null = null;
    let context: import("@playwright/test").BrowserContext | null = null;
    const peer = new DesktopPeer();
    try {
      desktop = await createDesktopDevice(server);
      links = listenLinkEvents(desktop.session);
      const a = await linkBrowser(browser, server, desktop, links);
      context = a.context;
      const body = a.page.getByTestId("editor").locator(".ProseMirror");
      await openLive(a.page, a.pageId);
      await peer.join(desktop);
      await expect.poll(() => peer.text(), { timeout: 15_000 }).toContain(PAGE_TEXT);
      await typeAtEnd(a.page, " before-offline");
      await expect.poll(() => peer.text(), { timeout: 15_000 }).toContain("before-offline");

      // The network goes: the page says live editing is paused, and the browser's typing is kept.
      await context.setOffline(true);
      await expect(a.page.getByTestId("live-offline")).toBeVisible({ timeout: 10_000 });
      peer.type("desktop-while-offline");
      await typeAtEnd(a.page, " browser-while-offline");
      // Long enough for the reconnect's backoff to grow (tries at about 1, 3, 7, 15, 31, 63 s): back
      // online at about 45 s, only the page's `online` brings it back within the checks below.
      await a.page.waitForTimeout(45_000);
      expect(peer.text()).not.toContain("browser-while-offline");

      // It comes back: live again within seconds, and what both typed is on both.
      await context.setOffline(false);
      const back = Date.now();
      await expect(a.page.getByTestId("live-offline")).toBeHidden({ timeout: 6_000 });
      await expect(body).toContainText("desktop-while-offline", { timeout: 15_000 });
      await expect.poll(() => peer.text(), { timeout: 15_000 }).toContain("browser-while-offline");
      peer.type("desktop-after");
      await typeAtEnd(a.page, " browser-after");
      await expect(body).toContainText("desktop-after", { timeout: 15_000 });
      await expect.poll(() => peer.text(), { timeout: 15_000 }).toContain("browser-after");
      test.info().annotations.push({ type: "crossed after online", description: `${Math.round((Date.now() - back) / 1000)} s` });
      // Nothing went to a conflict copy ("… (sync conflict …)"): after the rounds that follow the
      // reconnect, the vault's page list has no copy of the page.
      await a.page.waitForTimeout(5_000);
      await expect(a.page.getByTestId("sidebar")).not.toContainText(/sync conflict/i);
    } finally {
      await peer.close();
      links?.stop();
      await context?.close();
      await desktop?.close();
      await issuer.close();
      await server.close();
    }
  });

  test("#icrzufn7: a browser page opened while offline joins by itself once the connection is back", async ({ browser }) => {
    const { server, issuer } = await start();
    let desktop: Desktop | null = null;
    let links: ReturnType<typeof listenLinkEvents> | null = null;
    let context: import("@playwright/test").BrowserContext | null = null;
    const peer = new DesktopPeer();
    try {
      desktop = await createDesktopDevice(server);
      links = listenLinkEvents(desktop.session);
      const a = await linkBrowser(browser, server, desktop, links);
      context = a.context;
      await a.page.evaluate((id) => {
        const seen = window as unknown as { __liveActive?: boolean };
        seen.__liveActive = false;
        window.addEventListener("gumply:live-page-state", (event) => {
          const detail = (event as CustomEvent<{ pageId?: string; active?: boolean }>).detail;
          if (detail?.pageId === id && detail.active) seen.__liveActive = true;
        });
      }, a.pageId);
      const isLive = () => a.page.evaluate(() => Boolean((window as unknown as { __liveActive?: boolean }).__liveActive));
      // Leave the page, go offline, then open it again while the connection is down.
      await a.page.evaluate(() => { location.hash = "#/"; });
      await a.page.waitForTimeout(150);
      await context.setOffline(true);
      await a.page.waitForTimeout(500);
      await a.page.evaluate((id) => { location.hash = `#/${encodeURIComponent(id)}`; }, a.pageId);
      await expect(a.page.getByTestId("live-unavailable")).toBeVisible({ timeout: 15_000 });
      expect(await isLive()).toBe(false);

      // Back online: the page retries by itself and joins the room, with no reopen. Firefox can
      // miss the short offline→online transition's event after several contexts; ensure it fires.
      await context.setOffline(false);
      await a.page.evaluate(() => { window.dispatchEvent(new Event("online")); });
      await expect.poll(isLive, { timeout: 30_000 }).toBe(true);
      await expect(a.page.getByTestId("live-unavailable")).toHaveCount(0);
      await peer.join(desktop);
      await expect.poll(() => peer.text(), { timeout: 15_000 }).toContain(PAGE_TEXT);
      await typeAtEnd(a.page, " after-reconnect");
      await expect.poll(() => peer.text(), { timeout: 15_000 }).toContain("after-reconnect");
    } finally {
      await peer.close();
      links?.stop();
      await context?.close();
      await desktop?.close();
      await issuer.close();
      await server.close();
    }
  });

  // In Firefox an outbox write takes hundreds of ms: with each key waiting for it before being sent,
  // the last deletion arrived ~2.8 s after the key was released.
  test("#ew4nn2je: holding Backspace in the browser reaches the desktop as fast as it is typed", async ({ browser }) => {
    test.setTimeout(180_000);
    const { server, issuer } = await start();
    let desktop: Desktop | null = null;
    let links: ReturnType<typeof listenLinkEvents> | null = null;
    let context: import("@playwright/test").BrowserContext | null = null;
    const peer = new DesktopPeer();
    try {
      desktop = await createDesktopDevice(server);
      links = listenLinkEvents(desktop.session);
      const a = await linkBrowser(browser, server, desktop, links);
      context = a.context;
      await openLive(a.page, a.pageId);
      await peer.join(desktop);
      await expect.poll(() => peer.text(), { timeout: 15_000 }).toContain(PAGE_TEXT);

      const line = "7".repeat(60);
      await typeAtEnd(a.page, ` keep${line}`);
      await expect.poll(() => peer.text(), { timeout: 30_000 }).toContain(`keep${line}`);
      // A held key repeats about 30 times a second.
      for (let i = 0; i < line.length; i += 1) await a.page.keyboard.press("Backspace", { delay: 0 }).then(() => a.page.waitForTimeout(33));
      const released = Date.now();
      // Every deletion is there once the paragraph ends right after "keep" again.
      await expect.poll(() => peer.text(), { timeout: 60_000, intervals: [20] }).toContain("keep</paragraph>");
      const lag = Date.now() - released;
      test.info().annotations.push({ type: "last deletion at the desktop after release", description: `${lag} ms` });
      expect(lag).toBeLessThan(500);
    } finally {
      await peer.close();
      links?.stop();
      await context?.close();
      await desktop?.close();
      await issuer.close();
      await server.close();
    }
  });

  test("L-B3: turned off in this browser, the page stays a normal page", async ({ browser }) => {
    const { server, issuer } = await start();
    let desktop: Desktop | null = null;
    let links: ReturnType<typeof listenLinkEvents> | null = null;
    let context: import("@playwright/test").BrowserContext | null = null;
    try {
      desktop = await createDesktopDevice(server);
      links = listenLinkEvents(desktop.session);
      const a = await linkBrowser(browser, server, desktop, links);
      context = a.context;
      await a.page.getByTestId("settings-button").click();
      await a.page.getByTestId("settings-account").click();
      await a.page.getByTestId("browser-account-live").uncheck();
      await closeAccountDialog(a.page);
      // The switch applies to pages opened from now on; the page already open may be live.
      // Reload, so this browser starts with the switch off, and watch every live state from the first.
      const states: unknown[] = [];
      await a.page.exposeFunction("__liveState", (state: unknown) => { states.push(state); });
      await a.page.addInitScript(() => {
        window.addEventListener("gumply:live-page-state", (event) => void (window as unknown as { __liveState: (s: unknown) => void }).__liveState((event as CustomEvent).detail));
      });
      await a.page.reload();
      await a.page.getByTestId("settings-button").click();
      await a.page.getByTestId("settings-account").click();
      await expect(a.page.getByTestId("browser-account-live")).not.toBeChecked({ timeout: 30_000 });
      await closeAccountDialog(a.page);
      await a.page.evaluate((id) => {
        location.hash = `#/${encodeURIComponent(id)}`;
      }, a.pageId);
      await expect(a.page.getByTestId("editor").locator(".ProseMirror")).toContainText(PAGE_TEXT, { timeout: 30_000 });
      await expect(a.page.getByTestId("editor").locator(".ProseMirror")).toHaveAttribute("contenteditable", "true");
      await typeAtEnd(a.page, " plain edit");
      await a.page.waitForTimeout(2_000);
      expect(states.some((state) => (state as { active?: boolean }).active === true)).toBe(false);
      await expect(a.page.getByTestId("live-with")).toHaveCount(0);
    } finally {
      links?.stop();
      await context?.close();
      await desktop?.close();
      await issuer.close();
      await server.close();
    }
  });
});
