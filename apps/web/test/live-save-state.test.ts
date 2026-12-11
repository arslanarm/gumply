import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SaveState } from "../src/editor/autosave.js";
import { liveSaveState } from "../src/lib/live-save-state.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("L-E3b: the conflict prompt of a live page", () => {
  const setup = (live: boolean) => {
    const seen: SaveState[] = [];
    return { seen, ...liveSaveState((state) => seen.push(state), () => live, 1000) };
  };

  it("isn't shown when the save goes through once the outside write is accounted for", () => {
    const { seen, onState } = setup(true);
    onState("conflict");
    vi.advanceTimersByTime(900);
    onState("saved");
    vi.advanceTimersByTime(5000);
    expect(seen).toEqual(["saved"]);
  });

  it("is shown when the conflict lasts, and at once on a page that isn't live", () => {
    const live = setup(true);
    live.onState("conflict");
    vi.advanceTimersByTime(1000);
    expect(live.seen).toEqual(["conflict"]);

    const plain = setup(false);
    plain.onState("conflict");
    expect(plain.seen).toEqual(["conflict"]);
  });

  it("never reaches the next page after the editor has closed", () => {
    const { seen, onState, cancel } = setup(true);
    onState("conflict");
    cancel();
    vi.advanceTimersByTime(5000);
    expect(seen).toEqual([]);
  });
});
