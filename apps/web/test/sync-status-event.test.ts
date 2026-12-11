import { describe, expect, it } from "vitest";
import { applyAccountSnapshot, applyBrakeSnapshot, applySyncStatusEvent } from "../src/lib/sync-status-event.js";

describe("B10b sync status reducer", () => {
  it("keeps a desktop vault error across account/link phase events", () => {
    const error = { status: { state: "error" as const, error: "vault_not_found" }, browserVaultId: null };
    expect(applySyncStatusEvent(error, false, { phase: "ready" })).toEqual({ ...error, phase: "ready" });
    expect(applySyncStatusEvent(error, false, { kind: "link", phase: "commit" })).toEqual(error);
  });

  it("clears browser status only when the binding is gone", () => {
    const bound = { status: { state: "idle" as const }, browserVaultId: "A" };
    expect(applySyncStatusEvent(bound, true, { phase: "ready", vaultId: "A", state: "idle" })).toEqual({ ...bound, phase: "ready" });
    expect(applySyncStatusEvent(bound, true, { phase: "ready" })).toEqual({ status: null, browserVaultId: null, phase: "ready" });
  });

  it("keeps the desktop brake status across an initial account/phase event", () => {
    let view = { status: null as { state?: string } | null, browserVaultId: null as string | null };
    view = applyBrakeSnapshot(view as never, { state: "paused" as never });
    expect(view.status).toEqual({ state: "paused" });
    // Desktop sync.state without a vault must not wipe it.
    view = applyAccountSnapshot(view as never, false, { phase: "ready" } as never);
    // Then a phase event (link/account) also leaves it alone.
    view = applySyncStatusEvent(view as never, false, { kind: "link", phase: "commit" });
    expect(view.status).toEqual({ state: "paused" });
  });

  it("a linked desktop vault is known before the host runs, whichever answer comes first", () => {
    const empty = { status: null, browserVaultId: null };
    const account = { phase: "renew", vaultId: "v1", state: "offline" };
    const expected = { status: { state: "offline" }, browserVaultId: null, phase: "renew" };
    expect(applyBrakeSnapshot(applyAccountSnapshot(empty, false, account), null)).toEqual(expected);
    expect(applyAccountSnapshot(applyBrakeSnapshot(empty, null), false, account)).toEqual(expected);
  });
});
