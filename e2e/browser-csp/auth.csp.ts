import { createServer } from "node:net";
import { expect, test } from "@playwright/test";
import { startTestIssuer } from "../support/test-issuer.js";
import { startTestSyncServer } from "../../packages/sync-test-server/src/index.js";

/**
 * B8-4: sign in, set up this browser as a device, and see zero CSP reports
 * under the shipped policy. The test issuer and sync API are same-origin paths,
 * fulfilled through Playwright routes from local test servers, so the page
 * only ever requests `'self'`.
 */

const PORT = Number(process.env.GUMPLY_CSP_PORT);
if (!PORT) throw new Error("GUMPLY_CSP_PORT must be set by the CSP config");
const BASE = `http://127.0.0.1:${PORT}`;
const ACCOUNT = "00000000-0000-4000-8000-00000000c5c5";
const CLIENT = "gumply-csp-test";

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

test("B8-4: sign-in and device setup produce no CSP violations", async ({ browser }) => {
  const authPort = await freePort();
  const syncPort = await freePort();
  const issuer = await startTestIssuer({ port: authPort, path: "/__auth", clientId: CLIENT, publicIssuer: `${BASE}/__auth` });
  const server = await startTestSyncServer({
    accountId: ACCOUNT,
    port: syncPort,
    auth: {
      verify: async () => ({ subject: "browser" }),
      resolveAccount: async () => ({ id: ACCOUNT }),
      isAllowlisted: async () => true,
    },
  });
  const context = await browser.newContext();
  await context.addInitScript((clientId) => {
    localStorage.setItem(
      "gumply:auth-config",
      JSON.stringify({ issuer: `${location.origin}/__auth`, clientId, apiUrl: `${location.origin}/__sync-test` }),
    );
    document.addEventListener("securitypolicyviolation", (event) => {
      const violation = event as SecurityPolicyViolationEvent;
      const list = JSON.parse(sessionStorage.getItem("__gumplyCsp") ?? "[]") as unknown[];
      list.push({ directive: violation.violatedDirective, blocked: violation.blockedURI });
      sessionStorage.setItem("__gumplyCsp", JSON.stringify(list));
    });
  }, CLIENT);
  await context.route("**/__auth/**", async (route) => {
    const url = new URL(route.request().url());
    // Keep the authorize redirect: the browser must follow it to /auth/callback.
    const response = await route.fetch({ url: `http://127.0.0.1:${authPort}${url.pathname}${url.search}`, maxRedirects: 0 });
    await route.fulfill({ response });
  });
  await context.route("**/__sync-test/**", async (route) => {
    const url = new URL(route.request().url());
    const response = await route.fetch({
      url: `http://127.0.0.1:${syncPort}${url.pathname.replace(/^\/__sync-test/, "")}${url.search}`,
    });
    await route.fulfill({ response });
  });
  const page = await context.newPage();
  try {
    await page.goto("/", { waitUntil: "load" });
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
    expect(words).toHaveLength(12);
    const hint = await page.getByTestId("browser-account-recovery-words").textContent();
    const numbers = [...(hint ?? "").matchAll(/\d+/g)].map((match) => Number(match[0]));
    const a = numbers[numbers.length - 2]!;
    const b = numbers[numbers.length - 1]!;
    await page.getByTestId("browser-account-confirm-0").fill(words[a - 1]!);
    await page.getByTestId("browser-account-confirm-1").fill(words[b - 1]!);
    await page.getByTestId("browser-account-confirm").click();
    await expect(page.getByTestId("browser-account-ready")).toBeVisible({ timeout: 20_000 });

    // B10c: a same-origin WebSocket under the shipped CSP. The static test
    // server has no ws route, so the socket fails/closes; no violation may fire.
    await page.evaluate(async () => {
      const url = `${location.origin.replace(/^http/, "ws")}/api/ws?ticket=csp-test`;
      await new Promise<void>((resolve) => {
        const socket = new WebSocket(url);
        const done = () => {
          try {
            socket.close();
          } catch {
            // already closed
          }
          resolve();
        };
        socket.onopen = done;
        socket.onerror = done;
        socket.onclose = done;
        setTimeout(done, 1_500);
      });
    });

    const violations = await page.evaluate(() => JSON.parse(sessionStorage.getItem("__gumplyCsp") ?? "[]"));
    expect(violations).toEqual([]);
    expect(server.devices(ACCOUNT).length).toBeGreaterThan(0);
  } finally {
    await context.close();
    await issuer.close();
    await server.close();
  }
});
