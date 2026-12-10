import { describe, expect, it } from "vitest";
import { validateVaultRailCommand, vaultBridgeRejection } from "../src/vault-bridge-core";

describe("vault bridge core (#5iyfksze)", () => {
  it("accepts the fixed commands and shapes", () => {
    expect(validateVaultRailCommand("vault.list", undefined)).toEqual({ command: "vault.list", args: {} });
    expect(validateVaultRailCommand("vault.switch", { path: "/a" })).toEqual({ command: "vault.switch", args: { path: "/a" } });
    expect(validateVaultRailCommand("vault.reorder", { paths: ["/a", "/b"] })).toEqual({ command: "vault.reorder", args: { paths: ["/a", "/b"] } });
  });

  it("says switching, not refused, for the origin just closed during a switch (#dw2damj8)", () => {
    const closedOrigin = "http://127.0.0.1:41000";
    const frame = { url: `${closedOrigin}/some/page` };
    expect(vaultBridgeRejection({ trusted: true, senderFrame: frame, mainFrame: frame, switching: true, closedOrigin })).toBeNull();
    // The old page still shown while the switch runs:
    expect(vaultBridgeRejection({ trusted: false, senderFrame: frame, mainFrame: frame, switching: true, closedOrigin })).toBe("switching");
    // Not a switch, another origin, or not the main frame: still a refusal.
    expect(vaultBridgeRejection({ trusted: false, senderFrame: frame, mainFrame: frame, switching: false, closedOrigin })).toBe("refused");
    expect(vaultBridgeRejection({ trusted: false, senderFrame: { url: "http://127.0.0.1:1/" }, mainFrame: { url: "http://127.0.0.1:1/" }, switching: true, closedOrigin })).toBe("refused");
    expect(vaultBridgeRejection({ trusted: false, senderFrame: frame, mainFrame: { url: "http://127.0.0.1:2/" }, switching: true, closedOrigin })).toBe("refused");
    expect(vaultBridgeRejection({ trusted: false, senderFrame: frame, mainFrame: frame, switching: true, closedOrigin: null })).toBe("refused");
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
  });
});
