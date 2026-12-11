import { describe, expect, it } from "vitest";
import { adoptPageUpdated, subscribePageUpdated } from "../src/editor/live/live-version.js";

describe("L-E3b: the editor adopts main's page version (Must C2)", () => {
  it("adopts a newer version for this page, and the next save sends it", async () => {
    let callback: ((info: { id?: unknown; updated?: unknown }) => void) | null = null;
    const bridge = { onPageUpdated: (cb: (info: { id?: unknown; updated?: unknown }) => void) => { callback = cb; return () => { callback = null; }; } };
    const ref = { current: "2026-12-11T00:00:00.000Z" };
    const off = subscribePageUpdated(bridge, "page-1", ref);
    callback!({ id: "page-1", updated: "2026-12-11T00:05:00.000Z" });
    let sent: string | undefined;
    const save = async () => { sent = ref.current; };
    await save();
    expect(sent).toBe("2026-12-11T00:05:00.000Z");
    // A stale or other-page update is ignored.
    adoptPageUpdated(ref, "page-1", { id: "page-2", updated: "2026-12-12T00:00:00.000Z" });
    adoptPageUpdated(ref, "page-1", { id: "page-1", updated: "2026-12-10T00:00:00.000Z" });
    expect(ref.current).toBe("2026-12-11T00:05:00.000Z");
    off();
  });
});
