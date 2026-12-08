import { describe, expect, it } from "vitest";
import { closeAfterSettle, closeWithBound } from "../../src/sync/quit.js";

describe("W3 quit while a round is hung", () => {
  it("returns at the bound and logs it", async () => {
    const logs: string[] = [];
    const started = Date.now();
    await closeWithBound(() => new Promise<void>(() => undefined), (code) => logs.push(code), 20);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(logs).toEqual(["sync-host: close timed out after 5000 ms"]);
  });

  it("does not close when the quit is cancelled", async () => {
    let closed = false;
    const outcome = await closeAfterSettle(async () => "cancel", async () => { closed = true; }, () => undefined, 20);
    expect(outcome).toBe("cancel");
    expect(closed).toBe(false);
  });

  it("returns early when close finishes", async () => {
    const logs: string[] = [];
    await closeWithBound(async () => undefined, (code) => logs.push(code), 1000);
    expect(logs).toEqual([]);
  });
});
