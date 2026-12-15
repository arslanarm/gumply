/** #rhvuk939: the page answers the Worker's live session as the desktop window answers main. */
import { describe, expect, it } from "vitest";
import { answerLiveAsk, WorkerTransport, type WorkerLike } from "../src/api/worker-transport.js";

describe("the page's answers to the Worker's live session (#rhvuk939)", () => {
  it("flushes the autosave and says nothing more", async () => {
    let flushed = 0;
    await expect(answerLiveAsk({ type: "live-ask", id: 1, kind: "flush" }, { __gumplyFlush: async () => { flushed += 1; } })).resolves.toBeUndefined();
    expect(flushed).toBe(1);
    // No editor: nothing to flush.
    await expect(answerLiveAsk({ type: "live-ask", id: 2, kind: "flush" }, undefined)).resolves.toBeUndefined();
  });

  it("asks the editor's mapper and passes its answer on", async () => {
    const seen: unknown[] = [];
    const target = { __gumplyLiveMap: async (request: unknown) => { seen.push(request); return { mapped: true }; } };
    const request = { mode: "outside", pageId: "A.md" };
    await expect(answerLiveAsk({ type: "live-ask", id: 3, kind: "map", request }, target)).resolves.toEqual({ mapped: true });
    expect(seen).toEqual([request]);
  });

  it("with no editor, a join compared nothing; anything else isn't mapped", async () => {
    await expect(answerLiveAsk({ type: "live-ask", id: 4, kind: "map", request: { mode: "join" } }, {})).resolves.toEqual({ mapped: false, gone: true });
    await expect(answerLiveAsk({ type: "live-ask", id: 5, kind: "map", request: { mode: "outside" } }, {})).resolves.toEqual({ mapped: false });
    await expect(answerLiveAsk({ type: "live-ask", id: 6, kind: "map", request: { mode: "copied" } }, undefined)).resolves.toEqual({ mapped: false });
  });

  it("a refused command result carries the refused flag out of the Worker", async () => {
    const posted: unknown[] = [];
    const worker: WorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(message) { posted.push(message); },
    };
    const transport = new WorkerTransport({ enabled: true, createWorker: () => worker, init: { type: "init", vaultId: "v" } });
    const pending = transport.command("sync.live.open", { path: "A.md" });
    const command = posted.find((message) => (message as { type?: string }).type === "command") as { id: number };
    worker.onmessage?.({ data: { type: "command-result", id: command.id, ok: false, error: "brand_new_refusal", code: "brand_new_refusal", refused: true } } as MessageEvent);
    await expect(pending).rejects.toMatchObject({ code: "brand_new_refusal", refused: true });
  });
});
