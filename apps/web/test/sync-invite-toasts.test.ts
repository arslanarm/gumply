import { describe, expect, it } from "vitest";
import { announceNewInvites, loadAnnouncedInvites } from "../src/lib/sync-invite-toasts.js";

function memory() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
}

describe("U8: one toast per invitation", () => {
  it("announces a new invite once and remembers it across a reload", () => {
    const storage = memory();
    expect(announceNewInvites([{ id: "a", inviterEmail: "ada@example.test" }], storage)).toHaveLength(1);
    expect(announceNewInvites([{ id: "a", inviterEmail: "ada@example.test" }], storage)).toHaveLength(0);
    expect(loadAnnouncedInvites(storage)).toEqual(["a"]);
    // A fresh module instance reading the same storage behaves the same.
    expect(announceNewInvites([{ id: "a" }], storage)).toHaveLength(0);
  });

  it("announces only the new one from a mixed poll", () => {
    const storage = memory();
    announceNewInvites([{ id: "a" }], storage);
    expect(announceNewInvites([{ id: "a" }, { id: "b" }], storage).map((invite) => invite.id)).toEqual(["b"]);
    expect(loadAnnouncedInvites(storage).sort()).toEqual(["a", "b"]);
  });

  it("ignores a missing or broken store", () => {
    expect(announceNewInvites([{ id: "a" }], null)).toHaveLength(1);
    const broken = { getItem: () => "{not json", setItem: () => undefined };
    expect(loadAnnouncedInvites(broken)).toEqual([]);
  });
});

import { isAccountSyncState } from "../src/lib/sync-bridge.js";

describe("U8: invite toasts are not dialog state", () => {
  it("accepts only account/phase events", () => {
    expect(isAccountSyncState({ phase: "ready", accountId: "a" })).toBe(true);
    expect(isAccountSyncState({ kind: "invite", inviteId: "i" })).toBe(false);
    expect(isAccountSyncState({ kind: "vault", state: "off" })).toBe(false);
    expect(isAccountSyncState({ kind: "link", step: "started" })).toBe(false);
    expect(isAccountSyncState(null)).toBe(false);
  });
});
