import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeVaultId, createVault, DEFAULT_VAULT_ID, forgetVault, listVaults, newVaultId, renameVault, sendVaultName, setActiveVault, switcherVaults } from "../src/lib/vaults.js";
import { vaultNameFromPaths } from "../src/lib/import-vault.js";

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

beforeEach(() => vi.stubGlobal("localStorage", new MemoryStorage()));
afterEach(() => vi.unstubAllGlobals());

describe("B6: browser vault registry", () => {
  it("defaults to the default vault and remembers the active one", () => {
    expect(activeVaultId()).toBe(DEFAULT_VAULT_ID);
    const vault = createVault("Imported", { id: "vault-x", now: 1 });
    setActiveVault(vault.id);
    expect(activeVaultId()).toBe("vault-x");
    expect(listVaults()).toEqual([{ id: "vault-x", name: "Imported", createdAt: 1 }]);
  });

  it("makes unique ids and forgets metadata", () => {
    const a = createVault("A");
    const b = createVault("B");
    expect(a.id).not.toBe(b.id);
    expect(newVaultId()).not.toBe(a.id);
    setActiveVault(a.id);
    forgetVault(a.id);
    expect(listVaults().map((vault) => vault.id)).toEqual([b.id]);
    expect(activeVaultId()).toBe(DEFAULT_VAULT_ID);
  });
});


describe("a renamed vault tells its synced vault (#qbasczih)", () => {
  it("once, when it is the open one, and again later after a failure", async () => {
    const sent: string[] = [];
    const send = async (command: string, args: { name: string }) => { sent.push(`${command} ${args.name}`); return { synced: true }; };
    createVault("A", { id: "vault-a", now: 1 });
    await sendVaultName(send);
    renameVault("vault-a", "Work");
    await sendVaultName(send);
    expect(sent).toEqual([]);
    setActiveVault("vault-a");
    await sendVaultName(async () => { throw new Error("no_worker"); });
    await sendVaultName(send);
    await sendVaultName(send);
    expect(sent).toEqual(["sync.vault.rename Work"]);
    expect(listVaults()).toEqual([{ id: "vault-a", name: "Work", createdAt: 1 }]);
  });

  it("keeps a second rename made while the first was being sent", async () => {
    createVault("A", { id: "vault-a", now: 1 });
    setActiveVault("vault-a");
    renameVault("vault-a", "One");
    await sendVaultName(async () => renameVault("vault-a", "Two"));
    const sent: string[] = [];
    await sendVaultName(async (_, args) => { sent.push(args.name); });
    expect(sent).toEqual(["Two"]);
  });
});

describe("B6-7: the vault is named after the chosen folder", () => {
  it("takes the first path segment", () => {
    expect(vaultNameFromPaths(["My Vault/Note.md", "My Vault/.obsidian/app.json"])).toBe("My Vault");
    expect(vaultNameFromPaths([], "Imported vault")).toBe("Imported vault");
  });
});


describe("B3: vault switcher data", () => {
  it("renames a vault and keeps the other entries", () => {
    const a = createVault("A", { id: "vault-a", now: 1 });
    createVault("B", { id: "vault-b", now: 2 });
    renameVault(a.id, "  Renamed  ");
    expect(listVaults().find((vault) => vault.id === a.id)?.name).toBe("Renamed");
    renameVault(a.id, "   "); // empty keeps the old name
    expect(listVaults().find((vault) => vault.id === a.id)?.name).toBe("Renamed");
  });

  it("registers the default vault when it is renamed, and never marks it deletable", () => {
    renameVault(DEFAULT_VAULT_ID, "Main vault");
    expect(listVaults().find((vault) => vault.id === DEFAULT_VAULT_ID)?.name).toBe("Main vault");
    const entries = switcherVaults(listVaults(), DEFAULT_VAULT_ID, "Default vault");
    expect(entries.find((vault) => vault.id === DEFAULT_VAULT_ID)).toMatchObject({ name: "Main vault", deletable: false });
    expect(entries[0]?.id).toBe(DEFAULT_VAULT_ID); // the renamed default still leads
  });

  it("always lists the default vault and marks the active one, without deleting the default", () => {
    createVault("A", { id: "vault-a", now: 1 });
    const entries = switcherVaults(listVaults(), "vault-a", "Default vault");
    expect(entries.map((vault) => vault.id)).toEqual([DEFAULT_VAULT_ID, "vault-a"]);
    expect(entries.find((vault) => vault.id === DEFAULT_VAULT_ID)?.deletable).toBe(false);
    expect(entries.find((vault) => vault.id === "vault-a")?.active).toBe(true);

    // An active id that isn't registered (e.g. default) is still shown once.
    const onlyActive = switcherVaults([], "unregistered", "Default vault");
    expect(onlyActive.map((vault) => vault.id)).toEqual([DEFAULT_VAULT_ID, "unregistered"]);
  });
});
