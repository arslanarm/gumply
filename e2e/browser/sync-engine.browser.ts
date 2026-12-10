import { expect, test } from "@playwright/test";

/**
 * B9-2: run the sync engine on the browser platform inside a Worker (B1's shim
 * build), and check the browser ports: the streaming blob-id HMAC against the
 * WebCrypto reference, the Worker filesystem round trip, zlib, and a pure core
 * function. Chromium locally; Firefox in CI.
 */
test("the sync engine runs on browser ports in a Worker", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const worker = new Worker("/sync-engine-worker.js");
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent) => {
        const data = event.data as { type?: string; error?: string };
        if (data.type === "error") reject(new Error(data.error ?? "worker error"));
        else resolve(event.data as Record<string, unknown>);
      };
      worker.onerror = (event) => reject(new Error(event.message));
      worker.postMessage({ type: "run" });
    });
  });

  expect(result.type).toBe("result");
  expect(result.hmacMatches).toBe(true);
  expect(result.fsRoundTrip).toBe(true);
  expect(result.zlibRoundTrip).toBe(true);
  expect(result.manifestPath).toBe("a/b.md");
  expect(String(result.digest)).toMatch(/^b[A-Za-z0-9_-]/);
});
