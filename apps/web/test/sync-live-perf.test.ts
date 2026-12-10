/**
 * L-E2: keystroke cost with the live binding on, on a ~1.7 MB page.
 * Perf/measurement test: run only in a quiet window (no TRIAL_RUNNING, no other
 * e2e/perf). The target is the per-keystroke average at the document end.
 */
import { describe, expect, it } from "vitest";
import { makeEditor, setupDom } from "./support/editor.js";
import { createLiveExtension, type LiveBridge, type LiveEvent } from "../src/editor/live/live-extension.js";

// Opt-in only: this is a measurement, not a routine unit test. Run with
// `GUMPLY_LIVE_PERF=1 npx vitest run apps/web/test/sync-live-perf.test.ts`
// in a quiet window (no other e2e/perf).
const enabled = process.env.GUMPLY_LIVE_PERF === "1";

function bridgeDouble(): LiveBridge {
  return {
    open: async () => {
      setTimeout(() => listeners?.({ event: "joined" }), 0);
      return { sessionId: "perf", role: "seed" };
    },
    update: () => undefined,
    awareness: () => undefined,
    close: () => undefined,
    subscribe: (_id, _path, listener) => { listeners = listener; return () => { listeners = null; }; },
  };
}
let listeners: ((event: LiveEvent) => void) | null = null;

describe.skipIf(!enabled)("L-E2 keystroke budget", () => {
  it("stays at or under 16 ms per keystroke with the binding on", { timeout: 180_000 }, async () => {
    setupDom();
    const line = "The quick brown fox jumps over the lazy dog, twice. ".repeat(8);
    const text = Array.from({ length: 4_500 }, () => line).join("\n\n");
    expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(1_700_000);
    const editor = makeEditor(text, [
      createLiveExtension({ pageId: "big", path: "big.md", kind: "page", bridge: bridgeDouble(), user: { name: "Perf" } }),
    ]);
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const type = () => {
        const at = Math.max(1, editor.state.doc.content.size - 1);
        const start = performance.now();
        editor.view.dispatch(editor.state.tr.insertText("x", at));
        return performance.now() - start;
      };
      for (let warm = 0; warm < 5; warm += 1) type();
      const samples = Array.from({ length: 20 }, type).sort((a, b) => a - b);
      const median = samples[Math.floor(samples.length / 2)]!;
      const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
      console.log(`L-E2 keystroke ms: median ${median.toFixed(2)}, mean ${mean.toFixed(2)}, max ${samples.at(-1)!.toFixed(2)}`);
      expect(median).toBeLessThanOrEqual(16);
    } finally {
      editor.destroy();
    }
  });
});
