import { expect, test } from "@playwright/test";
import { startTestIssuer } from "../support/test-issuer.js";
import { startTestSyncServer } from "../../packages/sync-test-server/src/index.js";

/**
 * B8: browser sign-in and the browser as a device.
 * B8-1 no key is extractable and nothing key-like is in localStorage;
 * B8-2 the browser appears in Devices and a revoke gives `device_removed`;
 * B8-3 a shared-computer context leaves no keys or tokens for the next context;
 * B8-5 the test issuer's PKCE flow against `/auth/callback` on the test origin.
 */

const ACCOUNT = "00000000-0000-4000-8000-00000000b8b8";
const CLIENT = "gumply-web-test";
const TEST_URL = process.env.GUMPLY_SYNC_TEST_URL;
const AUTH_URL = process.env.GUMPLY_AUTH_TEST_URL;
if (!TEST_URL || !AUTH_URL) throw new Error("browser auth e2e needs the test server and issuer URLs");

async function configure(page: import("@playwright/test").Page): Promise<void> {
  await page.addInitScript((clientId) => {
    localStorage.setItem(
      "gumply:auth-config",
      JSON.stringify({ issuer: `${location.origin}/__auth`, clientId, apiUrl: `${location.origin}/__sync-test` }),
    );
  }, CLIENT);
}

async function startApp(page: import("@playwright/test").Page): Promise<void> {
  await page.goto("/");
  await page.getByTestId("browser-start-demo").click();
  await page.getByTestId("browser-first-run-continue").click();
  await page.getByTestId("editor-content").waitFor({ state: "visible", timeout: 60_000 });
}

async function openAccount(page: import("@playwright/test").Page): Promise<void> {
  await page.getByTestId("settings-button").click();
  await page.getByTestId("settings-account").click();
  await expect(page.getByTestId("browser-account")).toBeVisible();
}

async function signIn(page: import("@playwright/test").Page, shared = false): Promise<void> {
  await openAccount(page);
  if (shared) await page.getByTestId("browser-account-shared").check();
  await page.getByTestId("browser-account-sign-in").click();
  await page.waitForURL((url) => url.pathname === "/" && !url.search);
  await expect(page.getByTestId("browser-account")).toBeVisible({ timeout: 30_000 });
}

async function setupFirstDevice(page: import("@playwright/test").Page): Promise<string[]> {
  await page.getByTestId("browser-account-setup-first").click();
  await expect(page.getByTestId("browser-account-recovery-words")).toBeVisible({ timeout: 30_000 });
  const words = await page.getByTestId("browser-account-recovery-words").locator("li").allTextContents();
  expect(words).toHaveLength(12);
  const hint = await page.getByTestId("browser-account-recovery-words").textContent();
  // The card also says "these 12 words"; the confirm indices are the last two numbers.
  const numbers = [...(hint ?? "").matchAll(/\d+/g)].map((match) => Number(match[0]));
  expect(numbers.length).toBeGreaterThanOrEqual(2);
  const a = numbers[numbers.length - 2]!;
  const b = numbers[numbers.length - 1]!;
  await page.getByTestId("browser-account-confirm-0").fill(words[a - 1]!);
  await page.getByTestId("browser-account-confirm-1").fill(words[b - 1]!);
  await page.getByTestId("browser-account-confirm").click();
  await expect(page.getByTestId("browser-account-ready")).toBeVisible({ timeout: 20_000 });
  return words;
}

interface StoredKeyFacts {
  deviceId: string;
  sessionToken: string;
  nonExtractable: boolean;
  storage: Record<string, string>;
}

async function inspectStorage(page: import("@playwright/test").Page): Promise<StoredKeyFacts> {
  return await page.evaluate(async () => {
    const open = (name: string) =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const read = (db: IDBDatabase, store: string, key: string) =>
      new Promise<unknown>((resolve, reject) => {
        const request = db.transaction(store, "readonly").objectStore(store).get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const db = await open("gumply-keys");
    const material = (await read(db, "keys", "material")) as
      | {
          deviceId: string;
          accountPrivateKey?: CryptoKey;
          devicePrivateKey: CryptoKey;
          deviceAuthPrivateKey: CryptoKey;
          deviceWrapSecretKey: CryptoKey;
          session?: { token: string };
        }
      | undefined;
    db.close();
    if (!material) throw new Error("no key material");
    const keys = [material.accountPrivateKey, material.devicePrivateKey, material.deviceAuthPrivateKey, material.deviceWrapSecretKey].filter(
      (key): key is CryptoKey => Boolean(key),
    );
    let nonExtractable = true;
    for (const key of keys) {
      try {
        await crypto.subtle.exportKey("pkcs8", key);
        nonExtractable = false;
      } catch {
        // expected
      }
      try {
        await crypto.subtle.exportKey("raw", key);
        nonExtractable = false;
      } catch {
        // expected
      }
    }
    const storage: Record<string, string> = {};
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)!;
      storage[key] = localStorage.getItem(key) ?? "";
    }
    return { deviceId: material.deviceId, sessionToken: material.session?.token ?? "", nonExtractable, storage };
  });
}

test("B8-5/B8-1/B8-2: PKCE sign-in, non-extractable keys, and a revoked device", async ({ browser }) => {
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
  const violations: string[] = [];
  page.on("console", (message) => {
    if (message.text().includes("Content Security Policy")) violations.push(message.text());
  });
  try {
    await configure(page);
    await startApp(page);
    await signIn(page);
    await setupFirstDevice(page);

    const facts = await inspectStorage(page);
    expect(facts.nonExtractable).toBe(true);
    expect(facts.deviceId).not.toBe("");
    for (const [key, value] of Object.entries(facts.storage)) {
      expect(value, key).not.toMatch(/PRIVATE KEY|privateKey|begin|refreshToken|accessToken|"kty"/);
    }

    const devices = server.devices(ACCOUNT);
    expect(devices.some((device) => device.id === facts.deviceId)).toBe(true);

    // Revoke this browser from outside (as the desktop's Devices list would).
    const revoked = await fetch(`${TEST_URL}/api/devices/${facts.deviceId}`, {
      method: "DELETE",
      headers: { authorization: "Bearer test", "x-gumply-device-session": facts.sessionToken },
    });
    expect(revoked.status).toBe(200);

    await page.getByTestId("browser-account-check-devices").click();
    await expect(page.getByTestId("browser-account-state")).toContainText(/removed|удал/i, { timeout: 15_000 });
    expect(violations).toEqual([]);
  } finally {
    await context.close();
    await issuer.close();
    await server.close();
  }
});

test("B8-3: shared computer leaves no keys or tokens for the next context", async ({ browser }) => {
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
  try {
    await configure(page);
    await startApp(page);
    await signIn(page, true);
    await setupFirstDevice(page);
    await expect(page.getByTestId("browser-account-sign-out")).toBeVisible();
  } finally {
    await context.close();
  }

  const next = await browser.newContext();
  const check = await next.newPage();
  await configure(check);
  await check.goto("/");
  const leftovers = await check.evaluate(async () => {
    const read = async (name: string, store: string, key: string): Promise<unknown> => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const value = await new Promise<unknown>((resolve, reject) => {
        const request = db.transaction(store, "readonly").objectStore(store).get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return value;
    };
    const hasAuthDb = (await indexedDB.databases()).some((db) => db.name === "gumply-auth");
    const hasKeysDb = (await indexedDB.databases()).some((db) => db.name === "gumply-keys");
    return {
      auth: hasAuthDb ? await read("gumply-auth", "session", "current") : null,
      keys: hasKeysDb ? await read("gumply-keys", "keys", "material") : null,
      sharedFlag: sessionStorage.getItem("gumply:shared-computer"),
      localStorageKeys: Object.keys(localStorage).filter((key) => key !== "gumply:auth-config" && /key|token|auth|session|refresh|access/i.test(key)),
    };
  });
  await next.close();
  await issuer.close();
  await server.close();
  expect(leftovers.auth ?? null).toBeNull();
  expect(leftovers.keys ?? null).toBeNull();
  expect(leftovers.sharedFlag).toBeNull();
  expect(leftovers.localStorageKeys).toEqual([]);
});
test("B8: a second browser joins with the recovery key and appears as another device", async ({ browser }) => {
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
  const first = await browser.newContext();
  const second = await browser.newContext();
  try {
    const page = await first.newPage();
    await configure(page);
    await startApp(page);
    await signIn(page);
    const words = await setupFirstDevice(page);

    const other = await second.newPage();
    await configure(other);
    await startApp(other);
    await signIn(other);
    await expect(other.getByTestId("browser-account-state")).toContainText(/recovery|восстанов/i);
    await other.getByTestId("browser-account-recovery-input").fill(words.join(" "));
    await other.getByTestId("browser-account-recover").click();
    await expect(other.getByTestId("browser-account-ready")).toBeVisible({ timeout: 30_000 });
    expect(server.devices(ACCOUNT).length).toBe(2);
  } finally {
    await first.close();
    await second.close();
    await issuer.close();
    await server.close();
  }
});
