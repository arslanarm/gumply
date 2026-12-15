import { describe, expect, it } from "vitest";
import { describeFlush, describeFlushes, EXIT_FLUSH_SCRIPT, flushAllSaved, flushSaved, NO_ANSWER, unsavedDialogCode, unsavedWindowNames } from "../src/flush-report";

describe("why the couldn't-be-saved dialog shows (#ms44vnit)", () => {
  it("reads the page's report, a bare boolean, or no answer", () => {
    expect(flushSaved({ saved: true, ms: 5, timedOut: false, unsaved: [] })).toBe(true);
    expect(flushSaved(true)).toBe(true);
    // A page without __gumplyFlush (the fallback script) answers true; undefined is not a refusal.
    expect(flushSaved(undefined)).toBe(true);
    expect(flushSaved(false)).toBe(false);
    expect(flushSaved(NO_ANSWER)).toBe(false);
    expect(flushSaved({ saved: false, ms: 5, timedOut: false, unsaved: [] })).toBe(false);
  });

  it("names the savers, the time and a timeout", () => {
    expect(describeFlush({ saved: true, ms: 5, timedOut: false, unsaved: [] }, 11_000)).toBeNull();
    expect(
      describeFlush(
        {
          saved: false,
          ms: 10_004,
          timedOut: true,
          unsaved: [
            { kind: "page", dirty: true, failed: false },
            { kind: "board", dirty: false, failed: true },
          ],
        },
        11_000,
      ),
    ).toBe("page still saving, board failed (flush took 10.0 s, timed out)");
    expect(describeFlush(NO_ANSWER, 11_000)).toBe("the page didn't answer within 11 s");
    expect(describeFlush(false, 11_000)).toBe("the page reported unsaved changes (no details)");
  });
});

describe("the flush over every window (#vhdp68sm, N8)", () => {
  const saved = { saved: true, ms: 4, timedOut: false, unsaved: [] };
  const stillSaving = { saved: false, ms: 10_002, timedOut: true, unsaved: [{ kind: "page", dirty: true, failed: false }] };

  it("one window reads exactly as before", () => {
    expect(flushAllSaved([{ name: "Notes", result: saved }])).toBe(true);
    expect(describeFlushes([{ name: "Notes", result: stillSaving }], 11_000)).toBe(describeFlush(stillSaving, 11_000));
    expect(describeFlushes([{ name: "Notes", result: saved }], 11_000)).toBeNull();
  });

  it("is saved only when every window is; a window that didn't answer is reported by name", () => {
    const results = [
      { name: "Roadmap", result: saved },
      { name: "Notes", result: NO_ANSWER },
      { name: "Board", result: stillSaving },
    ];
    expect(flushAllSaved(results)).toBe(false);
    expect(unsavedWindowNames(results)).toEqual(["Notes", "Board"]);
    expect(describeFlushes(results, 11_000)).toBe(
      `"Notes": the page didn't answer within 11 s; "Board": page still saving (flush took 10.0 s, timed out)`,
    );
  });

  it("several windows, all saved: nothing to say; no windows at all counts as saved", () => {
    expect(flushAllSaved([{ name: "A", result: saved }, { name: "B", result: true }])).toBe(true);
    expect(describeFlushes([{ name: "A", result: saved }, { name: "B", result: true }], 11_000)).toBeNull();
    expect(flushAllSaved([])).toBe(true);
  });
});

describe("#7d6eqecd: why the unsaved dialog shows, for the log (codes and counts only)", () => {
  const saved = { saved: true, ms: 4, timedOut: false, unsaved: [] };
  const report = (unsaved: Array<{ kind: string; dirty: boolean; failed: boolean; conflict?: boolean }>) =>
    ({ saved: false, ms: 10_002, timedOut: true, unsaved });
  const saving = { kind: "page", dirty: true, failed: false, conflict: false };
  const failed = { kind: "/home/someone/Plan.md", dirty: true, failed: true, conflict: false };
  const conflict = { kind: "page", dirty: true, failed: true, conflict: true };

  it("says nothing when every window is saved, for any caller", () => {
    for (const caller of ["quit", "close", "switch_vaults", "second_instance"] as const) {
      expect(unsavedDialogCode(caller, [{ name: "Notes", result: saved }, { name: "Board", result: true }])).toBeNull();
      expect(unsavedDialogCode(caller, [])).toBeNull();
    }
  });

  it.each(["quit", "close", "switch_vaults", "second_instance"] as const)("names the caller: %s", (caller) => {
    expect(unsavedDialogCode(caller, [{ name: "Notes", result: report([saving]) }])).toBe(
      `unsaved_dialog:${caller}:saving=1:failed=0:conflict=0:no_answer=0:other=0`,
    );
  });

  it("counts savers still saving, failed and in conflict over every window, and windows without an answer or a report", () => {
    const code = unsavedDialogCode("quit", [
      { name: "Roadmap", result: saved },
      { name: "Diary: \"my secret\"", result: NO_ANSWER },
      { name: "Plan", result: report([saving, failed, conflict, saving]) },
      { name: "Board", result: report([failed]) },
      { name: "Old", result: false },
      { name: "Quiet", result: { saved: false, ms: 5, timedOut: false, unsaved: [] } },
    ]);
    expect(code).toBe("unsaved_dialog:quit:saving=2:failed=2:conflict=1:no_answer=1:other=2");
    // No titles, kinds or paths.
    expect(code).not.toMatch(/Diary|secret|Plan|Old|Roadmap|Board|Quiet|page|home/);
  });

  it("a page from before the conflict field counts its conflict as failed (§6)", () => {
    const old = report([{ kind: "page", dirty: true, failed: true }]);
    expect(unsavedDialogCode("close", [{ name: "A", result: old }])).toBe("unsaved_dialog:close:saving=0:failed=1:conflict=0:no_answer=0:other=0");
  });
});

describe("#dnxgv4cb: the flush main runs before closing, quitting or switching vaults", () => {
  const run = (window: Record<string, unknown>) =>
    new Function("window", "document", "HTMLElement", `return ${EXIT_FLUSH_SCRIPT}`)(window, { activeElement: null }, class {}) as unknown;

  it("asks the page to settle: a page a live update made dirty meanwhile is flushed again", async () => {
    const calls: unknown[] = [];
    const report = { saved: true, ms: 1, timedOut: false, unsaved: [] };
    expect(await run({ __gumplyFlush: (options: unknown) => { calls.push(options); return Promise.resolve(report); } })).toBe(report);
    expect(calls).toEqual([{ settle: true }]);
  });

  it("a page without __gumplyFlush still answers saved, after a short wait", async () => {
    expect(await run({})).toBe(true);
  });
});
