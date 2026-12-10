import { describe, expect, it } from "vitest";
import { applySyncStatusEvent } from "../src/lib/sync-status-event.js";

describe("B10b sync status reducer", () => {
  it("keeps a desktop vault error across account/link phase events", () => {
    const error = { status: { state: "error" as const, error: "vault_not_found" }, browserVaultId: null };
    expect(applySyncStatusEvent(error, false, { phase: "ready" })).toEqual(error);
    expect(applySyncStatusEvent(error, false, { kind: "link", phase: "commit" })).toEqual(error);
  });

  it("clears browser status only when the binding is gone", () => {
    const bound = { status: { state: "idle" as const }, browserVaultId: "A" };
    expect(applySyncStatusEvent(bound, true, { phase: "ready", vaultId: "A", state: "idle" })).toEqual(bound);
    expect(applySyncStatusEvent(bound, true, { phase: "ready" })).toEqual({ status: null, browserVaultId: null });
  });
});
