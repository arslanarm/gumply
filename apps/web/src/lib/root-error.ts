/**
 * Helpers for the root error boundary (#e6zd94ma): a render error must never
 * blank the whole app, the message must not leak vault content, and Reload
 * must not loop back into the page that just failed.
 */
import { pageIdFromHash } from "./routing.js";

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
 * A crash survives a reload only in this tab's storage: after `Reload` the
 * boundary must not reload straight back into the page that just failed (the
 * desktop app reopens the last page too). 30 s is well past the boot time.
 */
const CRASH_MARKER = "gumply:root-error";
const CRASH_WINDOW_MS = 30_000;

function defaultStorage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null; // blocked storage: no marker, no worse than before
  }
}

/** Remember that the app crashed just now, so the next Reload can go somewhere safe. */
export function rememberRenderCrash(storage: Storage | null = defaultStorage(), now = Date.now()): void {
  try {
    storage?.setItem(CRASH_MARKER, String(now));
  } catch {
    // A crashed app does not need another error from storage.
  }
}

/** Whether a crash was remembered moments ago (i.e. Reload already failed). */
export function renderCrashIsRecent(storage: Storage | null = defaultStorage(), now = Date.now()): boolean {
  try {
    const raw = storage?.getItem(CRASH_MARKER);
    if (!raw) return false;
    const at = Number(raw);
    return Number.isFinite(at) && at <= now && now - at <= CRASH_WINDOW_MS;
  } catch {
    return false;
  }
}

export function forgetRenderCrash(storage: Storage | null = defaultStorage()): void {
  try {
    storage?.removeItem(CRASH_MARKER);
  } catch {
    // Nothing to do.
  }
}
