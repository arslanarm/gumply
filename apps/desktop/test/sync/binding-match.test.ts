import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SyncEngineHost } from "../../src/sync/engine-host.js";
import { saveBindings } from "../../src/sync/engine/onboarding.js";
import { turnedOffVault } from "../../src/sync/turned-off.js";
import { findBindingFor } from "../../src/sync/binding-match.js";

let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "gumply-binding-match-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe("L-E3b: robust binding matching (owner bug)", () => {
  it("finds the binding with a trailing slash or a symlinked path", async () => {
    const vault = join(dir, "My Vault");
    const link = join(dir, "vault-link");
    await mkdir(vault, { recursive: true });
    await symlink(vault, link);
    const bindings = [{ localFolder: vault, vaultId: "v1" }];
    expect((await findBindingFor(bindings, `${vault}/`))?.vaultId).toBe("v1");
    expect((await findBindingFor(bindings, link))?.vaultId).toBe("v1");
  });

  it("a vault opened through a symlink syncs in the folder as it is open", async () => {
    const vault = join(dir, "Real");
    const link = join(dir, "real-link");
    const syncDir = join(dir, "sync");
    await mkdir(vault, { recursive: true });
    await symlink(vault, link);
    const binding = { localFolder: vault, vaultId: "v1", accountId: "a", bindingId: "b" };
    await saveBindings(syncDir, [binding]);
    const host = new SyncEngineHost({ syncDir, accountId: "a" } as never);
    expect(await host.bindingFor(link)).toEqual({ ...binding, localFolder: link });
    expect(await host.bindingFor(vault)).toEqual(binding);
  });

  it("marks the binding when another folder is at its path (#abdpia7m)", async () => {
    const vault = join(dir, "Ided");
    const make = async (id?: string) => {
      await mkdir(join(vault, ".gumply"), { recursive: true });
      if (id) await writeFile(join(vault, ".gumply", "sync-folder.json"), JSON.stringify({ v: 1, id }));
    };
    const bindings = [{ localFolder: vault, vaultId: "v1", folderId: "one" }];
    const replaced = async () => (await findBindingFor(bindings, vault))?.folderReplaced;
    // An unplugged drive is not another folder.
    expect(await findBindingFor(bindings, vault)).toEqual(bindings[0]);
    await make("one");
    expect(await findBindingFor(bindings, vault)).toEqual(bindings[0]);
    await rename(vault, `${vault}-gone`);
    await make("two");
    expect(await replaced()).toBe(true);
    await rm(vault, { recursive: true });
    await make();
    expect(await replaced()).toBe(true);
    // A binding from before folder ids: a round decides.
    expect(await findBindingFor([{ localFolder: vault, vaultId: "v1" }], vault)).toEqual({ localFolder: vault, vaultId: "v1" });
  });

  it("a folder id it can't read (EACCES) is not another folder (#a5zrq658)", async () => {
    const vault = join(dir, "Locked");
    await mkdir(join(vault, ".gumply"), { recursive: true });
    const file = join(vault, ".gumply", "sync-folder.json");
    await writeFile(file, JSON.stringify({ v: 1, id: "one" }));
    await chmod(file, 0o000);
    try {
      const bindings = [{ localFolder: vault, vaultId: "v1", folderId: "one" }];
      expect(await findBindingFor(bindings, vault)).toEqual(bindings[0]);
    } finally {
      await chmod(file, 0o644);
    }
  });

  it("never binds an unrelated folder", async () => {
    const other = join(dir, "Other");
    await mkdir(other, { recursive: true });
    const bindings = [{ localFolder: join(dir, "My Vault"), vaultId: "v1" }];
    expect(await findBindingFor(bindings, other)).toBeUndefined();
  });

  // Linux tells case apart; `stat` stands in for a disk that doesn't.
  const oneFolder = { realpath: async (path: string) => path, stat: async () => ({ dev: 1n, ino: 7n }) };

  it("takes another case for the same folder on Windows and macOS only", async () => {
    const bindings = [{ localFolder: "/Users/A/Vault", vaultId: "v1" }];
    expect((await findBindingFor(bindings, "/users/a/vault", { ...oneFolder, platform: "win32" }))?.vaultId).toBe("v1");
    expect((await findBindingFor(bindings, "/users/a/vault", { ...oneFolder, platform: "darwin" }))?.vaultId).toBe("v1");
    expect(await findBindingFor(bindings, "/users/a/vault", { ...oneFolder, platform: "linux" })).toBeUndefined();
  });

  it("never takes two folders that differ only in case for one", async () => {
    await mkdir(join(dir, "Case"));
    await mkdir(join(dir, "case"));
    const bindings = [{ localFolder: join(dir, "Case"), vaultId: "v1" }];
    for (const platform of ["darwin", "win32", "linux"] as const) {
      expect(await findBindingFor(bindings, join(dir, "case"), { platform })).toBeUndefined();
      expect((await findBindingFor(bindings, join(dir, "Case"), { platform }))?.vaultId).toBe("v1");
      // Each has its own link: the right one wins, whatever the order.
      const both = [...bindings, { localFolder: join(dir, "case"), vaultId: "v2" }];
      expect((await findBindingFor(both, `${join(dir, "case")}/`, { platform }))?.vaultId).toBe("v2");
    }
  });

  it("doesn't guess when the folder is gone or the drive has no folder ids", async () => {
    const bindings = [{ localFolder: "/Users/A/Vault", vaultId: "v1" }];
    expect(await findBindingFor(bindings, "/users/a/vault", { platform: "darwin" })).toBeUndefined();
    expect(await findBindingFor(bindings, "/users/a/vault", { ...oneFolder, stat: async () => ({ dev: 1n, ino: 0n }), platform: "win32" })).toBeUndefined();
  });

  it("turning off through a symlink is remembered for the folder itself", async () => {
    const vault = join(dir, "Off");
    const link = join(dir, "off-link");
    const syncDir = join(dir, "sync-off");
    await mkdir(vault);
    await symlink(vault, link);
    await saveBindings(syncDir, [{ localFolder: vault, vaultId: "v1", accountId: "a", bindingId: "b" }]);
    const host = new SyncEngineHost({ syncDir, accountId: "a" } as never);
    await host.turnOff((await host.bindingFor(link))!);
    expect(await host.bindingFor(vault)).toBeUndefined();
    expect(await turnedOffVault(syncDir, vault)).toBe("v1");
    expect(await turnedOffVault(syncDir, link)).toBe("v1");
  });
});
