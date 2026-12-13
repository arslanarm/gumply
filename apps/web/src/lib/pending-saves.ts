/**
 * Never lose the last edits when the page goes away (#3t6v62cb, D14).
 *
 * Every open editor (a page's autosave, a board's) registers a saver here.
 * - Tab hidden (`visibilitychange`): flush normally; the tab may never come back.
 * - Reload, close, navigation away (`beforeunload`, then `pagehide`): send
 *   what is pending right now with a keepalive request, which outlives the
 *   page. Only when that's impossible (too big, a conflict, a failed save) the
 *   browser asks "Leave site?".
 * - The desktop app calls `window.__gumplyFlush()` before closing a window,
 *   quitting or switching vaults; it resolves once the server confirmed (at
 *   most `timeout` ms) with a report: whether everything is saved and, if
 *   not, which savers weren't (#ms44vnit).
 *
 * UI preferences (`gumply:*` keys) are a best-effort saver: flushed with the
 * rest, but never counted as unsaved work, so a preference written while
 * the app closes (a board's viewport) can't hold up quitting (#ms44vnit).
 */

export interface PendingSaver {
  /** What it saves, for reports ("page", "board", "ui-state"). */
  kind?: string;
  /** Flushed with the rest, but never unsaved work: nothing asks before losing it. */
  bestEffort?: boolean;
  /** Edits newer than the last confirmed save. */
  isDirty(): boolean;
  /** The last save failed or conflicted. */
  hasFailed(): boolean;
  /** #7d6eqecd: the failure is a conflict (someone else changed it); optional, absent means no. */
  hasConflict?(): boolean;
  /** Write now; resolves when done (failures are reported by the saver). */
  flush(): Promise<void>;
  /** Synchronous keepalive send; false when it couldn't be sent. */
  flushOnExit(): boolean;
}

const savers = new Set<PendingSaver>();

/**
 * A random id for one editor's saves (`writer` in spec/api): the server lets
 * only the editor that made its last write send the version that write
 * replaced (a save that left while that write was in flight).
 */
export function newWriterId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function registerSaver(saver: PendingSaver): () => void {
  savers.add(saver);
  return () => {
    savers.delete(saver);
  };
}

/**
 * #5tuxvscu: a closed editor's saver. Its last write (`dispose` sends it) is still waited for, so a
 * flush asked for meanwhile (quit, a live page's release) waits for it too.
 *
 * #pwr9v7dx, by how that write ends:
 * - While it is out, the saver is best-effort: flushed, never unsaved work. A write that is merely
 *   slow must not make quit, close or a vault switch ask (a modal nobody answers holds the app).
 * - Saved: the saver goes.
 * - Failed: its text isn't on disk (§1.1), so it is unsaved work again, logged as
 *   `page_save_failed_closed`. The next flush (quit, a vault switch) retries it and asks if it still
 *   fails; the saver goes once a retry lands.
 * - Never settled: the wait is bounded; after `timeoutMs` the saver goes, logged as
 *   `page_save_unsettled`. A live page's room is then not proven to be in the file, and its text is
 *   kept as a copy. If it fails after that, nothing asks any more; that is logged as
 *   `page_save_failed_after_bound` (#7d6eqecd), not as a saver still asked about.
 */
export function retireSaver(
  autosave: { dispose(): void; flush(): Promise<unknown> },
  saver: PendingSaver,
  unregister: () => void,
  timeoutMs = EXIT_FLUSH_TIMEOUT,
): void {
  saver.bestEffort = true;
  const unsaved = () => saver.isDirty() || saver.hasFailed();
  let gone = false;
  const timer = setTimeout(() => {
    gone = true;
    console.warn("[saves] page_save_unsettled");
    unregister();
  }, timeoutMs);
  autosave.dispose();
  void autosave.flush().catch(() => undefined).finally(() => {
    if (gone) {
      if (unsaved()) console.warn("[saves] page_save_failed_after_bound");
      return;
    }
    clearTimeout(timer);
    if (!unsaved()) {
      unregister();
      return;
    }
    console.warn("[saves] page_save_failed_closed");
    saver.bestEffort = false;
    const flush = saver.flush.bind(saver);
    saver.flush = () => flush().finally(() => { if (!unsaved()) unregister(); });
  });
}

/** Savers holding work that isn't on disk (best-effort ones never count). */
function unsavedSavers(): PendingSaver[] {
  return [...savers].filter((saver) => !saver.bestEffort && (saver.isDirty() || saver.hasFailed()));
}

export function hasUnsavedChanges(): boolean {
  return unsavedSavers().length > 0;
}

/**
 * How long close, quit and a vault switch wait for saves to be confirmed
 * (#8zc7xkgq): a slow-but-fine save on a busy machine must not look like a
 * failure ("couldn't be saved"); a really stuck one still does.
 */
export const EXIT_FLUSH_TIMEOUT = 10_000;

/** What a flush did (#ms44vnit): the desktop app says why it asks before closing. */
export interface FlushReport {
  saved: boolean;
  /** How long the flush took, in ms. */
  ms: number;
  /** The wait ran out before every saver finished. */
  timedOut: boolean;
  /** The savers still holding unsaved work. */
  /** `conflict` (#7d6eqecd) is new; the desktop app reads a report without it as before. */
  unsaved: Array<{ kind: string; dirty: boolean; failed: boolean; conflict: boolean }>;
}

/** Flush everything and wait (at most `timeout`); report what isn't saved. */
export async function flushAllSavesReport(timeout = 3000): Promise<FlushReport> {
  const started = performance.now();
  const all = Promise.all([...savers].map((saver) => saver.flush().catch(() => undefined)));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    all.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeout);
    }),
  ]);
  clearTimeout(timer);
  const unsaved = unsavedSavers().map((saver) => ({
    kind: saver.kind ?? "editor",
    dirty: saver.isDirty(),
    failed: saver.hasFailed(),
    conflict: saver.hasConflict?.() === true,
  }));
  return { saved: unsaved.length === 0, ms: Math.round(performance.now() - started), timedOut: !finished, unsaved };
}

/** Flush everything and wait (at most `timeout`). True when all is saved. */
export async function flushAllSaves(timeout = 3000): Promise<boolean> {
  return (await flushAllSavesReport(timeout)).saved;
}

/** Send everything pending now (page unloading). True when nothing is left unsent. */
export function flushAllOnExit(): boolean {
  let sent = true;
  for (const saver of savers) {
    const ok = saver.flushOnExit() && !saver.hasFailed();
    if (!ok && !saver.bestEffort) sent = false;
  }
  return sent;
}

declare global {
  interface Window {
    /** For the desktop shell (no preload, D26): flush and report. */
    __gumplyFlush?: () => Promise<FlushReport | boolean>;
  }
}

/** Install the page-level listeners once (App mount). Returns the cleanup. */
export function installUnloadGuards(): () => void {
  const onVisibility = () => {
    if (document.visibilityState === "hidden") void flushAllSaves();
  };
  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (flushAllOnExit()) return;
    // Something can't be saved on the way out: let the person decide.
    event.preventDefault();
    event.returnValue = "";
  };
  const onPageHide = () => {
    flushAllOnExit();
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("beforeunload", onBeforeUnload);
  window.addEventListener("pagehide", onPageHide);
  window.__gumplyFlush = () => flushAllSavesReport(EXIT_FLUSH_TIMEOUT);
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("beforeunload", onBeforeUnload);
    window.removeEventListener("pagehide", onPageHide);
    if (window.__gumplyFlush) delete window.__gumplyFlush;
  };
}
