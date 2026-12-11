import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
