import { describe, expect, it } from "vitest";
import { validateVaultRailCommand } from "../src/vault-bridge-core";

describe("vault bridge core (#5iyfksze)", () => {
  it("accepts the fixed commands and shapes", () => {
    expect(validateVaultRailCommand("vault.list", undefined)).toEqual({ command: "vault.list", args: {} });
    expect(validateVaultRailCommand("vault.switch", { path: "/a" })).toEqual({ command: "vault.switch", args: { path: "/a" } });
    expect(validateVaultRailCommand("vault.reorder", { paths: ["/a", "/b"] })).toEqual({ command: "vault.reorder", args: { paths: ["/a", "/b"] } });
    expect(validateVaultRailCommand("vault.switchIndex", { index: 2 })).toEqual({ command: "vault.switchIndex", args: { index: 2 } });
  });

  it("refuses unknown commands and bad arguments", () => {
    expect(() => validateVaultRailCommand("vault.delete", {})).toThrow();
    expect(() => validateVaultRailCommand("vault.switch", { path: "" })).toThrow();
    expect(() => validateVaultRailCommand("vault.switch", { path: 3 })).toThrow();
    expect(() => validateVaultRailCommand("vault.switch", { path: "/a", extra: 1 })).toThrow();
    expect(() => validateVaultRailCommand("vault.list", { path: "/a" })).toThrow();
    expect(() => validateVaultRailCommand("vault.reorder", { paths: "/a" })).toThrow();
    expect(() => validateVaultRailCommand("vault.reorder", { paths: ["/a", 2] })).toThrow();
    expect(() => validateVaultRailCommand("vault.switch", { path: "/a\0b" })).toThrow();
    expect(() => validateVaultRailCommand("vault.switchIndex", { index: -1 })).toThrow();
    expect(() => validateVaultRailCommand("vault.switchIndex", { index: "2" })).toThrow();
  });
});
