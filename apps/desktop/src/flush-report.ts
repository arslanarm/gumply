/**
 * What the page answered when asked to save before closing, quitting or
 * switching vaults (#ms44vnit), and why the "couldn't be saved" dialog
 * shows. The page's `window.__gumplyFlush()` resolves with a report (or a
 * bare boolean from older pages and tests); the main process gives up on
 * waiting after its own limit.
 */

export interface PageFlushReport {
  saved: boolean;
  ms: number;
  timedOut: boolean;
  /** `conflict` (#7d6eqecd) is optional: pages from before it send only `failed`. */
  unsaved: Array<{ kind: string; dirty: boolean; failed: boolean; conflict?: boolean }>;
}

/** The main process stopped waiting for the page. */
export const NO_ANSWER = Symbol("no answer");

/**
 * What main runs in a page before closing, quitting or switching vaults. `settle` (#dnxgv4cb): the
 * page flushes again a page a live update made dirty while the flush waited for another saver, so
 * this decision never asks about work that is saved by then. The live room's flushes don't ask for
 * it. A page without `__gumplyFlush` (an old one, or not loaded yet) gets a blur and a short wait.
 */
export const EXIT_FLUSH_SCRIPT =
  "window.__gumplyFlush ? window.__gumplyFlush({ settle: true }) : (document.activeElement instanceof HTMLElement && document.activeElement.blur(), new Promise((r) => setTimeout(() => r(true), 800)))";

function isReport(value: unknown): value is PageFlushReport {
  return typeof value === "object" && value !== null && typeof (value as { saved?: unknown }).saved === "boolean";
}

/** Whether everything is saved. Anything but a clear "not saved" counts as saved (as before). */
export function flushSaved(result: unknown): boolean {
  if (result === NO_ANSWER || result === false) return false;
  return isReport(result) ? result.saved : true;
}

/** One line on why it isn't saved, or null when it is. */
export function describeFlush(result: unknown, waitMs: number): string | null {
  if (flushSaved(result)) return null;
  if (result === NO_ANSWER) return `the page didn't answer within ${(waitMs / 1000).toFixed(0)} s`;
  if (!isReport(result)) return "the page reported unsaved changes (no details)";
  const savers = result.unsaved.map((saver) => `${saver.kind} ${saver.failed ? "failed" : "still saving"}`);
  const took = `${(result.ms / 1000).toFixed(1)} s${result.timedOut ? ", timed out" : ""}`;
  return `${savers.length > 0 ? savers.join(", ") : "unsaved changes"} (flush took ${took})`;
}

/** #7d6eqecd: who asked for the flush (main's lifecycle callers). */
export type FlushCaller = "quit" | "close" | "switch_vaults" | "second_instance";

/**
 * #7d6eqecd: why a flush isn't saved, as one code with counts for the log (§1.3), or null when it
 * is: `unsaved_dialog:<caller>:saving=<n>:failed=<n>:conflict=<n>:no_answer=<n>:other=<n>`.
 * Savers are counted over every window: still saving, failed, or in conflict (a page from before
 * the `conflict` field counts a conflict as failed). `no_answer`: windows that didn't answer in
 * time; `other`: windows that said "not saved" without a report. No titles, kinds or paths.
 */
export function unsavedDialogCode(caller: FlushCaller, results: readonly WindowFlush[]): string | null {
  const count = { saving: 0, failed: 0, conflict: 0, noAnswer: 0, other: 0 };
  let unsaved = false;
  for (const { result } of results) {
    if (flushSaved(result)) continue;
    unsaved = true;
    if (result === NO_ANSWER) count.noAnswer += 1;
    else if (!isReport(result) || result.unsaved.length === 0) count.other += 1;
    else {
      for (const saver of result.unsaved) {
        if (saver.conflict === true) count.conflict += 1;
        else if (saver.failed) count.failed += 1;
        else count.saving += 1;
      }
    }
  }
  if (!unsaved) return null;
  return `unsaved_dialog:${caller}:saving=${count.saving}:failed=${count.failed}:conflict=${count.conflict}:no_answer=${count.noAnswer}:other=${count.other}`;
}

/** #vhdp68sm (N8): one window's answer to the flush, with the name it shows (its page's title). */
export interface WindowFlush {
  name: string;
  result: unknown;
}

/** Everything is saved only when every window says so (or didn't refuse). */
export function flushAllSaved(results: readonly WindowFlush[]): boolean {
  return results.every((window) => flushSaved(window.result));
}

/** The windows still holding unsaved work, by name (for the dialog), in the order asked. */
export function unsavedWindowNames(results: readonly WindowFlush[]): string[] {
  return results.filter((window) => !flushSaved(window.result)).map((window) => window.name);
}

/**
 * One line on why not everything is saved, or null when it is. With one window it reads exactly
 * as before; with several, each unsaved window is named: `"Roadmap": page still saving (…)`.
 */
export function describeFlushes(results: readonly WindowFlush[], waitMs: number): string | null {
  const unsaved = results.filter((window) => !flushSaved(window.result));
  if (unsaved.length === 0) return null;
  if (results.length === 1) return describeFlush(unsaved[0]!.result, waitMs);
  return unsaved.map((window) => `"${window.name}": ${describeFlush(window.result, waitMs)}`).join("; ");
}
