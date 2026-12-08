import { describe, expect, it } from "vitest";
import { openVaultStore } from "../../src/sync/open-vault-store.js";

describe("W3 storeFor the open vault", () => {
  it("returns the server's own store and follows a vault switch", () => {
    let server: any = { store: { name: "one" } };
    let open: string | null = "/vault";
    const storeFor = openVaultStore(() => server, () => open);
    expect(storeFor("/vault")).toBe(server.store);
    server = { store: { name: "two" } };
    open = "/other";
    expect(storeFor("/other")).toBe(server.store);
  });

  it("refuses another folder or no server", () => {
    let server: any = { store: {} };
    let open: string | null = "/vault";
    const storeFor = openVaultStore(() => server, () => open);
    expect(() => storeFor("/other")).toThrow(/vault_not_open/);
    server = null;
    expect(() => storeFor("/vault")).toThrow(/vault_not_open/);
    open = null;
    server = { store: {} };
    expect(() => storeFor("/vault")).toThrow(/vault_not_open/);
  });
});
