import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateAccountKeyPair } from "@gumply/sync-crypto";
import { VaultStore } from "../../../../server/src/vault-store.js";
import { startTestSyncServer, type TestSyncServer } from "../../../../../packages/sync-test-server/src/index.js";
import { createHttpRemote } from "../../../src/sync/engine/remote.js";
import { addBinding, loadBindings, previewLink, saveBindings, startFirstDevice, updateBindings, type Binding } from "../../../src/sync/engine/onboarding.js";
import { VaultSync } from "../../../src/sync/engine/loop.js";

let server: TestSyncServer | null = null;
let dir = "";
const accountId = "00000000-0000-4000-8000-000000000001";
const deviceId = "00000000-0000-4000-8000-000000000002";
const author = (deviceName: string) => ({ account: accountId, device: deviceId, deviceName });
const pages = (name: string, count = 4) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`${name}${index}.md`, `${name} ${index}\n`]));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gumply-folder-id-"));
  server = await startTestSyncServer({ accountId, deviceSession: () => deviceId });
});
afterEach(async () => {
  await server?.close();
  server = null;
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const remote = () => ({
  ...createHttpRemote({ baseUrl: () => server!.baseUrl, getAccessToken: async () => "token", getDeviceSession: async () => "session" }),
  putWrapping: async () => undefined,
});

async function folder(root: string, files: Record<string, string>): Promise<VaultStore> {
  await mkdir(root, { recursive: true });
  for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
  const store = new VaultStore(root);
  await store.init();
  return store;
}

const idIn = async (root: string) => (JSON.parse(await readFile(join(root, ".gumply", "sync-folder.json"), "utf8")) as { id: string }).id;
const notes = async (root: string) => (await readdir(root)).filter((name) => name.endsWith(".md")).sort();

/** One device with four synced pages, and helpers for what happens to its folder afterwards. */
async function synced(files = pages("old")) {
  const root = join(dir, "A", "vault");
  const syncDir = join(dir, "A", "appdata");
  const account = await generateAccountKeyPair();
  const first = await startFirstDevice({ env: {}, syncDir, root, remote: remote(), store: await folder(root, files), accountId, account, author: author("A") });
  const shared = { remote: remote(), vaultId: first.binding.vaultId, vaultKey: first.vaultKey, keysByEpoch: new Map([[first.epoch, first.vaultKey]]), epoch: first.epoch, author: author("A") };
  const bound = async () => (await loadBindings(syncDir)).bindings.find((item) => item.localFolder === root)!;
  const sync = async () => {
    const binding = await bound();
    const store = new VaultStore(root);
    return new VaultSync({ ...shared, root, syncDir, store, bindingId: binding.bindingId, bindingDir: join(syncDir, binding.bindingId) });
  };
  const link = async (at: string, bindingId: string, to: Partial<typeof shared> = {}) =>
    previewLink({ ...shared, ...to, env: {}, syncDir, accountId, root: at, bindingId, store: new VaultStore(at) });
  const replace = async (files: Record<string, string>) => {
    await rename(root, `${root}-gone`);
    await folder(root, files);
  };
  /** As written by a version without folder ids. */
  const withoutId = async () => {
    await saveBindings(syncDir, (await loadBindings(syncDir)).bindings.map(({ folderId: _, ...binding }) => binding));
    await rm(join(root, ".gumply", "sync-folder.json"), { force: true });
  };
  return { root, syncDir, account, shared, bound, sync, link, replace, withoutId, head: () => server!.headSeq(shared.vaultId) };
}

describe("a binding belongs to one folder (#abdpia7m)", () => {
  it("turning sync on writes one id to the folder and the binding", async () => {
    const w = await synced();
    expect(await idIn(w.root)).toMatch(/^[\w-]{22}$/);
    expect((await w.bound()).folderId).toBe(await idIn(w.root));
    expect((await w.bound()).pending).toBe(false);
  });

  it("another folder at the same path never syncs, also on Continue, and the right one still does", async () => {
    const w = await synced();
    const head = w.head();
    await w.replace(pages("new"));
    const sync = await w.sync();
    await expect(sync.run()).rejects.toMatchObject({ code: "folder_replaced" });
    await expect(sync.continuePending()).rejects.toMatchObject({ code: "folder_replaced" });
    expect(w.head()).toBe(head);
    expect(await notes(w.root)).toEqual(Object.keys(pages("new")));

    await rename(w.root, `${w.root}-new`);
    await rename(`${w.root}-gone`, w.root);
    await writeFile(join(w.root, "later.md"), "later\n");
    expect((await sync.run()).uploaded).toBe(1);
  });

  it("a folder that isn't there (an unplugged drive) is not a mass delete", async () => {
    const w = await synced();
    const head = w.head();
    const sync = await w.sync();
    await rename(w.root, `${w.root}-gone`);
    await expect(sync.run()).rejects.toMatchObject({ code: "folder_missing" });
    expect(w.head()).toBe(head);
  });

  it("a copy of the folder put back at its path goes on syncing", async () => {
    const w = await synced();
    await cp(w.root, `${w.root}-backup`, { recursive: true });
    await rm(w.root, { recursive: true });
    await rename(`${w.root}-backup`, w.root);
    await writeFile(join(w.root, "later.md"), "later\n");
    expect((await (await w.sync()).run()).uploaded).toBe(1);
    expect(await notes(w.root)).toEqual([...Object.keys(pages("old")), "later.md"].sort());
  });

  it("a linked copy gets its own id, so it can't stand in for the first folder", async () => {
    const w = await synced();
    const copy = `${w.root}-copy`;
    await cp(w.root, copy, { recursive: true });
    await (await w.link(copy, "copy")).execute();
    expect(await idIn(copy)).not.toBe(await idIn(w.root));
    await rename(w.root, `${w.root}-gone`);
    await rename(copy, w.root);
    await expect((await w.sync()).run()).rejects.toMatchObject({ code: "folder_replaced" });
  });

  it("the id stays on its device", async () => {
    const w = await synced();
    const b = join(dir, "B", "vault");
    const store = await folder(b, {});
    const { execute } = await previewLink({ ...w.shared, env: {}, author: author("B"), syncDir: join(dir, "B", "appdata"), accountId, root: b, bindingId: "b", store });
    await execute();
    await (await w.sync()).run();
    expect(await notes(b)).toEqual(Object.keys(pages("old")));
    expect(await idIn(b)).not.toBe(await idIn(w.root));
  });

  it("linking again takes the new folder in and deletes nothing", async () => {
    const w = await synced();
    await w.replace(pages("new"));
    await (await w.link(w.root, "again")).execute();
    expect((await (await w.sync()).run()).pending).toBeUndefined();
    expect(await w.bound()).toMatchObject({ bindingId: "again", folderId: await idIn(w.root) });
    expect(await notes(w.root)).toEqual([...Object.keys(pages("new")), ...Object.keys(pages("old"))]);
  });

  it("a replaced folder may be linked to another vault; the right one may not", async () => {
    const w = await synced();
    const other = { vaultId: server!.createVault(accountId) };
    await expect(w.link(w.root, "other", other)).rejects.toMatchObject({ code: "folder_already_linked" });
    await w.replace(pages("new"));
    await expect(w.link(w.root, "other", other)).resolves.toBeDefined();
  });

  it("an unfinished first upload doesn't go on in another folder", async () => {
    const w = await synced();
    await saveBindings(w.syncDir, [{ ...(await w.bound()), pending: true }]);
    const head = w.head();
    await w.replace(pages("new"));
    await expect(startFirstDevice({ env: {}, syncDir: w.syncDir, root: w.root, remote: remote(), store: new VaultStore(w.root), accountId, account: w.account, author: author("A"), vaultKey: w.shared.vaultKey })).rejects.toMatchObject({ code: "folder_replaced" });
    expect(w.head()).toBe(head);
  });
});

describe("bindings from before folder ids (#abdpia7m)", () => {
  it("take an id on the first round, also after edits, a rename and a delete", async () => {
    const w = await synced();
    await w.withoutId();
    await writeFile(join(w.root, "old0.md"), "edited\n");
    await rename(join(w.root, "old1.md"), join(w.root, "renamed.md"));
    await rm(join(w.root, "old2.md"));
    expect((await (await w.sync()).run()).uploaded).toBeGreaterThan(0);
    expect((await w.bound()).folderId).toBe(await idIn(w.root));
  });

  it("never take the id of a folder that was already replaced", async () => {
    const w = await synced();
    await w.withoutId();
    const head = w.head();
    // One page of the same name and text, like the pages every new vault starts with.
    await w.replace({ ...pages("new"), "old0.md": "old 0\n" });
    await expect((await w.sync()).run()).rejects.toMatchObject({ code: "folder_replaced" });
    expect(w.head()).toBe(head);
    expect((await w.bound()).folderId).toBeUndefined();
  });

  it("say the folder isn't there when it isn't", async () => {
    const w = await synced();
    await w.withoutId();
    const sync = await w.sync();
    await rename(w.root, `${w.root}-gone`);
    await expect(sync.run()).rejects.toMatchObject({ code: "folder_missing" });
  });

  it("take an id when every page was only renamed: their bytes are still there (#a5zrq658)", async () => {
    const w = await synced();
    await w.withoutId();
    for (const name of Object.keys(pages("old"))) await rename(join(w.root, name), join(w.root, `moved-${name}`));
    expect((await (await w.sync()).run()).uploaded).toBeGreaterThan(0);
    expect((await w.bound()).folderId).toBe(await idIn(w.root));
  });

  it("take an id when every page was only edited: their names are still there (#a5zrq658)", async () => {
    const w = await synced();
    await w.withoutId();
    for (const name of Object.keys(pages("old"))) await writeFile(join(w.root, name), `edited ${name}\n`);
    expect((await (await w.sync()).run()).uploaded).toBeGreaterThan(0);
    expect((await w.bound()).folderId).toBe(await idIn(w.root));
  });

  it("still sync when the id can't be written, and take it once it can (#a5zrq658)", async () => {
    const w = await synced();
    await w.withoutId();
    const gumply = join(w.root, ".gumply");
    await chmod(gumply, 0o555);
    try {
      await writeFile(join(w.root, "later.md"), "later\n");
      expect((await (await w.sync()).run()).uploaded).toBe(1);
      expect((await w.bound()).folderId).toBeUndefined();
    } finally {
      await chmod(gumply, 0o755);
    }
    await (await w.sync()).run();
    expect((await w.bound()).folderId).toBe(await idIn(w.root));
  });

  it("keep an id the folder already has", async () => {
    const w = await synced();
    const id = await idIn(w.root);
    await saveBindings(w.syncDir, (await loadBindings(w.syncDir)).bindings.map(({ folderId: _, ...binding }) => binding));
    await (await w.sync()).run();
    expect((await w.bound()).folderId).toBe(id);
    expect(await idIn(w.root)).toBe(id);
  });
});

describe("one writer of vaults.json at a time (#a5zrq658)", () => {
  const other = (binding: Binding, n: number): Binding => ({ ...binding, bindingId: `other-${n}`, localFolder: join(dir, `other-${n}`), folderId: undefined });

  it("ten bindings added at once are all kept", async () => {
    const w = await synced();
    const mine = await w.bound();
    await Promise.all(Array.from({ length: 10 }, (_, n) => addBinding(w.syncDir, other(mine, n))));
    const ids = (await loadBindings(w.syncDir)).bindings.map((item) => item.bindingId).sort();
    expect(ids).toEqual([mine.bindingId, ...Array.from({ length: 10 }, (_, n) => `other-${n}`)].sort());
  });

  it("a round taking its id waits for a binding being written, and both are kept", async () => {
    const w = await synced();
    await w.withoutId();
    const sync = await w.sync();
    let run: Promise<unknown> | undefined;
    await updateBindings(w.syncDir, async (read) => {
      // The round starts while this write holds what it read; it must not write in between.
      run = sync.run();
      // Unlocked, the round adopts and finishes well within this; locked, it waits for us.
      await Promise.race([run, new Promise((resolve) => setTimeout(resolve, 1500))]);
      return [...read, other(read[0]!, 0)];
    });
    await run;
    const { bindings } = await loadBindings(w.syncDir);
    expect(bindings.map((item) => item.bindingId)).toContain("other-0");
    expect((await w.bound()).folderId).toBe(await idIn(w.root));
  });
});

describe("indexFitsFolder counts only the folder's own synced pages (#a5zrq658)", () => {
  const row = (path: string, base: string) => ({ fileId: path, path, localPath: path, kind: "page" as const, base, blobId: "b", epoch: 1 });
  const file = (path: string, hash: string) => ({ path, kind: "page" as const, hash, size: 1, mtimeMs: 0, ctimeMs: 0, ino: 0, scanAt: 0 });
  const here = [row("a.md", "h1"), row("b.md", "h2")];
  const present = [file("a.md", "h1"), file("b.md", "h2")];

  it("leaves out Trash rows", async () => {
    const { indexFitsFolder } = await import("../../../src/sync/engine/folder-id.js");
    const trash = [".trash/t1/x.md", ".trash/t2/y.md", ".trash/t3/z.md"].map((path, at) => row(path, `t${at}`));
    expect(indexFitsFolder([...here, ...trash], present)).toBe(true);
  });

  it("leaves out .gumply/ rows", async () => {
    const { indexFitsFolder } = await import("../../../src/sync/engine/folder-id.js");
    const own = [".gumply/graph.json", ".gumply/types.json", ".gumply/vault.json"].map((path, at) => ({ ...row(path, `g${at}`), kind: "settings" as const }));
    expect(indexFitsFolder([...here, ...own], present)).toBe(true);
  });

  it("still says no when most synced pages are gone", async () => {
    const { indexFitsFolder } = await import("../../../src/sync/engine/folder-id.js");
    expect(indexFitsFolder([...here, row("c.md", "h3"), row("d.md", "h4"), row("e.md", "h5")], present)).toBe(false);
  });
});

describe("indexFitsFolder and a newer version's files (#ygwdqiwm)", () => {
  it("doesn't count a file this version never writes as missing from the folder", async () => {
    const { indexFitsFolder } = await import("../../../src/sync/engine/folder-id.js");
    const row = (path: string, base: string) => ({ fileId: path, path, localPath: path, kind: "settings" as const, base, blobId: "b", epoch: 1 });
    const file = (path: string, hash: string) => ({ path, kind: "page" as const, hash, size: 1, mtimeMs: 0, ctimeMs: 0, ino: 0, scanAt: 0 });
    const rows = [row("a.md", "h1"), row(".future/one.json", "x1"), row(".future/two.json", "x2"), row(".future/three.json", "x3")];
    expect(indexFitsFolder(rows, [file("a.md", "h1")])).toBe(true);
  });
});
