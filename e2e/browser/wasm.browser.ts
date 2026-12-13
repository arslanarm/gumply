import { expect, test } from '@playwright/test';

/**
 * #w7jv4dwx (Rust phase 0): the app's Rust smoke crate, as WASM, loads and
 * answers in each browser. The vectors are FNV-1a's published ones, the same
 * as the crate's own Rust tests and the Node unit test.
 */
test('the Rust smoke module loads in the app and returns the known hashes', async ({ page }) => {
  await page.goto('/', { waitUntil: 'load' });
  await page.waitForFunction(() => typeof (window as unknown as { __gumplyWasmSmoke?: unknown }).__gumplyWasmSmoke === 'function');
  const hashes = await page.evaluate(async () => {
    const smoke = await (window as unknown as { __gumplyWasmSmoke: () => Promise<{ fnv1a32(bytes: Uint8Array): number }> }).__gumplyWasmSmoke();
    return [smoke.fnv1a32(new Uint8Array()), smoke.fnv1a32(new TextEncoder().encode('a')), smoke.fnv1a32(new TextEncoder().encode('foobar'))];
  });
  expect(hashes).toEqual([0x811c9dc5, 0xe40c292c, 0xbf9cf968]);
});
