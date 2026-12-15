import { afterEach, describe, expect, it, vi } from "vitest";
import {
  flushAllOnExit,
  flushAllSaves,
  flushAllSavesReport,
  hasUnsavedChanges,
  installUnloadGuards,
  registerSaver,
  retireSaver,
  type PendingSaver,
} from "../src/lib/pending-saves";
import { setupDom } from "./support/editor.js";
import { Autosave } from "../src/editor/autosave";

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.useRealTimers();
});

function saver(overrides: Partial<PendingSaver> = {}): PendingSaver {
  const value: PendingSaver = {
    isDirty: () => false,
    hasFailed: () => false,
    flush: async () => {},
    flushOnExit: () => true,
    ...overrides,
  };
  cleanups.push(registerSaver(value));
  return value;
}

describe("pending saves (#3t6v62cb)", () => {
  it("flushes every open editor and reports whether all is saved", async () => {
    let dirty = true;
    const flush = vi.fn(async () => {
      dirty = false;
    });
    saver({ isDirty: () => dirty, flush });
    saver();
    expect(hasUnsavedChanges()).toBe(true);
    expect(await flushAllSaves()).toBe(true);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(hasUnsavedChanges()).toBe(false);
  });

  it("gives up after the timeout and says not everything is saved", async () => {
    vi.useFakeTimers();
    saver({ isDirty: () => true, flush: () => new Promise(() => {}) });
    const result = flushAllSaves(3000);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toBe(false);
  });

  it("on unload: true only when every saver could send (and none has failed)", () => {
    const first = vi.fn(() => true);
    saver({ flushOnExit: first });
    expect(flushAllOnExit()).toBe(true);
    const unregister = registerSaver({ isDirty: () => true, hasFailed: () => false, flush: async () => {}, flushOnExit: () => false });
    expect(flushAllOnExit()).toBe(false);
    unregister();
    saver({ hasFailed: () => true });
    expect(flushAllOnExit()).toBe(false);
    expect(first).toHaveBeenCalledTimes(3);
  });

  it("a best-effort saver (UI preferences) is flushed but never unsaved work (#ms44vnit)", async () => {
    const flush = vi.fn(async () => {});
    // A preference written during the flush keeps it dirty.
    saver({ kind: "ui-state", bestEffort: true, isDirty: () => true, flush, flushOnExit: () => false });
    expect(hasUnsavedChanges()).toBe(false);
    expect(await flushAllSaves()).toBe(true);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(flushAllOnExit()).toBe(true);
  });

  it("reports which savers aren't saved, how long it took and whether it timed out (#ms44vnit)", async () => {
    vi.useFakeTimers();
    saver({ kind: "page", hasFailed: () => true });
    saver({ kind: "board", isDirty: () => true, flush: () => new Promise(() => {}) });
    saver({ kind: "ui-state", bestEffort: true, isDirty: () => true });
    // #7d6eqecd: a failure that is a conflict says so; a saver without `hasConflict` never does.
    saver({ kind: "page", hasFailed: () => true, hasConflict: () => true });
    const result = flushAllSavesReport(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    const report = await result;
    expect(report).toMatchObject({
      saved: false,
      timedOut: true,
      unsaved: [
        { kind: "page", dirty: false, failed: true, conflict: false },
        { kind: "board", dirty: true, failed: false, conflict: false },
        { kind: "page", dirty: false, failed: true, conflict: true },
      ],
    });
    expect(report.ms).toBeGreaterThanOrEqual(10_000);
  });

  it("a quick, complete flush reports saved and no timeout", async () => {
    saver({ kind: "page" });
    expect(await flushAllSavesReport(10_000)).toMatchObject({ saved: true, timedOut: false, unsaved: [] });
  });
});

describe("#5tuxvscu: a closed editor's saver", () => {
  /** A closed page's autosave: its last write is in flight until `land` is called. */
  const closing = (outcome: "lands" | "fails") => {
    let land: () => void = () => undefined;
    let dirty = true;
    const write = new Promise<void>((resolve, reject) => {
      land = () => {
        dirty = outcome === "fails";
        if (outcome === "lands") resolve();
        else reject(new Error("save failed"));
      };
    });
    const autosave = { dispose: vi.fn(() => { void write.catch(() => undefined); }), flush: vi.fn(() => write) };
    let unregister: () => void = () => undefined;
    const value: PendingSaver = { isDirty: () => dirty, hasFailed: () => false, flush: () => write.catch(() => undefined), flushOnExit: () => true };
    unregister = registerSaver(value);
    cleanups.push(unregister);
    return { autosave, saver: value, unregister: () => unregister(), land };
  };

  it("is waited for until its last write lands: a flush meanwhile waits for it", async () => {
    const page = closing("lands");
    retireSaver(page.autosave, page.saver, page.unregister);
    expect(page.autosave.dispose).toHaveBeenCalledTimes(1);
    let done = false;
    const flushed = flushAllSaves(5_000).then((saved) => { done = true; return saved; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    page.land();
    expect(await flushed).toBe(true);
    await vi.waitFor(() => expect(hasUnsavedChanges()).toBe(false));
  });

  it("#be38en24: is never counted as unsaved work, so closing the app doesn't ask about it", async () => {
    // Before #5tuxvscu a closed page's saver went at once, and nothing asked about its last write.
    // Kept registered for the wait, it must not make quit or an unload ask instead: a modal nobody
    // answers holds the app open.
    const page = closing("fails");
    retireSaver(page.autosave, page.saver, page.unregister);
    expect(hasUnsavedChanges()).toBe(false);
    expect(flushAllOnExit()).toBe(true);
    expect(await flushAllSavesReport(30)).toMatchObject({ saved: true, unsaved: [] });
    page.land();
  });

  it("#7d6eqecd: through window.__gumplyFlush (the one entry for quit, close, a vault switch, a second instance): waited for while out, reported once failed", async () => {
    setupDom();
    const remove = installUnloadGuards();
    try {
      const page = closing("fails");
      retireSaver(page.autosave, page.saver, page.unregister);
      // What every main-process caller asks the page; it waits up to EXIT_FLUSH_TIMEOUT.
      let answer: unknown;
      void window.__gumplyFlush!().then((report) => { answer = report; });
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Waited for while out...
      expect(answer).toBeUndefined();
      page.land();
      // ...and once settled (failed), it is reported as unsaved work.
      await vi.waitFor(() => expect(answer).toMatchObject({ saved: false, unsaved: [{ kind: "editor", failed: false, dirty: true }] }));
    } finally {
      remove();
    }
  });

  it("#7d6eqecd (N8): a page in conflict that was reloaded (retired first) goes quietly; one closed without a choice still asks", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const conflicted = async (reloaded: boolean) => {
      const conflictError = new Error("changed on disk");
      const autosave = new Autosave({ save: async () => { throw conflictError; }, isConflict: (error) => error === conflictError, delay: 1 });
      const value: PendingSaver = {
        kind: "page",
        isDirty: () => autosave.isDirty(),
        hasFailed: () => autosave.hasFailed(),
        hasConflict: () => autosave.state === "conflict",
        flush: () => autosave.flush(),
        flushOnExit: () => autosave.flushOnExit(),
      };
      const unregister = registerSaver(value);
      cleanups.push(unregister);
      autosave.schedule("mine");
      await autosave.flush();
      expect(autosave.state).toBe("conflict");
      // Reload: the text went to History first, then the app retires the old editor's saver.
      if (reloaded) autosave.retire();
      retireSaver(autosave, value, unregister, 1_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return flushAllSavesReport(1_000);
    };
    expect(await conflicted(true)).toMatchObject({ saved: true, unsaved: [] });
    expect(warn).not.toHaveBeenCalledWith("[saves] page_save_failed_closed");
    // Without a Reload its text isn't on disk anywhere: still asked about, as a conflict.
    expect(await conflicted(false)).toMatchObject({ saved: false, unsaved: [{ kind: "page", failed: true, conflict: true }] });
    warn.mockRestore();
  });

  it("a last write that never settles holds nothing up for long: the saver goes after the bound, and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const never = new Promise<void>(() => undefined);
    let registered = true;
    const value: PendingSaver = { isDirty: () => true, hasFailed: () => false, flush: () => never, flushOnExit: () => true };
    const unregister = registerSaver(value);
    cleanups.push(unregister);
    retireSaver({ dispose: () => undefined, flush: () => never }, value, () => { registered = false; unregister(); }, 50);
    await vi.waitFor(() => expect(registered).toBe(false));
    expect(warn).toHaveBeenCalledWith("[saves] page_save_unsettled");
    warn.mockRestore();
  });

  it("a write that settles in time goes quietly, once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let unregistered = 0;
    retireSaver({ dispose: () => undefined, flush: async () => undefined }, saver(), () => { unregistered += 1; }, 30);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(unregistered).toBe(1);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  /** A closed page's saver whose writes fail while `failing` is set (its text stays unsaved). */
  const failingPage = () => {
    const state = { dirty: true, failing: true, registered: true };
    const value: PendingSaver = {
      kind: "page",
      isDirty: () => state.dirty,
      hasFailed: () => false,
      flush: async () => { state.dirty = state.failing; },
      flushOnExit: () => true,
    };
    const unregister = registerSaver(value);
    cleanups.push(unregister);
    retireSaver({ dispose: () => undefined, flush: () => value.flush() }, value, () => { state.registered = false; unregister(); }, 50);
    return state;
  };

  it("#7d6eqecd: a closed page whose text couldn't even be read (failed, nothing pending) is still unsaved work", async () => {
    // A refused read (a lone surrogate): `fail()` sets the error with nothing pending, so the saver is
    // failed but not dirty. A closed page can't read its text again, so it asks at every quit or
    // vault switch until the window reloads: honest, as nothing of it is on disk.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const value: PendingSaver = { kind: "page", isDirty: () => false, hasFailed: () => true, flush: async () => {}, flushOnExit: () => false };
    const unregister = registerSaver(value);
    cleanups.push(unregister);
    let registered = true;
    retireSaver({ dispose: () => undefined, flush: async () => {} }, value, () => { registered = false; unregister(); }, 50);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("[saves] page_save_failed_closed"));
    expect(hasUnsavedChanges()).toBe(true);
    expect(await flushAllSavesReport(1_000)).toMatchObject({ saved: false, unsaved: [{ kind: "page", dirty: false, failed: true }] });
    expect(registered).toBe(true);
    warn.mockRestore();
  });

  it("#7d6eqecd: a write that fails after the bound is logged as such, not as a saver still asked about", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let fail: () => void = () => undefined;
    let dirty = true;
    const write = new Promise<void>((resolve) => { fail = () => { dirty = true; resolve(); }; });
    const value: PendingSaver = { kind: "page", isDirty: () => dirty, hasFailed: () => false, flush: () => write, flushOnExit: () => true };
    const unregister = registerSaver(value);
    cleanups.push(unregister);
    retireSaver({ dispose: () => undefined, flush: () => write }, value, unregister, 30);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("[saves] page_save_unsettled"));
    fail();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("[saves] page_save_failed_after_bound"));
    expect(warn).not.toHaveBeenCalledWith("[saves] page_save_failed_closed");
    expect(hasUnsavedChanges()).toBe(false);
    warn.mockRestore();
  });

  it("#pwr9v7dx: a last write that fails is still unsaved work: logged, asked about, retried by the next flush", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const page = failingPage();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("[saves] page_save_failed_closed"));
    expect(hasUnsavedChanges()).toBe(true);
    // Past the bound it stays: the bound is for a write that never settles, not for one that failed.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(page.registered).toBe(true);
    expect(warn).not.toHaveBeenCalledWith("[saves] page_save_unsettled");
    // Quit or a vault switch flushes it again: still failing, it is reported.
    expect(await flushAllSavesReport(1_000)).toMatchObject({ saved: false, unsaved: [{ kind: "page", dirty: true }] });
    // Once a retry lands it goes.
    page.failing = false;
    expect(await flushAllSavesReport(1_000)).toMatchObject({ saved: true, unsaved: [] });
    expect(page.registered).toBe(false);
    warn.mockRestore();
  });
});

describe("#dnxgv4cb: a page made dirty again while the flush waits for another saver", () => {
  /** A saver whose flush ends only when `end` is called (UI preferences on a slow write). */
  const slowSaver = () => {
    let end: () => void = () => undefined;
    const flush = vi.fn(() => new Promise<void>((resolve) => { end = resolve; }));
    saver({ kind: "ui-state", bestEffort: true, isDirty: () => true, flush });
    return { end: () => end(), flush };
  };
  /** A real page autosave whose file holds "first\n". */
  const page = () => {
    const writes: string[] = [];
    const autosave = new Autosave({ save: async (value) => { writes.push(value); } });
    autosave.reset("first\n");
    saver({ kind: "page", isDirty: () => autosave.isDirty(), hasFailed: () => autosave.hasFailed(), flush: () => autosave.flush() });
    return { autosave, writes };
  };

  it("a live update that changes the page is written, and the flush reports saved", async () => {
    const slow = slowSaver();
    const { autosave, writes } = page();
    const report = flushAllSavesReport(5_000, true);
    // The page's own flush has ended (nothing to write); the preferences are still out.
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The room's state lands in the editor: `onUpdate` schedules a read.
    autosave.scheduleRead(() => "first\nfrom A\n");
    slow.end();
    expect(await report).toMatchObject({ saved: true, timedOut: false, unsaved: [] });
    expect(writes).toEqual(["first\nfrom A\n"]);
    // Only the page is flushed again: the preferences' flush ran once.
    expect(slow.flush).toHaveBeenCalledTimes(1);
  });

  it("a live update that leaves the text as saved writes nothing, and the flush reports saved", async () => {
    const slow = slowSaver();
    const { autosave, writes } = page();
    const report = flushAllSavesReport(5_000, true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    autosave.scheduleRead(() => "first\n");
    slow.end();
    expect(await report).toMatchObject({ saved: true, unsaved: [] });
    expect(writes).toEqual([]);
  });

  it("a saver still unsaved when its own flush ended is reported at once, not flushed again", async () => {
    const flush = vi.fn(async () => {});
    saver({ kind: "page", isDirty: () => true, flush });
    const started = performance.now();
    expect(await flushAllSavesReport(5_000, true)).toMatchObject({ saved: false, timedOut: false, unsaved: [{ kind: "page", dirty: true }] });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("a failed save is reported, not flushed again", async () => {
    let failed = false;
    const flush = vi.fn(async () => {});
    saver({ kind: "page", isDirty: () => failed, hasFailed: () => failed, flush });
    const slow = slowSaver();
    const report = flushAllSavesReport(5_000, true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    failed = true;
    slow.end();
    expect(await report).toMatchObject({ saved: false, unsaved: [{ kind: "page", failed: true }] });
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("a page that keeps changing is flushed again at a pace, until the deadline, then reported", async () => {
    // Saved when each flush ends; another update has landed by the time anyone looks again.
    let looks = 0;
    const flush = vi.fn(async () => {
      looks = 0;
    });
    saver({ kind: "page", isDirty: () => looks++ > 0, flush });
    const report = await flushAllSavesReport(300, true);
    expect(report).toMatchObject({ saved: false, timedOut: true, unsaved: [{ kind: "page", dirty: true }] });
    // Paced: about one flush per 50 ms, not one per tick.
    expect(flush.mock.calls.length).toBeGreaterThan(1);
    expect(flush.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it("without settle (the live room's idle and session-end flushes) nothing is flushed twice", async () => {
    const slow = slowSaver();
    const { autosave, writes } = page();
    const report = flushAllSavesReport(5_000);
    await new Promise((resolve) => setTimeout(resolve, 10));
    autosave.scheduleRead(() => "first\nfrom A\n");
    slow.end();
    // Reported as it is; the page's own quiet writes it later.
    expect(await report).toMatchObject({ saved: false, unsaved: [{ kind: "page", dirty: true }] });
    expect(writes).toEqual([]);
  });

  it("window.__gumplyFlush settles only when asked to (main asks before closing, quitting or switching vaults)", async () => {
    setupDom();
    const remove = installUnloadGuards();
    try {
      const run = async (options?: { settle?: boolean }) => {
        const slow = slowSaver();
        const { autosave } = page();
        const report = window.__gumplyFlush!(options);
        await new Promise((resolve) => setTimeout(resolve, 10));
        autosave.scheduleRead(() => "first\nfrom A\n");
        slow.end();
        return report;
      };
      expect(await run({ settle: true })).toMatchObject({ saved: true, unsaved: [] });
      cleanups.splice(0).forEach((cleanup) => cleanup());
      expect(await run()).toMatchObject({ saved: false });
    } finally {
      remove();
    }
  });
});
