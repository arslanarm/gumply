import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Remote } from "@gumply/sync-engine";
import { accountEmail, loadMemberNames, refreshMemberNames } from "../../src/sync/member-names.js";

describe("A1: member display names cache", () => {
  it("refreshes from members and stores names only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-a1-"));
    try {
      const remote = {
        listMembers: async () => [
          { accountId: "a", role: "owner" as const, state: "active" as const, email: "a@example.test" },
          { accountId: "b", role: "edit" as const, state: "active" as const, email: "b@example.test" },
          { accountId: "c", role: "read" as const, state: "active" as const, email: null },
        ],
      } as unknown as Remote;
      const names = await refreshMemberNames(dir, "v", remote);
      expect(names.get("a")).toBe("a@example.test");
      expect(names.get("b")).toBe("b@example.test");
      expect(names.get("c")).toBe("c");
      expect((await loadMemberNames(dir, "v")).get("b")).toBe("b@example.test");
      const raw = await readFile(join(dir, "member-names", "v.json"), "utf8");
      expect(raw).not.toMatch(/vaultKey|wrapping|privateKey|pkcs8/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("knows the account's own email from any vault's list, and never offers an account id as one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-a1-"));
    const list = (email: string | null) => ({ listMembers: async () => [{ accountId: "a", role: "edit", state: "active", email }, { accountId: "b", role: "owner", state: "active", email: "b@example.test" }] }) as unknown as Remote;
    try {
      expect(await accountEmail(dir, "a")).toBeUndefined();
      await refreshMemberNames(dir, "v/1", list(null));
      expect(await accountEmail(dir, "a")).toBeUndefined();
      await refreshMemberNames(dir, "v/2", list("a@example.test"));
      expect(await accountEmail(dir, "a")).toBe("a@example.test");
      expect(await accountEmail(dir, "z")).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
