/**
 * The renderer's e2e-only seams. They take effect only when the desktop's preload says this window
 * runs in the e2e mode (`window.gumplyE2eSeams === true`; see apps/desktop/src/e2e-seams.ts, never
 * in a packaged build). Anywhere else, a value set on `window` is ignored.
 */
interface SeamWindow {
  gumplyE2eSeams?: unknown;
  __gumplySaveDelayMs?: unknown;
}

/**
 * #5tuxvscu: `window.__gumplySaveDelayMs`, read when a page opens, makes that page's autosave wait
 * longer, so a test can end the app between the live outbox write and the save without racing it.
 */
export function testSaveDelay(win: unknown = typeof window === "undefined" ? undefined : window): { delay?: number } {
  const seams = win as SeamWindow | undefined;
  if (seams?.gumplyE2eSeams !== true) return {};
  const delay = seams.__gumplySaveDelayMs;
  return typeof delay === "number" && delay > 0 ? { delay } : {};
}
