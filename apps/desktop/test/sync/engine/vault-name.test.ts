import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateAccountKeyPair } from "@gumply/sync-crypto";
import { VaultStore } from "../../../../server/src/vault-store.js";
import { startTestSyncServer, type TestSyncServer } from "../../../../../packages/sync-test-server/src/index.js";
import { createHttpRemote, type Remote } from "../../../src/sync/engine/remote.js";
import { loadBindings, previewLink, startFirstDevice } from "../../../src/sync/engine/onboarding.js";
import { VaultSync, type LoopParams } from "../../../src/sync/engine/loop.js";
import { cleanVaultName, newerVaultName, readLocalVaultName, readVaultName, writeVaultName } from "../../../src/sync/engine/vault-name.js";

let server: TestSyncServer | null = null;
let dir = "";
const accountId = "00000000-0000-4000-8000-000000000001";
const deviceId = "00000000-0000-4000-8000-000000000002";
const author = (deviceName: string) => ({ account: accountId, device: `${deviceId}-${deviceName}`, deviceName });
const at = (minute: number) => new Date(Date.UTC(2026, 11, 11, 10, minute));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gumply-vault-name-"));
  server = await startTestSyncServer({ accountId, deviceSession: () => deviceId });
});
afterEach(async () => {
  await server?.close();
  server = null;
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const remote = (): Remote => ({
  ...createHttpRemote({ baseUrl: () => server!.baseUrl, getAccessToken: async () => "token", getDeviceSession: async () => "session" }),
  putWrapping: async () => undefined,
});

async function folder(root: string, files: Record<string, string>): Promise<VaultStore> {
  await mkdir(join(root, ".gumply"), { recursive: true });
  for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
  const store = new VaultStore(root);
  await store.init();
  return store;
}

const nameIn = async (root: string) =>
  readFile(join(root, ".gumply", "vault.json"), "utf8").then((text) => (JSON.parse(text) as { name: string }).name, () => null);
/** Names set aside in `.gumply/conflicts/`. */
async function setAside(root: string): Promise<string[]> {
  const names = await readdir(join(root, ".gumply", "conflicts")).catch(() => []);
  return Promise.all(names.map(async (name) => (JSON.parse(await readFile(join(root, ".gumply", "conflicts", name), "utf8")) as { name: string }).name));
}
/** A copy of the name file anywhere it could be made. */
const copies = async (root: string) => (await readdir(join(root, ".gumply"))).filter((name) => /^vault.+\.json$/.test(name));

const oldFile = (name: string) => JSON.stringify({ v: 1, name, renamedAt: at(0).toISOString() });

/** A synced vault on A; `b()` links an empty folder on B. */
async function vault(name?: string, options: Partial<LoopParams> = {}) {
  const first = await startFirstDevice({
    env: {}, syncDir: join(dir, "A-data"), root: join(dir, "A"), remote: remote(), store: await folder(join(dir, "A"), { "Page.md": "page\n", "Other.md": "other\n" }),
    accountId, account: await generateAccountKeyPair(), author: author("A"), now: () => at(0), ...(name ? { name } : {}),
  });
  const shared = { remote: remote(), vaultId: first.binding.vaultId, vaultKey: first.vaultKey, keysByEpoch: new Map([[first.epoch, first.vaultKey]]), epoch: first.epoch };
  const device = (who: string) => {
    const root = join(dir, who);
    const syncDir = join(dir, `${who}-data`);
    return {
      root,
      async sync(extra: Partial<LoopParams> = {}) {
        const binding = (await loadBindings(syncDir)).bindings[0]!;
        return new VaultSync({ ...shared, author: author(who), root, syncDir, store: new VaultStore(root), bindingId: binding.bindingId, bindingDir: join(syncDir, binding.bindingId), ...options, ...extra }).run();
      },
      async link(files: Record<string, string> = {}) {
        const { preview, execute } = await previewLink({ ...shared, author: author(who), env: {}, syncDir, accountId, root, bindingId: `bind-${who}`, store: await folder(root, files) });
        await execute();
        return preview;
      },
      rename: (to: string, minute: number) => writeVaultName(root, to, at(minute)),
    };
  };
  const key = async (epoch: number) => shared.keysByEpoch.get(epoch) ?? null;
  const a = device("A");
  const b = device("B");
  return { a, b, shared, listed: (from: Partial<Remote> = {}) => readVaultName({ remote: { ...shared.remote, ...from } as Remote, vaultId: shared.vaultId, keyFor: key }) };
}

describe("the vault's name in .gumply/vault.json (#qbasczih)", () => {
  it("turning sync on saves and syncs it, and the list reads it without the vault's files", async () => {
    const v = await vault("Home notes");
    expect(await nameIn(v.a.root)).toBe("Home notes");
    let blobs = 0;
    const counted = { getBlob: async (vaultId: string, blobId: string) => { blobs += 1; return v.shared.remote.getBlob!(vaultId, blobId); } };
    expect(await v.listed(counted)).toBe("Home notes");
    expect(blobs).toBe(1);
  });

  it("a vault without the file has no name", async () => {
    const v = await vault();
    expect(await v.listed()).toBeNull();
  });

  it("a rename reaches the list and the other device", async () => {
    const v = await vault("Home notes");
    await v.b.link();
    expect(await v.a.rename("  Work\nnotes ", 1)).toBe(true);
    expect(await v.a.rename("Work notes", 2)).toBe(false);
    await v.a.sync();
    expect(await v.listed()).toBe("Work notes");
    await v.b.sync();
    expect(await nameIn(v.b.root)).toBe("Work notes");
  });

  it("the list finds it in a snapshot, with older commits gone", async () => {
    const v = await vault("Home notes", { snapshotEveryCommits: 1, snapshotEveryBytes: 0 });
    await v.a.rename("Work notes", 1);
    await v.a.sync();
    server!.pruneCommitsBeforeSnapshot(v.shared.vaultId);
    expect(await v.shared.remote.latestSnapshot(v.shared.vaultId)).not.toBeNull();
    expect(await v.listed()).toBe("Work notes");
  });

  // [A renames at, B renames at, the name that stays]; A always syncs first.
  for (const named of [true, false]) {
    for (const [aAt, bAt, stays, goes] of [[1, 2, "From B", "From A"], [2, 1, "From A", "From B"]] as const) {
      it(`two renames at once keep the newer one, without a copy (${named ? "renamed" : "first names"}, ${stays})`, async () => {
        const v = await vault(named ? "Home notes" : undefined);
        await v.b.link();
        await v.a.rename("From A", aAt);
        await v.b.rename("From B", bAt);
        await v.a.sync();
        await v.b.sync();
        await v.a.sync();
        expect([await nameIn(v.a.root), await nameIn(v.b.root), await v.listed()]).toEqual([stays, stays, stays]);
        expect(await setAside(v.b.root)).toEqual([goes]);
        expect([...(await copies(v.a.root)), ...(await copies(v.b.root))]).toEqual([]);
      });
    }
  }

  it("a device that was away for long makes no copy either", async () => {
    const v = await vault("Home notes", { snapshotEveryCommits: 1, snapshotEveryBytes: 0 });
    await v.b.link();
    await v.a.rename("From A", 1);
    await v.a.sync();
    await v.a.rename("From A again", 2);
    await v.a.sync();
    server!.pruneCommitsBeforeSnapshot(v.shared.vaultId);
    await v.b.rename("From B", 3);
    expect((await v.b.sync()).longAbsent).toBe(true);
    expect(await nameIn(v.b.root)).toBe("From B");
    expect(await v.listed()).toBe("From B");
    expect(await setAside(v.b.root)).toEqual(["From A again"]);
    expect(await copies(v.b.root)).toEqual([]);
  });

  it("a read-only member's own rename gives way and uploads nothing", async () => {
    const v = await vault("Home notes");
    await v.b.link();
    await v.b.rename("Mine", 5);
    await v.a.rename("Work notes", 1);
    await v.a.sync();
    const head = server!.headSeq(v.shared.vaultId);
    await v.b.sync({ role: "read" });
    expect(await nameIn(v.b.root)).toBe("Work notes");
    expect(await setAside(v.b.root)).toEqual(["Mine"]);
    expect(server!.headSeq(v.shared.vaultId)).toBe(head);
  });

  it("linking keeps the vault's name and sets the folder's old one aside", async () => {
    const v = await vault("Home notes");
    const preview = await v.b.link({ ".gumply/vault.json": oldFile("Private diary") });
    expect(preview.plan.summary).toMatchObject({ upload: 0, differ: 0 });
    expect(await nameIn(v.b.root)).toBe("Home notes");
    expect(await setAside(v.b.root)).toEqual(["Private diary"]);
    expect(await copies(v.b.root)).toEqual([]);
    await v.b.sync();
    expect(await v.listed()).toBe("Home notes");
  });

  it("linking never gives the folder's old name to a vault without one", async () => {
    const v = await vault();
    const head = server!.headSeq(v.shared.vaultId);
    await v.b.link({ ".gumply/vault.json": oldFile("Private diary") });
    await v.b.sync();
    expect(await v.listed()).toBeNull();
    expect(await setAside(v.b.root)).toEqual(["Private diary"]);
    expect(server!.headSeq(v.shared.vaultId)).toBe(head);
  });
});

describe("writing the name", () => {
  it("keeps one line of at most 200 characters", () => {
    expect(cleanVaultName(" a\u0000 b ")).toBe("a b");
    expect(cleanVaultName("a\u202Etxt.b\u2066")).toBe("atxt.b");
    expect(cleanVaultName(" \n ")).toBeNull();
    expect([...cleanVaultName("é".repeat(300))!]).toHaveLength(200);
  });

  it("is always newer than the name it replaces, and keeps fields it doesn't know", async () => {
    const root = join(dir, "X");
    await folder(root, { ".gumply/vault.json": JSON.stringify({ v: 1, name: "Old", renamedAt: "2099-01-01T00:00:00.000Z", icon: "book" }) });
    expect(await writeVaultName(root, "New", at(0))).toBe(true);
    expect(JSON.parse(await readFile(join(root, ".gumply", "vault.json"), "utf8"))).toEqual({ v: 1, name: "New", renamedAt: "2099-01-01T00:00:00.001Z", icon: "book" });
    expect(await writeVaultName(root, "  ", at(1))).toBe(false);
  });

  it("an impossible time can't block a rename or win over one", async () => {
    const root = join(dir, "Z");
    for (const renamedAt of ["+275760-09-13T00:00:00.000Z", "9999-12-31T23:59:59.999Z"]) {
      const blocked = JSON.stringify({ v: 1, name: "Stuck", renamedAt });
      await folder(root, { ".gumply/vault.json": blocked });
      expect(await writeVaultName(root, "Free", at(5))).toBe(true);
      const written = await readFile(join(root, ".gumply", "vault.json"));
      expect(JSON.parse(written.toString())).toMatchObject({ name: "Free", renamedAt: at(5).toISOString() });
      const other = new TextEncoder().encode(blocked);
      expect([newerVaultName(written, other), newerVaultName(other, written)]).toEqual(["local", "remote"]);
    }
  });

  it("is read from the folder, and an unreadable file is no name (#3ptkbr8z)", async () => {
    const root = join(dir, "L");
    expect(await readLocalVaultName(root)).toBeNull();
    await folder(root, { ".gumply/vault.json": "{broken" });
    expect(await readLocalVaultName(root)).toBeNull();
    await writeVaultName(root, "Home notes", at(0));
    expect(await readLocalVaultName(root)).toBe("Home notes");
    await rm(join(root, ".gumply", "vault.json"));
    await mkdir(join(root, ".gumply", "vault.json"));
    expect(await readLocalVaultName(root)).toBeNull();
  });

  it("replaces a file that holds no name", async () => {
    const root = join(dir, "Y");
    await folder(root, { ".gumply/vault.json": "{broken" });
    expect(await writeVaultName(root, "New", at(0))).toBe(true);
    expect(await nameIn(root)).toBe("New");
  });
});
