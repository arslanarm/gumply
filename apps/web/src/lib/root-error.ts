/**
 * Helpers for the root error boundary (#e6zd94ma): a render error must never
 * blank the whole app, and the message must not leak vault content.
 */

const MAX_NAME = 60;

/** A short, safe error name for the error screen: never a message (that could hold vault text). */
export function safeErrorName(error: unknown): string {
  if (error instanceof Error) {
    const name = error.name.trim();
    if (name) return name.slice(0, MAX_NAME);
  }
  return "Error";
}

/**
 * The test-only hook: `?__gumplyRenderCrash` asks for one render error when the
 * app starts. Returns the query string without that parameter, or null when it
 * is absent, so the hook takes itself out of the address bar and a reload recovers.
 */
export function withoutRenderCrash(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!params.has("__gumplyRenderCrash")) return null;
  params.delete("__gumplyRenderCrash");
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}

let pendingCrash = false;

/** Read the test hook from the address bar and clear it before the first render. */
export function requestRenderCrash(): void {
  const clean = withoutRenderCrash(window.location.search);
  if (clean === null) return;
  pendingCrash = true;
  window.history.replaceState(null, "", `${window.location.pathname}${clean}${window.location.hash}`);
}

/**
 * Whether the test hook asked for a render error. It stays on: StrictMode
 * renders twice, and the boundary catches the first throw either way. A reload
 * starts from a clean address bar, so the flag is never set again.
 */
export function renderCrashRequested(): boolean {
  return pendingCrash;
}
