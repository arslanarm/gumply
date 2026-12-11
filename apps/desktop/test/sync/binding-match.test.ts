import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SyncEngineHost } from "../../src/sync/engine-host.js";
import { saveBindings } from "../../src/sync/engine/onboarding.js";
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

  it("never binds an unrelated folder", async () => {
    const other = join(dir, "Other");
    await mkdir(other, { recursive: true });
    const bindings = [{ localFolder: join(dir, "My Vault"), vaultId: "v1" }];
    expect(await findBindingFor(bindings, other)).toBeUndefined();
  });

  it("folds case on Windows and macOS only", async () => {
    const bindings = [{ localFolder: "/Users/A/Vault", vaultId: "v1" }];
    expect((await findBindingFor(bindings, "/users/a/vault", { platform: "win32", realpath: async () => { throw new Error("no"); } }))?.vaultId).toBe("v1");
    expect((await findBindingFor(bindings, "/users/a/vault", { platform: "darwin", realpath: async () => { throw new Error("no"); } }))?.vaultId).toBe("v1");
    expect(await findBindingFor(bindings, "/users/a/vault", { platform: "linux", realpath: async () => { throw new Error("no"); } })).toBeUndefined();
  });
});
