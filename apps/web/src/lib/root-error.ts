/**
 * Helpers for the root error boundary (#e6zd94ma): a render error must never
 * blank the whole app, the message must not leak vault content, and Reload
 * must not loop back into the page that just failed.
 */
import { clearLastPage, requestLandingPageNextStart } from "./page-appearance.js";
import { flushAllSaves } from "./pending-saves.js";
import { pageIdFromHash } from "./routing.js";
import { startupVaultPath } from "./ui-state.js";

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
 * The test-only hook: `?__gumplyRenderCrash` asks for one render error, and
 * `?__gumplyRenderCrashAt=<page id>` only on that page. Returns the query
 * string without either parameter, or null when neither is present, so the
 * hook takes itself out of the address bar and a reload comes back clean.
 */
export function withoutRenderCrash(search: string): string | null {
  const params = new URLSearchParams(search);
  const any = params.has("__gumplyRenderCrash");
  const at = params.get("__gumplyRenderCrashAt");
  if (!any && at === null) return null;
  params.delete("__gumplyRenderCrash");
  params.delete("__gumplyRenderCrashAt");
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}

let pendingCrash: "any" | string | null = null;

/** Read the test hook from the address bar and clear it before the first render. */
export function requestRenderCrash(): void {
  const clean = withoutRenderCrash(window.location.search);
  if (clean === null) return;
  const params = new URLSearchParams(window.location.search);
  pendingCrash = params.has("__gumplyRenderCrash") ? "any" : params.get("__gumplyRenderCrashAt");
  window.history.replaceState(null, "", `${window.location.pathname}${clean}${window.location.hash}`);
}

/**
 * Whether the test hook asked for a render error. It stays on: StrictMode
 * renders twice, and the boundary catches the first throw either way. A reload
 * starts from a clean address bar, so the flag is never set again.
 */
export function renderCrashRequested(): boolean {
  if (pendingCrash === "any") return true;
  if (pendingCrash === null) return false;
  return pageIdFromHash(window.location.hash) === pendingCrash;
}

/**
 * Reload from the error screen always goes to the start instead of straight
 * back into the page that just failed (#kxgqmcmd). It also forgets the last
 * page and asks the next start to use the landing page, so neither the last
 * page nor a chosen startup page can reopen the crashed one.
 *
 * The desktop mirrors `gumply:*` to `/api/ui/state` with a short debounce; a
 * reload would drop that request, so flush before reloading. Injectable for
 * the unit test.
 */
export interface CrashReloadDeps {
  clearLastPage?: () => void;
  requestLandingPage?: () => void;
  flush?: () => Promise<unknown>;
  /** Point the address at the start page before reloading (no navigation yet). */
  goHome?: () => void;
  reload?: () => void;
}

export async function reloadAfterCrash(deps: CrashReloadDeps = {}): Promise<void> {
  const clear = deps.clearLastPage ?? (() => clearLastPage(startupVaultPath));
  const requestLanding = deps.requestLandingPage ?? requestLandingPageNextStart;
  const flush = deps.flush ?? (() => flushAllSaves(2000));
  const goHome =
    deps.goHome ??
    (() => window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#/`));
  const reload = deps.reload ?? (() => window.location.reload());
  clear();
  requestLanding();
  try {
    await flush();
  } catch {
    // Reload anyway: a preference is never worth an error screen that cannot move.
  }
  goHome();
  reload();
}
