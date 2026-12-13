import { afterEach, describe, expect, it, vi } from "vitest";
import {
  flushAllOnExit,
  flushAllSaves,
  flushAllSavesReport,
  hasUnsavedChanges,
  registerSaver,
  retireSaver,
  type PendingSaver,
} from "../src/lib/pending-saves";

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
    const result = flushAllSavesReport(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    const report = await result;
    expect(report).toMatchObject({
      saved: false,
      timedOut: true,
      unsaved: [
        { kind: "page", dirty: false, failed: true },
        { kind: "board", dirty: true, failed: false },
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
    return { autosave, unregister: () => unregister(), land };
  };

  it("still counts until its last write lands: a flush meanwhile waits for it", async () => {
    const page = closing("lands");
    retireSaver(page.autosave, page.unregister);
    expect(page.autosave.dispose).toHaveBeenCalledTimes(1);
    expect(hasUnsavedChanges()).toBe(true);
    let done = false;
    const flushed = flushAllSaves(5_000).then((saved) => { done = true; return saved; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    page.land();
    expect(await flushed).toBe(true);
    await vi.waitFor(() => expect(hasUnsavedChanges()).toBe(false));
  });

  it("a last write that never settles holds nothing up for long: the saver goes after the bound, and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const never = new Promise<void>(() => undefined);
    let registered = true;
    const unregister = registerSaver({ isDirty: () => true, hasFailed: () => false, flush: () => never, flushOnExit: () => true });
    cleanups.push(unregister);
    retireSaver({ dispose: () => undefined, flush: () => never }, () => { registered = false; unregister(); }, 50);
    expect(hasUnsavedChanges()).toBe(true);
    await vi.waitFor(() => expect(registered).toBe(false));
    expect(hasUnsavedChanges()).toBe(false);
    expect(warn).toHaveBeenCalledWith("[saves] page_save_unsettled");
    warn.mockRestore();
  });

  it("a write that settles in time goes quietly, once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let unregistered = 0;
    retireSaver({ dispose: () => undefined, flush: async () => undefined }, () => { unregistered += 1; }, 30);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(unregistered).toBe(1);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("goes once its last write fails, as it went at once before", async () => {
    const page = closing("fails");
    retireSaver(page.autosave, page.unregister);
    page.land();
    await vi.waitFor(() => expect(hasUnsavedChanges()).toBe(false));
  });
});
