/** #tcue7arx: accepting an invitation makes a new vault and never touches the open one. */
import { createHash, createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { platform } from "@gumply/sync-engine/platform";
import { setFsRetryWait } from "@gumply/sync-engine/fs-retry";
import { exportAccountPublicKey, generateAccountKeyPair, generateVaultKeyBytes } from "@gumply/sync-crypto";
import { addBinding, createHttpRemote, fetchRemoteManifest, loadBindings, saveBindings, VaultSync, type Remote } from "@gumply/sync-engine";
import { startTestSyncServer, type TestSyncServer } from "../../../../packages/sync-test-server/src/index.js";
import { VaultStore } from "../../../server/src/vault-store.js";
import { createC3Handlers } from "../../src/sync/bridge-handlers.js";
import { SyncEngineHost } from "../../src/sync/engine-host.js";
import type { SyncKeysStore } from "../../src/sync/keys-store.js";
import { ShareController } from "../../src/sync/share.js";
import { insideVault, LINK_RETRY_WAITS_MS, safeFolderName, SharedVaults, stepLine } from "../../src/sync/shared-vaults.js";
import { turnedOffVault } from "../../src/sync/turned-off.js";

const ADA = "account-ada";
const BOB = "account-bob";

let server: TestSyncServer | null = null;
let dir = "";

afterEach(async () => {
  await server?.close();
  server = null;
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function keysStore(): SyncKeysStore {
  const map = new Map<string, Map<number, Uint8Array>>();
  return {
    vaultKeysFor: async (vault: string) => new Map(map.get(vault) ?? []),
    setVaultKey: async (vault: string, epoch: number, key: Uint8Array) => {
      map.set(vault, new Map([...(map.get(vault) ?? []), [epoch, key]]));
    },
    deleteVaultKeys: async (vault: string) => void map.delete(vault),
  } as unknown as SyncKeysStore;
}

/** Every file under a folder: path → bytes and mtime, so a rewrite counts as a change too. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile()) out[path] = `${(await stat(path)).mtimeMs}:${(await readFile(path)).toString("base64")}`;
    else out[path] = "dir";
  }
  return out;
}

/** Ada shares a vault with one page; Bob has a non-empty private vault open. */
async function world(role: "edit" | "read" = "edit") {
  dir = await mkdtemp(join(tmpdir(), "gumply-shared-vaults-"));
  server = await startTestSyncServer({
    accountId: ADA,
    auth: {
      verify: async (token) => ({ subject: token }),
      resolveAccount: async (identity) => ({ id: (identity as { subject: string }).subject }),
      isAllowlisted: async () => true,
    },
    deviceSession: (req) => {
      const value = req.headers["x-gumply-device-session"];
      return typeof value === "string" ? value : null;
    },
  });
  const test = server;
  test.createAccount(BOB);
  const person = async (id: string, email: string) => {
    const account = await generateAccountKeyPair();
    const publicKey = await exportAccountPublicKey(account);
    const deviceId = test.registerDevice(id, { name: id, publicKey, established: true });
    test.putAccountPublic(id, publicKey);
    test.setAccountEmail(id, email);
    const remote = createHttpRemote({ baseUrl: () => test.baseUrl, getAccessToken: async () => id, getDeviceSession: async () => deviceId });
    const keys = keysStore();
    const syncDir = join(dir, id, "appdata", "sync");
    const share = new ShareController({ keys, account, accountId: id, remote: () => remote, syncDir });
    return { account, remote, keys, syncDir, share, author: { account: id, device: deviceId, deviceName: `${id} laptop` } };
  };
  const ada = await person(ADA, "ada@example.test");
  const bob = await person(BOB, "bob@example.test");

  const vaultId = test.createVault(ADA);
  const vaultKey = generateVaultKeyBytes();
  await ada.keys.setVaultKey(vaultId, 1, vaultKey);
  const adaRoot = join(dir, ADA, "vault");
  await mkdir(adaRoot, { recursive: true });
  await writeFile(join(adaRoot, "Plan.md"), "shared page\n");
  const adaStore = new VaultStore(adaRoot);
  await adaStore.init();
  const adaParams = { root: adaRoot, bindingDir: join(ada.syncDir, "a"), vaultId, remote: ada.remote, store: adaStore, vaultKey, keysByEpoch: new Map([[1, vaultKey]]), epoch: 1, author: ada.author };
  await new VaultSync(adaParams).run();
  const code = (await ada.share.lookup("bob@example.test")).code;
  await ada.share.invite({ vaultId, accountId: BOB, role, codeConfirmed: true, qr: code.qr });

  const documents = join(dir, BOB, "Documents");
  const openVault = join(dir, BOB, "Private");
  await mkdir(join(openVault, "Journal"), { recursive: true });
  await mkdir(documents, { recursive: true });
  await writeFile(join(openVault, "My diary.md"), "private\n");
  // The same path as a shared page: a merge would show up as a change here too.
  await writeFile(join(openVault, "Plan.md"), "my own plan\n");
  await writeFile(join(openVault, "Journal", "Day.md"), "also private\n");

  const app = { open: openVault, store: null as VaultStore | null, online: true, switchTo: true, picked: null as string | null, known: [openVault] };
  // A real store on the open vault: a link to it would work, and would leak.
  app.store = new VaultStore(openVault);
  await app.store.init();
  const offline: Remote = new Proxy(bob.remote, { get: () => async () => { throw new Error("fetch failed"); } });
  const host = new SyncEngineHost({
    syncDir: bob.syncDir,
    keys: bob.keys,
    remote: () => (app.online ? bob.remote : offline),
    storeFor: (root) => {
      if (root !== app.open || !app.store) throw Object.assign(new Error("vault_not_open"), { code: "vault_not_open" });
      return app.store;
    },
    isOpen: (root) => root === app.open,
    author: bob.author,
    accountId: BOB,
    account: bob.account,
  });
  const events: Array<{ state: string; error?: string; folder?: string }> = [];
  const logs: string[] = [];
  const waits: number[] = [];
  const shared: SharedVaults = new SharedVaults({
    syncDir: bob.syncDir,
    parents: () => [join(documents, "Gumply"), documents],
    knownVaults: () => app.known,
    nameFor: (email, own) => (own ? "Synced vault" : email ? `Shared by ${email}` : "Shared vault"),
    pickParent: async () => app.picked,
    open: async (folder) => {
      app.known.push(folder);
      if (!app.switchTo) return;
      app.open = folder;
      app.store = new VaultStore(folder);
      await app.store.init();
      await shared.finish(folder);
    },
    openRoot: () => app.open,
    host: () => host,
    publish: (state) => void events.push(state),
    log: (line) => void logs.push(line),
  });
  // A link that failed on a held file waits before it is tried again: here, only noted.
  shared.sleep = async (ms) => void waits.push(ms);
  /** Another vault of Ada's, with its own page, shared with Bob too. */
  const shareSecond = async (): Promise<string> => {
    const second = test.createVault(ADA);
    const key = generateVaultKeyBytes();
    await ada.keys.setVaultKey(second, 1, key);
    const root = join(dir, ADA, "second");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "Second.md"), "second vault\n");
    const store = new VaultStore(root);
    await store.init();
    await new VaultSync({ ...adaParams, root, bindingDir: join(ada.syncDir, "b"), vaultId: second, store, vaultKey: key, keysByEpoch: new Map([[1, key]]) }).run();
    const again = (await ada.share.lookup("bob@example.test")).code;
    await ada.share.invite({ vaultId: second, accountId: BOB, role: "edit", codeConfirmed: true, qr: again.qr });
    return second;
  };
  // The real commands, as the window sends them.
  const handlers = createC3Handlers({ setup: { state: async () => ({ phase: "ready" }) } as never, share: async () => bob.share, publish: () => undefined, host: () => host, currentRoot: () => app.open, shared });
  const invites = (await handlers["sync.invites.list"]!({})) as Array<{ id: string; code: { qr: string } }>;
  const accept = async (qr = invites[0]!.code.qr, inviteId = invites[0]!.id) =>
    (await handlers["sync.invites.accept"]!({ inviteId, codeConfirmed: true, qr })) as { vaultId: string; opened: boolean };
  const remoteFiles = async () => [...(await fetchRemoteManifest(adaParams)).manifest.files.values()].map((file) => file.path).sort();
  return { test, ada, bob, vaultId, documents, openVault, app, host, shared, handlers, shareSecond, inviteId: invites[0]!.id, accept, remoteFiles, events, logs, waits };
}

const names = async (folder: string) => (await readdir(folder)).sort();

describe("accepting a shared vault (#tcue7arx)", { timeout: 60_000 }, () => {
  it("leaves a non-empty open vault byte-identical and sends none of its files", async () => {
    const w = await world();
    const before = await snapshot(w.openVault);
    const commits = w.test.commits(w.vaultId);
    const blobs = w.test.blobRows(w.vaultId);

    const result = await w.accept();

    const folder = join(w.documents, "Gumply", "Shared by ada@example.test");
    expect(result).toEqual({ vaultId: w.vaultId, opened: true });
    expect(await snapshot(w.openVault)).toEqual(before);
    expect(await w.remoteFiles()).toEqual(["Plan.md"]);
    const serverUntouched = () => {
      expect(w.test.commits(w.vaultId)).toEqual(commits);
      expect(w.test.blobRows(w.vaultId)).toEqual(blobs);
    };
    serverUntouched();
    // Nothing of Bob's reached any vault on the server, not only this one.
    expect(w.test.vaultCount()).toBe(1);

    expect(await readFile(join(folder, "Plan.md"), "utf8")).toBe("shared page\n");
    expect((await loadBindings(w.bob.syncDir)).bindings).toMatchObject([{ localFolder: folder, vaultId: w.vaultId, pending: false }]);
    expect(await w.handlers["sync.state"]!({})).not.toHaveProperty("openingShared");

    // And an ordinary round of the new vault still sends nothing private.
    await w.host.run((await w.host.bindingFor(folder))!);
    serverUntouched();
    expect(await snapshot(w.openVault)).toEqual(before);
  });

  it("a read-only member gets the vault too", async () => {
    const w = await world("read");
    expect(await w.accept()).toMatchObject({ opened: true });
    expect(await names(w.app.open)).toContain("Plan.md");
    expect(await w.shared.pendingFor(w.app.open)).toBeUndefined();
  });

  it("never reuses an existing folder: the next one is (2)", async () => {
    const w = await world();
    const taken = join(w.documents, "Gumply", "Shared by ada@example.test");
    await mkdir(taken, { recursive: true });
    await writeFile(join(taken, "Mine.md"), "keep\n");
    expect(await w.handlers["sync.shared.folder"]!({ inviteId: w.inviteId })).toEqual({ folder: `${taken} (2)` });
    await w.accept();
    expect(w.app.open).toBe(`${taken} (2)`);
    expect(await names(taken)).toEqual(["Mine.md"]);
    expect(await w.remoteFiles()).toEqual(["Plan.md"]);
  });

  it("doesn't put the new vault inside another vault", async () => {
    const w = await world();
    // Documents/Gumply is where a first vault usually lives.
    await mkdir(join(w.documents, "Gumply", ".gumply"), { recursive: true });
    await w.accept();
    expect(w.app.open).toBe(join(w.documents, "Shared by ada@example.test"));
    expect(await names(join(w.documents, "Gumply"))).toEqual([".gumply"]);
  });

  it("Choose folder… moves the new vault, and refuses a folder in a vault or in another sync app", async () => {
    const w = await world();
    const choose = () => w.handlers["sync.shared.choose"]!({ inviteId: w.inviteId });
    w.app.picked = join(w.openVault, "Journal");
    await expect(choose()).rejects.toMatchObject({ code: "folder_in_vault" });
    const synced = join(dir, BOB, "Elsewhere");
    await mkdir(join(synced, ".stfolder"), { recursive: true });
    w.app.picked = synced;
    await expect(choose()).rejects.toMatchObject({ code: "folder_synced" });
    const own = join(dir, BOB, "Work");
    await mkdir(own);
    w.app.picked = own;
    expect(await choose()).toEqual({ folder: join(own, "Shared by ada@example.test"), picked: true });
    w.app.picked = null;
    expect(await choose()).toEqual({ folder: join(own, "Shared by ada@example.test"), picked: false });
    await w.accept();
    expect(w.app.open).toBe(join(own, "Shared by ada@example.test"));
  });

  it("linking a vault with files to the shared one says whose it is and what they will see (#fzp6zb3i)", async () => {
    const w = await world();
    await w.accept();
    const link = async (root: string) => {
      w.app.open = root;
      w.app.store = new VaultStore(root);
      await w.app.store.init();
      return (await w.handlers["sync.vault.previewLink"]!({ root, vaultId: w.vaultId })) as { sharing?: unknown };
    };
    expect((await link(w.openVault)).sharing).toEqual({ owner: "ada@example.test", files: ["Journal/Day.md", "My diary.md", "Plan.md"] });
    expect(await w.remoteFiles()).toEqual(["Plan.md"]);
    const empty = join(dir, BOB, "Empty");
    await mkdir(empty);
    expect(await link(empty)).not.toHaveProperty("sharing");
  });

  it("linking a vault with files as a reader sends nothing, and lists them as not synced (#crqrgwiu)", async () => {
    const w = await world("read");
    await w.accept();
    const root = w.openVault;
    w.app.open = root;
    w.app.store = new VaultStore(root);
    await w.app.store.init();
    const sent: string[] = [];
    for (const name of ["putBlob", "putBlobStream", "postCommit"] as const) {
      const real = w.bob.remote[name] as (...args: unknown[]) => Promise<unknown>;
      Object.assign(w.bob.remote, { [name]: (...args: unknown[]) => { sent.push(name); return real(...args); } });
    }
    const mine = ["Journal/Day.md", "My diary.md", "Plan.md"];
    const preview = (await w.handlers["sync.vault.previewLink"]!({ root, vaultId: w.vaultId })) as { previewId: string };
    expect(preview).toMatchObject({ readOnly: { files: mine } });
    expect(preview).not.toHaveProperty("sharing");
    expect(await w.handlers["sync.vault.confirmLink"]!({ previewId: preview.previewId })).toEqual({ ok: true });
    await w.host.run((await w.host.bindingFor(root))!);

    expect(w.host.state(w.vaultId)).toMatchObject({ state: "idle", role: "read" });
    expect(w.host.state(w.vaultId)?.notSynced).toEqual(expect.arrayContaining(mine));
    expect((await loadBindings(w.bob.syncDir)).bindings.find((item) => item.localFolder === root)).toMatchObject({ vaultId: w.vaultId, pending: false });
    expect(sent).toEqual([]);
    expect(await w.remoteFiles()).toEqual(["Plan.md"]);
    // Both versions of the page are here.
    expect(await readFile(join(root, "Plan.md"), "utf8")).toBe("my own plan\n");
    const copy = (await names(root)).find((name) => name.startsWith("Plan ("))!;
    expect(await readFile(join(root, copy), "utf8")).toBe("shared page\n");
  });

  it("a member who becomes a reader after the preview is still linked, without uploads (#crqrgwiu)", async () => {
    const w = await world();
    await w.accept();
    const root = w.openVault;
    w.app.open = root;
    w.app.store = new VaultStore(root);
    await w.app.store.init();
    const { previewId } = (await w.handlers["sync.vault.previewLink"]!({ root, vaultId: w.vaultId })) as { previewId: string };
    await w.ada.remote.setMemberRole!(w.vaultId, BOB, "read");
    await w.handlers["sync.vault.confirmLink"]!({ previewId });
    await w.host.run((await w.host.bindingFor(root))!);
    expect(w.host.state(w.vaultId)?.notSynced).toContain("My diary.md");
    expect(await w.remoteFiles()).toEqual(["Plan.md"]);
  });

  describe("a reader becomes an editor (#v6nns3e8)", () => {
    type World = Awaited<ReturnType<typeof world>>;
    const MINE = ["Journal/Day.md", "My diary.md", "Plan.md"];
    const binding = async (w: World) => (await w.host.bindingFor(w.app.open))!;
    const round = async (w: World) => w.host.run(await binding(w));
    const promote = (w: World) => w.ada.remote.setMemberRole!(w.vaultId, BOB, "edit");
    const heldBack = (w: World) => w.host.state(w.vaultId)?.heldBack;
    const asked = (w: World) => (heldBack(w)?.files ?? []).filter((file) => file.ask).map((file) => file.path).filter((path) => !path.includes("("));
    const answer = (w: World, upload: boolean) => w.handlers["sync.heldBack.answer"]!({ upload, files: heldBack(w)!.files.map((file) => file.path) });
    const outbox = async (w: World) => readFile(join(w.bob.syncDir, (await binding(w)).bindingId, "outbox", "pending.json"), "utf8").catch(() => null);
    const open = async (w: World, root: string) => {
      w.app.open = root;
      w.app.store = new VaultStore(root);
      await w.app.store.init();
    };
    /** Bob linked `root` as a reader; `rounds` of his ran before Ada let him edit. */
    const linked = async (root: (w: World) => string | Promise<string>, rounds = 1): Promise<World> => {
      const w = await world("read");
      await w.accept();
      await open(w, await root(w));
      const { previewId } = (await w.handlers["sync.vault.previewLink"]!({ root: w.app.open, vaultId: w.vaultId })) as { previewId: string };
      await w.handlers["sync.vault.confirmLink"]!({ previewId });
      for (let index = 0; index < rounds; index += 1) await round(w);
      return w;
    };
    const ownVault = (w: World) => w.openVault;

    for (const rounds of [0, 1, 2]) {
      it(`sends nothing until they agree (${rounds} rounds as a reader)`, async () => {
        const w = await linked(ownVault, rounds);
        const commits = w.test.commits(w.vaultId);
        const blobs = w.test.blobRows(w.vaultId);
        await promote(w);
        for (let index = 0; index < 3; index += 1) await round(w);

        expect(w.test.commits(w.vaultId)).toEqual(commits);
        expect(w.test.blobRows(w.vaultId)).toEqual(blobs);
        expect(w.host.state(w.vaultId)).toMatchObject({ state: "idle", role: "edit", heldBack: { owner: "ada@example.test" } });
        expect(asked(w)).toEqual(MINE);
        expect(await w.handlers["sync.state"]!({})).toMatchObject({ heldBack: { owner: "ada@example.test" } });

        await answer(w, true);
        expect(await w.remoteFiles()).toEqual(expect.arrayContaining(MINE));
        expect(heldBack(w)).toBeUndefined();
      });
    }

    it("Keep them here: they stay, a new page syncs, and only a change asks again", async () => {
      const w = await linked(ownVault);
      await promote(w);
      await round(w);
      await answer(w, false);
      await writeFile(join(w.app.open, "Meeting.md"), "for everyone\n");
      await round(w);
      expect(await w.remoteFiles()).toEqual(["Meeting.md", "Plan.md"]);
      expect(asked(w)).toEqual([]);
      expect(heldBack(w)!.files.map((file) => file.path)).toEqual(expect.arrayContaining(MINE));

      await writeFile(join(w.app.open, "My diary.md"), "still private\n");
      await round(w);
      expect(asked(w)).toEqual(["My diary.md"]);
      expect(await w.remoteFiles()).toEqual(["Meeting.md", "Plan.md"]);
    });

    it("while nobody has answered, other people's changes still arrive", async () => {
      const w = await linked(ownVault);
      await promote(w);
      await round(w);
      const ada = new VaultStore(join(dir, ADA, "vault"));
      await ada.init();
      await writeFile(join(dir, ADA, "vault", "News.md"), "from Ada\n");
      const key = (await w.ada.keys.vaultKeysFor(w.vaultId)).get(1)!;
      await new VaultSync({ root: join(dir, ADA, "vault"), bindingDir: join(w.ada.syncDir, "a"), vaultId: w.vaultId, remote: w.ada.remote, store: ada, vaultKey: key, keysByEpoch: new Map([[1, key]]), epoch: 1, author: w.ada.author }).run();
      await round(w);
      expect(await readFile(join(w.app.open, "News.md"), "utf8")).toBe("from Ada\n");
      expect(asked(w)).toEqual(MINE);
    });

    it("an edit and a delete made as a reader are asked about too", async () => {
      const w = await world("read");
      await w.accept();
      await round(w);
      await writeFile(join(w.app.open, "Plan.md"), "my version\n");
      await round(w);
      await promote(w);
      await round(w);
      expect(heldBack(w)!.files).toEqual([{ path: "Plan.md", action: "upload", ask: true }]);
      await rm(join(w.app.open, "Plan.md"));
      await round(w);
      expect(heldBack(w)!.files).toEqual([{ path: "Plan.md", action: "delete", ask: true }]);
      expect(await w.remoteFiles()).toEqual(["Plan.md"]);
    });

    it("a live session is refused for a held page only, and not for a reader", async () => {
      const w = await linked(ownVault);
      const isHeld = async (path: string) => w.host.isHeldBack(await binding(w), path);
      expect(await isHeld("Plan.md")).toBe(false);
      await promote(w);
      await round(w);
      expect(await isHeld("Plan.md")).toBe(true);
      expect(await isHeld("Other.md")).toBe(false);
    });

    it("until the first round as an editor is done, or when its state can't be read, every page counts as held", async () => {
      const w = await linked(ownVault);
      const isHeld = async (path: string) => w.host.isHeldBack(await binding(w), path);
      await promote(w);
      const real = w.bob.remote.listCommits;
      Object.assign(w.bob.remote, { listCommits: () => Promise.reject(new TypeError("fetch failed")) });
      await round(w).catch(() => undefined);
      // The new role is known, but nothing has been compared yet.
      expect((await binding(w)).role).toBe("edit");
      expect(heldBack(w)).toBeUndefined();
      expect(await isHeld("Plan.md")).toBe(true);

      Object.assign(w.bob.remote, { listCommits: real });
      await round(w);
      expect(await isHeld("Other.md")).toBe(false);
      await writeFile(join(w.bob.syncDir, (await binding(w)).bindingId, "state.json"), "{broken");
      expect(await isHeld("Other.md")).toBe(true);
    });

    /** The link has only a folder to send, so it gets as far as the commit (`postCommit`). */
    const emptyFolder = async (w: World) => {
      const root = join(dir, BOB, "Almost empty");
      await mkdir(join(root, "Secret plans"), { recursive: true });
      await writeFile(join(root, "Plan.md"), "shared page\n");
      return root;
    };

    it("a reader's link that adds only an empty folder sends no commit", async () => {
      const sent: string[] = [];
      const w = await linked(async (w) => {
        const real = w.bob.remote.postCommit;
        Object.assign(w.bob.remote, { postCommit: (...args: Parameters<typeof real>) => { sent.push("postCommit"); return real(...args); } });
        return emptyFolder(w);
      });
      await round(w);
      expect(sent).toEqual([]);
      expect(await names(w.app.open)).toContain("Secret plans");
    });

    it("a commit left from the reader's time is dropped, and the folder is asked about", async () => {
      const w = await linked(emptyFolder, 0);
      expect(await outbox(w)).not.toBeNull();
      const commits = w.test.commits(w.vaultId);
      await promote(w);
      await round(w);
      await round(w);
      expect(w.test.commits(w.vaultId)).toEqual(commits);
      expect(await outbox(w)).toBeNull();
      expect(asked(w)).toEqual(["Secret plans/"]);
      await answer(w, true);
      expect(w.test.commits(w.vaultId)).toHaveLength(commits.length + 1);
    });
  });

  describe("Download… makes a new vault (#e38iyzkh)", () => {
    type World = Awaited<ReturnType<typeof world>>;
    const NAME = "Shared by ada@example.test";
    /** The account has the vault, this computer doesn't: what a second device sees. */
    const elsewhere = async (w: World) => {
      await w.accept();
      await saveBindings(w.bob.syncDir, []);
      await rm(w.app.open, { recursive: true, force: true });
      w.app.open = w.openVault;
      w.app.known = [w.openVault];
      w.app.store = new VaultStore(w.openVault);
      await w.app.store.init();
    };
    const download = (w: World, vaultId = w.vaultId) => w.handlers["sync.vault.download"]!({ vaultId });
    const userFiles = async (folder: string) => Object.fromEntries(Object.entries(await snapshot(folder))
      .filter(([path, value]) => value !== "dir" && !path.includes(`${folder}/.gumply/`))
      .map(([path, value]) => [path.slice(folder.length + 1), Buffer.from(value.split(":")[1]!, "base64").toString("utf8")]));

    it("leaves the open vault byte-identical, sends nothing, and matches the server", async () => {
      const w = await world();
      await elsewhere(w);
      const before = await snapshot(w.openVault);
      const server = [w.test.commits(w.vaultId), w.test.blobRows(w.vaultId), w.test.vaultCount()];

      const folder = join(w.documents, "Gumply", NAME);
      expect(await w.handlers["sync.vault.place"]!({ vaultId: w.vaultId })).toEqual({ folder });
      expect(await download(w)).toEqual({ vaultId: w.vaultId, opened: true });

      expect(await snapshot(w.openVault)).toEqual(before);
      expect(await userFiles(folder)).toEqual({ "Plan.md": "shared page\n" });
      await w.host.run((await w.host.bindingFor(folder))!);
      expect([w.test.commits(w.vaultId), w.test.blobRows(w.vaultId), w.test.vaultCount()]).toEqual(server);
      expect(await snapshot(w.openVault)).toEqual(before);
      expect((await loadBindings(w.bob.syncDir)).bindings).toMatchObject([{ localFolder: folder, vaultId: w.vaultId, pending: false }]);
    });

    it("your own vault has nobody's name on it, and goes where you choose", async () => {
      const w = await world();
      const { binding } = (await w.handlers["sync.vault.turnOn"]!({ root: w.openVault })) as { binding: { vaultId: string } };
      const files = await userFiles(w.openVault);
      await saveBindings(w.bob.syncDir, []);
      const before = await snapshot(w.openVault);
      const place = join(dir, BOB, "Elsewhere");
      await mkdir(place);
      w.app.picked = place;
      const folder = join(place, "Synced vault");
      expect(await w.handlers["sync.vault.choosePlace"]!({ vaultId: binding.vaultId })).toEqual({ folder, picked: true });
      expect(await names(place)).toEqual([]);
      await download(w, binding.vaultId);
      expect(w.app.open).toBe(folder);
      expect(await userFiles(folder)).toEqual(files);
      expect(await snapshot(w.openVault)).toEqual(before);
    });

    it("a vault that is already here is opened, not downloaded again", async () => {
      const w = await world();
      await w.accept();
      const folder = w.app.open;
      w.app.open = w.openVault;
      await expect(download(w)).rejects.toMatchObject({ code: "already_here" });
      expect(await names(join(w.documents, "Gumply"))).toEqual([NAME]);
      expect(await w.handlers["sync.vault.openLocal"]!({ vaultId: w.vaultId })).toEqual({ opened: true });
      expect(w.app.open).toBe(folder);
      // Already open: nothing is opened again.
      const opened = w.app.known.length;
      expect(await w.handlers["sync.vault.openLocal"]!({ vaultId: w.vaultId })).toEqual({ opened: true });
      expect(w.app.known).toHaveLength(opened);
      // A cancelled switch (unsaved changes) says so.
      w.app.switchTo = false;
      w.app.open = w.openVault;
      expect(await w.handlers["sync.vault.openLocal"]!({ vaultId: w.vaultId })).toEqual({ opened: false });
      expect(w.app.open).toBe(w.openVault);
    });

    it("a folder deleted since then doesn't count as here", async () => {
      const w = await world();
      await w.accept();
      await rm(w.app.open, { recursive: true, force: true });
      w.app.open = w.openVault;
      await expect(w.handlers["sync.vault.openLocal"]!({ vaultId: w.vaultId })).rejects.toMatchObject({ code: "not_here" });
      await download(w);
      expect(await userFiles(w.app.open)).toEqual({ "Plan.md": "shared page\n" });
    });

    it("another folder at the vault's old path is neither opened nor counted as here", async () => {
      const w = await world();
      await w.accept();
      const folder = w.app.open;
      w.app.open = w.openVault;
      // Kept elsewhere, so the new folder can't get the same inode.
      await rename(folder, `${folder} moved`);
      await mkdir(folder);
      await writeFile(join(folder, "Stranger.md"), "someone else's\n");
      await expect(w.handlers["sync.vault.openLocal"]!({ vaultId: w.vaultId })).rejects.toMatchObject({ code: "not_here" });
      expect(w.app.open).toBe(w.openVault);
      // Nor when that folder is the open one.
      w.app.open = folder;
      await expect(w.handlers["sync.vault.openLocal"]!({ vaultId: w.vaultId })).rejects.toMatchObject({ code: "not_here" });
      w.app.open = w.openVault;
      expect(await download(w)).toMatchObject({ opened: true });
      expect(w.app.open).toBe(`${folder} (2)`);
      expect(await userFiles(w.app.open)).toEqual({ "Plan.md": "shared page\n" });
      expect(await userFiles(folder)).toEqual({ "Stranger.md": "someone else's\n" });
      expect(await w.remoteFiles()).toEqual(["Plan.md"]);
    });

    it("the list says whose each vault is and whether it is on this computer", async () => {
      const w = await world();
      const { binding } = (await w.handlers["sync.vault.turnOn"]!({ root: w.openVault })) as { binding: { vaultId: string } };
      const listed = async () => Object.fromEntries(((await w.handlers["sync.vault.list"]!({})) as Array<{ vaultId: string }>).map(({ vaultId, ...row }) => [vaultId, row]));
      expect((await listed())[binding.vaultId]).toMatchObject({ name: "Private", own: true, place: "open" });
      await w.accept();
      const both = await listed();
      expect(both[binding.vaultId]).toMatchObject({ own: true, place: "here" });
      expect(both[w.vaultId]).toMatchObject({ own: false, ownerEmail: "ada@example.test", place: "open" });
      await rename(w.app.open, `${w.app.open} moved`);
      w.app.open = w.openVault;
      const later = await listed();
      expect(later[w.vaultId]).not.toHaveProperty("place");
      expect(later[binding.vaultId]).toMatchObject({ place: "open" });
    });

    it("your own named vault goes into a folder of that name", async () => {
      const w = await world();
      const { binding } = (await w.handlers["sync.vault.turnOn"]!({ root: w.openVault })) as { binding: { vaultId: string } };
      await saveBindings(w.bob.syncDir, []);
      await w.handlers["sync.vault.list"]!({});
      const folder = join(w.documents, "Gumply", "Private");
      expect(await w.handlers["sync.vault.place"]!({ vaultId: binding.vaultId })).toEqual({ folder });
      await download(w, binding.vaultId);
      expect(w.app.open).toBe(folder);
      // Someone else's vault is named after them, whatever they call it.
      const shared = w.shared.downloadOf({ vaultId: w.vaultId, ownerEmail: "ada@example.test", own: false, name: "Trip" });
      expect(await w.shared.location(shared)).toEqual({ folder: join(w.documents, "Gumply", NAME) });
    });

    it("a vault open through a symlink is already open", async () => {
      const w = await world();
      await w.accept();
      const link = join(dir, BOB, "Link");
      await symlink(w.app.open, link, "junction");
      w.app.open = link;
      const opened = w.app.known.length;
      expect(await w.handlers["sync.vault.openLocal"]!({ vaultId: w.vaultId })).toEqual({ opened: true });
      expect(w.app.known).toHaveLength(opened);
    });

    it("with two folders of one vault, the open one is the one", async () => {
      const w = await world();
      await w.accept();
      const first = (await loadBindings(w.bob.syncDir)).bindings;
      await saveBindings(w.bob.syncDir, []);
      await download(w);
      const second = w.app.open;
      await saveBindings(w.bob.syncDir, [...first, ...(await loadBindings(w.bob.syncDir)).bindings]);
      expect(first[0]!.localFolder).not.toBe(second);
      expect(await w.handlers["sync.vault.openLocal"]!({ vaultId: w.vaultId })).toEqual({ opened: true });
      expect(w.app.open).toBe(second);
    });

    it("takes the empty folder left when the switch after accepting was cancelled", async () => {
      const w = await world();
      w.app.switchTo = false;
      expect(await w.accept()).toMatchObject({ opened: false });
      const folder = join(w.documents, "Gumply", NAME);
      w.app.switchTo = true;
      expect(await w.handlers["sync.vault.place"]!({ vaultId: w.vaultId })).toEqual({ folder });
      expect(await download(w)).toMatchObject({ opened: true });
      expect(w.app.open).toBe(folder);
      expect(await names(join(w.documents, "Gumply"))).toEqual([NAME]);
      expect(await userFiles(folder)).toEqual({ "Plan.md": "shared page\n" });
    });

    it("says whose vault it is, also when the members can't be listed", async () => {
      const w = await world();
      await w.accept();
      const real = w.bob.remote.listMembers!;
      w.bob.remote.listMembers = async (vaultId) => [...(await real(vaultId))].sort((a) => (a.role === "owner" ? 1 : -1));
      expect(await w.host.vaultOwner(w.vaultId)).toEqual({ vaultId: w.vaultId, ownerEmail: "ada@example.test", own: false });
      w.bob.remote.listMembers = async () => { throw new Error("fetch failed"); };
      expect(await w.host.vaultOwner(w.vaultId)).toEqual({ vaultId: w.vaultId, ownerEmail: null, own: false });
    });

    it("without access, or offline, no folder is made", async () => {
      const w = await world();
      await elsewhere(w);
      const places = await names(w.documents);
      const made = await names(join(w.documents, "Gumply"));
      w.app.online = false;
      await expect(download(w)).rejects.toThrow("fetch failed");
      w.app.online = true;
      await w.ada.remote.removeMember!(w.vaultId, BOB);
      await expect(download(w)).rejects.toMatchObject({ code: "vault_not_found" });
      expect(await names(w.documents)).toEqual(places);
      expect(await names(join(w.documents, "Gumply"))).toEqual(made);
      expect(w.app.open).toBe(w.openVault);
    });

    it("a cancelled switch leaves it ready: opening it later finishes the download", async () => {
      const w = await world();
      await elsewhere(w);
      w.app.switchTo = false;
      expect(await download(w)).toEqual({ vaultId: w.vaultId, opened: false });
      const folder = join(w.documents, "Gumply", NAME);
      expect(await w.shared.pendingFor(folder)).toBe(w.vaultId);
      w.app.open = folder;
      w.app.store = new VaultStore(folder);
      await w.app.store.init();
      expect(await w.shared.finish(folder)).toBe(true);
      expect(await userFiles(folder)).toEqual({ "Plan.md": "shared page\n" });
    });
  });

  describe("Upload as new after Turn off (#c9v8wfkg)", () => {
    type World = Awaited<ReturnType<typeof world>>;
    const off = (w: World) => w.handlers["sync.vault.turnOff"]!({});
    const uploadAsNew = async (w: World) => {
      const { binding } = (await w.handlers["sync.vault.turnOn"]!({ root: w.app.open })) as { binding: { vaultId: string } };
      return binding.vaultId;
    };
    const filesIn = async (w: World, vaultId: string) => {
      const vaultKey = (await w.bob.keys.vaultKeysFor(vaultId)).get(1)!;
      const { manifest } = await fetchRemoteManifest({ root: w.app.open, bindingDir: join(dir, "read"), vaultId, remote: w.bob.remote, store: w.app.store!, vaultKey, keysByEpoch: new Map([[1, vaultKey]]), epoch: 1, author: w.bob.author });
      return [...manifest.files.values()].map((file) => file.path).sort();
    };
    const removeBob = (w: World) => w.ada.remote.removeMember!(w.vaultId, BOB);
    const round = async (w: World) => w.host.run((await w.host.bindingFor(w.app.open))!);
    const ways: Array<[string, (w: World) => Promise<unknown>]> = [
      ["removed", async (w) => { await removeBob(w); await round(w); expect(w.host.state(w.vaultId)?.state).toBe("removed"); await off(w); }],
      ["left", async (w) => { await w.handlers["sync.members.leave"]!({ vaultId: w.vaultId }); expect(w.host.state(w.vaultId)?.state).toBe("left"); await off(w); }],
      ["turned off first, removed later", async (w) => { await off(w); await removeBob(w); }],
    ];
    for (const [name, lose] of ways) {
      it(`${name}: makes a new vault with the folder's files`, async () => {
        const w = await world();
        await w.accept();
        await writeFile(join(w.app.open, "Mine.md"), "mine\n");
        await round(w);
        await lose(w);
        const before = w.test.commits(w.vaultId);

        const created = await uploadAsNew(w);

        expect(created).not.toBe(w.vaultId);
        expect(w.test.vaultCount()).toBe(2);
        expect(await filesIn(w, created)).toEqual([".gumply/vault.json", "Mine.md", "Plan.md"]);
        expect(w.test.commits(w.vaultId)).toEqual(before);
        expect((await loadBindings(w.bob.syncDir)).bindings).toMatchObject([{ localFolder: w.app.open, vaultId: created }]);
        expect(await turnedOffVault(w.bob.syncDir, w.app.open)).toBeUndefined();
        // Only a vault that is still there is reconnected: now that is the new one.
        await off(w);
        await expect(uploadAsNew(w)).rejects.toMatchObject({ code: "needs_linking", vaultId: created });
      });
    }

    it("linking to another vault still works after that", async () => {
      const w = await world();
      await w.accept();
      await removeBob(w);
      await round(w);
      await off(w);
      const second = await w.shareSecond();
      const invite = ((await w.handlers["sync.invites.list"]!({})) as Array<{ id: string; vaultId: string; code: { qr: string } }>).find((item) => item.vaultId === second)!;
      await w.bob.share.accept(invite.id, { codeConfirmed: true, qr: invite.code.qr });
      const { previewId } = (await w.handlers["sync.vault.previewLink"]!({ root: w.app.open, vaultId: second })) as { previewId: string };
      await w.handlers["sync.vault.confirmLink"]!({ previewId });
      expect((await loadBindings(w.bob.syncDir)).bindings).toMatchObject([{ localFolder: w.app.open, vaultId: second }]);
      expect(await names(w.app.open)).toContain("Second.md");
    });

    it("with access still there, it goes back to the same vault", async () => {
      const w = await world();
      await w.accept();
      await off(w);
      await expect(uploadAsNew(w)).rejects.toMatchObject({ code: "needs_linking", vaultId: w.vaultId });
      const { previewId } = (await w.handlers["sync.vault.previewLink"]!({ root: w.app.open, vaultId: w.vaultId })) as { previewId: string };
      await w.handlers["sync.vault.confirmLink"]!({ previewId });
      expect((await loadBindings(w.bob.syncDir)).bindings).toMatchObject([{ localFolder: w.app.open, vaultId: w.vaultId }]);
      expect(w.test.vaultCount()).toBe(1);
    });

    it("offline, the vault isn't taken for lost", async () => {
      const w = await world();
      await w.accept();
      await off(w);
      w.app.online = false;
      await expect(uploadAsNew(w)).rejects.toThrow("fetch failed");
      w.app.online = true;
      await expect(uploadAsNew(w)).rejects.toMatchObject({ code: "needs_linking", vaultId: w.vaultId });
      expect(w.test.vaultCount()).toBe(1);
    });
  });

  describe("the place for the new vault (#fkzkfwyi)", () => {
    const NAME = "Shared by ada@example.test";
    const chosen = async () => {
      const w = await world();
      const place = join(dir, BOB, "Work");
      await mkdir(place);
      w.app.picked = place;
      const choose = () => w.handlers["sync.shared.choose"]!({ inviteId: w.inviteId });
      const shown = async () => ((await w.handlers["sync.shared.folder"]!({ inviteId: w.inviteId })) as { folder: string | null }).folder;
      /** The app started again: only what is on disk is left. */
      const restarted = () => new SharedVaults((w.shared as unknown as { deps: ConstructorParameters<typeof SharedVaults>[0] }).deps);
      return { w, place, choose, shown, restarted, invite: { id: w.inviteId, vaultId: w.vaultId, inviterEmail: "ada@example.test" } };
    };
    /** Nothing was accepted, made or opened. */
    const nothingHappened = async (w: Awaited<ReturnType<typeof world>>) => {
      expect(await w.bob.share.list()).toHaveLength(1);
      expect(w.app.open).toBe(w.openVault);
      expect(existsSync(join(w.documents, "Gumply"))).toBe(false);
    };

    it("is remembered: the next suggestion, also after a restart", async () => {
      const { w, place, choose, restarted } = await chosen();
      await choose();
      expect(await names(place)).toEqual([]);
      await w.accept();
      expect(w.app.open).toBe(join(place, NAME));
      const next = { id: "another", vaultId: "another-vault", inviterEmail: "eve@example.test" };
      expect(await w.shared.location(next)).toEqual({ folder: join(place, "Shared by eve@example.test") });
      expect(await restarted().location(next)).toEqual({ folder: join(place, "Shared by eve@example.test") });
    });

    it("cancelling keeps the suggested place, accepts nothing and remembers nothing", async () => {
      const { w, choose, shown, restarted, invite } = await chosen();
      w.app.picked = null;
      const suggested = join(w.documents, "Gumply", NAME);
      expect(await choose()).toEqual({ folder: suggested, picked: false });
      expect(await shown()).toBe(suggested);
      expect(await restarted().location(invite)).toEqual({ folder: suggested });
      await nothingHappened(w);
    });

    it("a refused folder changes neither the suggestion nor what is remembered", async () => {
      const { w, place, choose, shown, restarted, invite } = await chosen();
      await choose();
      w.app.picked = w.openVault;
      await expect(choose()).rejects.toMatchObject({ code: "folder_in_vault" });
      expect(await shown()).toBe(join(place, NAME));
      expect(await restarted().location(invite)).toEqual({ folder: join(place, NAME) });
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a folder without write permission is refused", async () => {
      const { w, place, choose, restarted, invite } = await chosen();
      await chmod(place, 0o500);
      try {
        await expect(choose()).rejects.toMatchObject({ code: "folder_not_writable" });
        await chmod(place, 0o700);
        await choose();
        await chmod(place, 0o500);
        // It lost the permission after it was shown.
        await expect(w.accept()).rejects.toMatchObject({ code: "folder_not_writable" });
        await nothingHappened(w);
        expect(await restarted().location(invite)).toEqual({ folder: join(w.documents, "Gumply", NAME) });
      } finally {
        await chmod(place, 0o700);
      }
    });

    it("a folder that is gone is refused, never made again, and then another is suggested", async () => {
      const { w, place, choose, shown } = await chosen();
      w.app.picked = join(place, "gone");
      await expect(choose()).rejects.toMatchObject({ code: "folder_gone" });
      w.app.picked = place;
      await choose();
      await rm(place, { recursive: true });
      await expect(w.accept()).rejects.toMatchObject({ code: "folder_gone" });
      expect(existsSync(place)).toBe(false);
      await nothingHappened(w);
      expect(await shown()).toBe(join(w.documents, "Gumply", NAME));
      await w.accept();
      expect(w.app.open).toBe(join(w.documents, "Gumply", NAME));
    });

    it("a remembered place that went away after it was shown is refused, not swapped for another", async () => {
      const { w, place, choose, restarted, invite } = await chosen();
      await choose();
      const again = restarted();
      expect(await again.location(invite)).toEqual({ folder: join(place, NAME) });
      await rm(place, { recursive: true });
      const { code } = (await w.bob.share.list())[0]!;
      await expect(again.accept(w.bob.share, invite, { codeConfirmed: true, qr: code.qr })).rejects.toMatchObject({ code: "folder_gone" });
      await nothingHappened(w);
    });

    it("a remembered place that can't be used now isn't suggested, and is again when it can", async () => {
      const { w, place, choose, restarted, invite } = await chosen();
      await choose();
      const suggested = { folder: join(w.documents, "Gumply", NAME) };
      const remembered = { folder: join(place, NAME) };
      await rename(place, `${place}.away`);
      expect(await restarted().location(invite)).toEqual(suggested);
      await rename(`${place}.away`, place);
      expect(await restarted().location(invite)).toEqual(remembered);
      for (const marker of [".gumply", ".stfolder"]) {
        await mkdir(join(place, marker));
        expect(await restarted().location(invite)).toEqual(suggested);
        await rm(join(place, marker), { recursive: true });
      }
      expect(await restarted().location(invite)).toEqual(remembered);
      await writeFile(join(w.bob.syncDir, "shared-place.json"), "not json");
      expect(await restarted().location(invite)).toEqual(suggested);
    });
  });

  it("a default place synced by another app stops before anything is accepted", async () => {
    const w = await world();
    await mkdir(join(w.documents, ".stfolder"));
    await expect(w.accept()).rejects.toMatchObject({ code: "folder_synced" });
    expect(await w.bob.share.list()).toHaveLength(1);
    expect(existsSync(join(w.documents, "Gumply"))).toBe(false);
  });

  it("a refused accept leaves no folder and no record", async () => {
    const w = await world();
    await expect(w.accept("gumply-member:v1:wrong")).rejects.toMatchObject({ code: "member_key_mismatch" });
    expect(await names(join(w.documents, "Gumply"))).toEqual([]);
    expect(w.app.open).toBe(w.openVault);
    expect(await readFile(join(w.bob.syncDir, "shared-vaults.json"), "utf8")).toBe("[]");
  });

  it("wrapping_incomplete is an accepted invitation: the new vault still opens", async () => {
    const w = await world();
    const put = w.bob.remote.putWrapping!;
    w.bob.remote.putWrapping = async () => { throw new Error("boom"); };
    expect(await w.accept()).toEqual({ vaultId: w.vaultId, opened: true });
    w.bob.remote.putWrapping = put;
    expect(await names(w.app.open)).toContain("Plan.md");
  });

  it("offline after accepting: it says so, gets no demo pages, and links the next time", async () => {
    const w = await world();
    w.app.online = false;
    await w.accept();
    const folder = w.app.open;
    expect(w.events.map((event) => event.state)).toEqual(["pending", "error"]);
    expect(await w.shared.mayHaveDemo(folder)).toBe(false);
    expect(await w.handlers["sync.state"]!({})).toMatchObject({ vaultId: w.vaultId, openingShared: true });
    w.app.online = true;
    expect(await w.shared.finish(folder)).toBe(true);
    expect(await names(folder)).toContain("Plan.md");
    // Bound now: demo pages would be uploaded to Ada.
    expect(await w.shared.mayHaveDemo(folder)).toBe(false);
    expect(await w.shared.mayHaveDemo(w.openVault)).toBe(true);
  });

  it("a cancelled switch keeps the open vault unlinked and the new one ready for later", async () => {
    const w = await world();
    const before = await snapshot(w.openVault);
    w.app.switchTo = false;
    expect(await w.accept()).toEqual({ vaultId: w.vaultId, opened: false });
    expect(await w.shared.finish(w.openVault)).toBe(true);
    expect((await loadBindings(w.bob.syncDir)).bindings).toEqual([]);
    expect(await snapshot(w.openVault)).toEqual(before);
    expect(await w.shared.pendingFor(join(w.documents, "Gumply", "Shared by ada@example.test"))).toBe(w.vaultId);
  });

  /** Bob's link step can't reach the server, though accepting could. */
  const acceptUnlinked = async (w: Awaited<ReturnType<typeof world>>) => {
    w.app.online = false;
    await w.accept();
    w.app.online = true;
    return w.app.open;
  };

  it("a record left by a deleted folder doesn't link the next vault at that path to the old one", async () => {
    const w = await world();
    const folder = await acceptUnlinked(w);
    await rm(folder, { recursive: true });
    const second = await w.shareSecond();
    const [invite] = (await w.handlers["sync.invites.list"]!({})) as Array<{ id: string; vaultId: string; code: { qr: string } }>;
    expect(invite!.vaultId).toBe(second);
    await w.accept(invite!.code.qr, invite!.id);
    expect(w.app.open).toBe(folder);
    expect(await w.host.bindingFor(folder)).toMatchObject({ vaultId: second });
    expect(await names(folder)).toContain("Second.md");
    expect(await names(folder)).not.toContain("Plan.md");
  });

  describe("linking never finished, and the folder was replaced by a private vault at the same path", () => {
    /** Delete the new folder, copy the private vault there, and open it as the app does. */
    const replaceAndOpen = async (w: Awaited<ReturnType<typeof world>>, folder: string) => {
      await rm(folder, { recursive: true });
      // The new folder may get the same inode; its creation time must tick over, as it does for people.
      await new Promise((done) => setTimeout(done, 50));
      await cp(w.openVault, folder, { recursive: true });
      const before = await snapshot(folder);
      const commits = w.test.commits(w.vaultId);
      const blobs = w.test.blobRows(w.vaultId);
      expect(await w.shared.pendingFor(folder)).toBeUndefined();
      w.app.store = new VaultStore(folder);
      await w.app.store.init();
      expect(await w.shared.finish(folder)).toBe(true);
      // The ordinary round that follows on every open.
      const binding = await w.host.bindingFor(folder);
      if (binding) await w.host.run(binding);
      expect(w.test.commits(w.vaultId)).toEqual(commits);
      expect(w.test.blobRows(w.vaultId)).toEqual(blobs);
      expect(await snapshot(folder)).toEqual(before);
      expect(binding).toBeUndefined();
      // The person is told, also after a restart, until the folder is linked to something by hand.
      expect(w.events.at(-1)).toMatchObject({ state: "error", error: "shared_not_connected" });
      const said = async () => ((await w.handlers["sync.state"]!({})) as { sharedNotConnected?: boolean }).sharedNotConnected;
      expect(await said()).toBe(true);
      expect(await w.shared.finish(folder)).toBe(true);
      expect(await said()).toBe(true);
      const own = { localFolder: folder, vaultId: w.vaultId, accountId: BOB, bindingId: "by-hand", pending: false };
      await addBinding(w.bob.syncDir, own);
      expect(await said()).toBeUndefined();
      expect(await w.shared.finish(folder)).toBe(true);
      expect(await w.host.bindingFor(folder)).toEqual(own);
      expect(await readFile(join(w.bob.syncDir, "shared-vaults.json"), "utf8")).toBe("[]");
    };

    it("is not linked when only the inode is the same", async () => {
      const w = await world();
      const folder = await acceptUnlinked(w);
      await writeFile(join(folder, "My diary.md"), "private\n");
      // What a new folder looks like when it gets the deleted one's inode.
      const file = join(w.bob.syncDir, "shared-vaults.json");
      const rows = JSON.parse(await readFile(file, "utf8")) as Array<{ folderId: string }>;
      const { ino, birthtimeNs } = await stat(folder, { bigint: true });
      expect(rows[0]!.folderId).toBe(`${ino}:${birthtimeNs}`);
      rows[0]!.folderId = `${ino}:${birthtimeNs - 1_000_000_000n}`;
      await writeFile(file, JSON.stringify(rows));
      expect(await w.shared.pendingFor(folder)).toBeUndefined();
      expect(await w.shared.finish(folder)).toBe(true);
      expect(await w.host.bindingFor(folder)).toBeUndefined();
      expect(await names(folder)).toEqual(["My diary.md"]);
      expect(await w.remoteFiles()).toEqual(["Plan.md"]);
    });

    it("is not linked and sends nothing", async () => {
      const w = await world();
      await replaceAndOpen(w, await acceptUnlinked(w));
    });

    it("nor when the link had stopped halfway", async () => {
      const w = await world();
      const getBlob = w.bob.remote.getBlob!;
      w.bob.remote.getBlob = async () => { throw new Error("fetch failed"); };
      await w.accept();
      w.bob.remote.getBlob = getBlob;
      const folder = w.app.open;
      expect(await w.host.bindingFor(folder)).toMatchObject({ vaultId: w.vaultId, pending: true });
      await replaceAndOpen(w, folder);
    });
  });

  it("a link that stopped halfway finishes in the same folder", async () => {
    const w = await world();
    const getBlob = w.bob.remote.getBlob!;
    w.bob.remote.getBlob = async () => { throw new Error("fetch failed"); };
    await w.accept();
    w.bob.remote.getBlob = getBlob;
    expect(await w.shared.finish(w.app.open)).toBe(true);
    expect(await names(w.app.open)).toContain("Plan.md");
    expect((await loadBindings(w.bob.syncDir)).bindings).toHaveLength(1);
  });

  it("notes written offline in the new shared vault still sync", async () => {
    const w = await world();
    const folder = await acceptUnlinked(w);
    await writeFile(join(folder, "For Ada.md"), "written offline\n");
    expect(await w.shared.finish(folder)).toBe(true);
    expect(await w.remoteFiles()).toEqual(["For Ada.md", "Plan.md"]);
  });

  it("a folder that is away for a while (an unplugged drive) keeps its record", async () => {
    const w = await world();
    const folder = await acceptUnlinked(w);
    await rename(folder, `${folder}.away`);
    expect(await w.shared.finish(folder)).toBe(true);
    await rename(`${folder}.away`, folder);
    expect(await w.shared.pendingFor(folder)).toBe(w.vaultId);
  });

  it("a folder linked to something else meanwhile keeps that link only", async () => {
    const w = await world();
    const folder = await acceptUnlinked(w);
    const other = { localFolder: folder, vaultId: "other-vault", accountId: BOB, bindingId: "other", pending: false };
    await addBinding(w.bob.syncDir, other);
    expect(await w.shared.finish(folder)).toBe(true);
    expect((await loadBindings(w.bob.syncDir)).bindings).toEqual([other]);
    expect(await names(folder)).toEqual([]);
    expect(await w.shared.pendingFor(folder)).toBeUndefined();
  });

  it("the answer to accepting got lost: the folder stays and links, and the owner's key is trusted", async () => {
    const w = await world();
    const send = w.bob.remote.acceptInvite!.bind(w.bob.remote);
    w.bob.remote.acceptInvite = async (id) => { await send(id); throw new Error("fetch failed"); };
    expect(await w.accept()).toEqual({ vaultId: w.vaultId, opened: true });
    expect(await w.bob.share.list()).toEqual([]);
    expect(await names(w.app.open)).toContain("Plan.md");
    expect((await w.bob.share.verified()).map((member) => member.accountId)).toEqual([ADA]);
  });

  describe("the request never arrived", () => {
    /** The server never heard the accept, so the invitation is still there. */
    const lost = async (status?: number) => {
      const w = await world();
      const send = w.bob.remote.acceptInvite!.bind(w.bob.remote);
      w.bob.remote.acceptInvite = async () => { throw Object.assign(new Error("no answer"), status ? { status } : {}); };
      const first = await w.accept().then(() => w.app.open, () => null);
      w.bob.remote.acceptInvite = send;
      return { w, first };
    };

    it("accepting again uses the same, still empty folder", async () => {
      const { w, first } = await lost();
      // What the app writes when it opens a vault doesn't count as the user's.
      await mkdir(join(first!, ".gumply"));
      expect(first).toBe(join(w.documents, "Gumply", "Shared by ada@example.test"));
      expect(await w.shared.pendingFor(first)).toBe(w.vaultId);
      expect(await w.handlers["sync.shared.folder"]!({ inviteId: w.inviteId })).toEqual({ folder: first });
      await w.accept();
      expect(w.app.open).toBe(first);
      expect(await names(first!)).toContain("Plan.md");
      expect(await names(join(w.documents, "Gumply"))).toEqual(["Shared by ada@example.test"]);
    });

    it("but never a folder that has files by now: they stay private", async () => {
      const { w, first } = await lost(502);
      await writeFile(join(first!, "My diary.md"), "private\n");
      const before = await snapshot(first!);
      await w.accept();
      expect(w.app.open).toBe(`${first} (2)`);
      expect(await snapshot(first!)).toEqual(before);
      expect(await w.remoteFiles()).toEqual(["Plan.md"]);
      // Nor when that folder is opened later: it is an ordinary vault now.
      expect(await w.shared.pendingFor(first)).toBeUndefined();
    });

    it("nor a folder linked to something by now: its link stays", async () => {
      const { w, first } = await lost();
      const other = { localFolder: first!, vaultId: "other-vault", accountId: BOB, bindingId: "other", pending: false };
      await addBinding(w.bob.syncDir, other);
      await w.accept();
      expect(w.app.open).toBe(`${first} (2)`);
      expect(await w.host.bindingFor(first!)).toEqual(other);
    });

    it("nor another folder put at that path, even an empty one", async () => {
      const { w, first } = await lost();
      await rename(first!, `${first}.gone`);
      await mkdir(first!);
      await w.accept();
      expect(w.app.open).toBe(`${first} (2)`);
      expect(await names(first!)).toEqual([]);
    });

    it("nor the folder of an earlier invitation to the same vault", async () => {
      const { w, first } = await lost();
      await w.ada.share.revoke(w.vaultId, w.inviteId);
      const code = (await w.ada.share.lookup("bob@example.test")).code;
      const { inviteId } = await w.ada.share.invite({ vaultId: w.vaultId, accountId: BOB, role: "edit", codeConfirmed: true, qr: code.qr });
      await w.handlers["sync.invites.list"]!({});
      await w.accept(undefined, inviteId);
      expect(w.app.open).toBe(`${first} (2)`);
      expect(await w.shared.pendingFor(first)).toBeUndefined();
    });

    it("a refusal from the server still leaves nothing", async () => {
      const { w, first } = await lost(404);
      expect(first).toBeNull();
      expect(await names(join(w.documents, "Gumply"))).toEqual([]);
      expect(w.app.open).toBe(w.openVault);
    });
  });

  it("an unreadable record doesn't stop an ordinary vault, and still means no demo pages", async () => {
    const w = await world();
    // A folder in its place can't be read by anyone, root included.
    await mkdir(join(w.bob.syncDir, "shared-vaults.json"), { recursive: true });
    expect(await w.shared.finish(w.openVault)).toBe(true);
    expect(await w.shared.mayHaveDemo(w.openVault)).toBe(false);
  });

  it("a binding left by a deleted vault at the same path is dropped, not resumed", async () => {
    const w = await world();
    const folder = join(w.documents, "Gumply", "Shared by ada@example.test");
    await addBinding(w.bob.syncDir, { localFolder: folder, vaultId: w.vaultId, accountId: BOB, bindingId: "old", pending: false });
    await mkdir(join(w.bob.syncDir, "old"), { recursive: true });
    await writeFile(join(w.bob.syncDir, "old", "index.json"), "{}");
    await w.accept();
    expect(await names(folder)).toContain("Plan.md");
    expect(await w.remoteFiles()).toEqual(["Plan.md"]);
    expect((await w.host.bindingFor(folder))?.bindingId).not.toBe("old");
  });
});

describe("shared vault folders", () => {
  it("makes names every file system takes", () => {
    expect(safeFolderName('Shared by a/b\\c:d*e?"<f>|g@example.test. ')).toBe("Shared by a-b-c-d-e---f--g@example.test");
    expect(safeFolderName("..")).toBe("Gumply");
    expect(safeFolderName("???")).toBe("---");
    expect(safeFolderName("x".repeat(400))).toHaveLength(100);
    expect(Buffer.byteLength(safeFolderName("漢".repeat(100)))).toBeLessThanOrEqual(200);
    expect(safeFolderName("CON")).toBe("CON-");
    expect(safeFolderName("nul.notes")).toBe("nul-.notes");
    expect(safeFolderName("Console")).toBe("Console");
  });

  it("knows a folder in a vault, not the vault's neighbours", async () => {
    dir = await mkdtemp(join(tmpdir(), "gumply-inside-"));
    await mkdir(join(dir, "Notes", ".obsidian"), { recursive: true });
    expect(insideVault(join(dir, "Notes", "new", "deep"), [])).toBe(true);
    expect(insideVault(join(dir, "Notes 2"), [join(dir, "Notes")])).toBe(false);
    expect(insideVault(join(dir, "Known", "x"), [join(dir, "Known")])).toBe(true);
    expect(insideVault(dir, [join(dir, "Notes")])).toBe(false);
  });
});

describe("a shared vault Windows doesn't let Gumply write to (#4agaezh5)", { timeout: 60_000 }, () => {
  /** Accepted, but the switch was cancelled: the folder is made and waits to be linked. */
  const acceptedFolder = async (w: Awaited<ReturnType<typeof world>>) => {
    w.app.switchTo = false;
    await w.accept();
    const folder = join(w.documents, "Gumply", "Shared by ada@example.test");
    w.app.open = folder;
    w.app.store = new VaultStore(folder);
    await w.app.store.init();
    w.events.length = 0;
    return folder;
  };

  it("logs the step, the call and the path inside the vault or the sync folder, never an absolute one", () => {
    const roots = { vault: "/home/someone/Documents/Shared", syncDir: "/home/someone/.config/Gumply/sync", logKey: new Uint8Array(32) };
    const held = (path?: string) => Object.assign(new Error("EPERM"), { code: "EPERM", syscall: "rename", ...(path ? { path } : {}) });
    expect(stepLine("execute", held("/home/someone/Documents/Shared/.gumply/x.tmp"), roots)).toBe("shared-vault: EPERM execute:rename vault:.gumply/x.tmp");
    expect(stepLine("execute", held("/home/someone/.config/Gumply/sync/b1/index.json"), roots)).toBe("shared-vault: EPERM execute:rename sync:b1/index.json");
    expect(stepLine("preview", held("/elsewhere/file"), roots)).toBe("shared-vault: EPERM preview:rename -");
    expect(stepLine("pending", Object.assign(new Error("x"), { code: "EACCES" }), roots)).toBe("shared-vault: EACCES pending -");
    expect(stepLine("discard", new Error("plain"), roots)).toBe("shared-vault: failed discard -");
  });

  it("names Gumply's own files in the vault, never the person's: a note, a folder or a page's ink is its kind and a short hash (#tyvz9xxz)", () => {
    const logKey = new Uint8Array(32).fill(7);
    const roots = { vault: "/home/someone/Documents/Shared", syncDir: "/home/someone/.config/Gumply/sync", logKey };
    const held = (path: string) => Object.assign(new Error("EPERM"), { code: "EPERM", syscall: "rename", path: `${roots.vault}/${path}` });
    const hash = (path: string) => createHmac("sha256", logKey).update(path).digest("hex").slice(0, 8);
    expect(stepLine("execute", held("Projects/Secret Plan.md"), roots)).toBe(`shared-vault: EPERM execute:rename vault:page#${hash("Projects/Secret Plan.md")}`);
    expect(stepLine("execute", held("Projects"), roots)).toBe(`shared-vault: EPERM execute:rename vault:file#${hash("Projects")}`);
    expect(stepLine("execute", held("Board.canvas"), roots)).toBe(`shared-vault: EPERM execute:rename vault:board#${hash("Board.canvas")}`);
    // A page's ink is named after the page.
    expect(stepLine("execute", held(".gumply/ink/Secret Plan.json"), roots)).toBe(`shared-vault: EPERM execute:rename vault:ink#${hash(".gumply/ink/Secret Plan.json")}`);
    expect(stepLine("execute", held(".gumply/graph.json"), roots)).toBe("shared-vault: EPERM execute:rename vault:.gumply/graph.json");
    expect(stepLine("execute", held(".gumply"), roots)).toBe("shared-vault: EPERM execute:rename vault:.gumply");
    expect(stepLine("execute", Object.assign(held(""), { path: roots.vault }), roots)).toBe("shared-vault: EPERM execute:rename vault:.");
    for (const path of ["Projects/Secret Plan.md", ".gumply/ink/Secret Plan.json"]) {
      expect(stepLine("execute", held(path), roots)).not.toMatch(/Secret|Plan|Projects/);
    }
    // Keyed: a bare hash of a guessed name doesn't match, and another run's key gives another hash.
    expect(stepLine("execute", held("Projects/Secret Plan.md"), roots)).not.toContain(createHash("sha256").update("Projects/Secret Plan.md").digest("hex").slice(0, 8));
    expect(stepLine("execute", held("Projects/Secret Plan.md"), { ...roots, logKey: new Uint8Array(32).fill(8) })).not.toBe(stepLine("execute", held("Projects/Secret Plan.md"), roots));
  });

  it("the list of shared vaults is saved though Windows held it for a moment (#giyx72gk)", async () => {
    setFsRetryWait(async () => undefined);
    const real = platform().fs.rename;
    const held: string[] = [];
    const spy = vi.spyOn(platform().fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith("shared-vaults.json") && held.length === 0) {
        held.push(String(to));
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY", syscall: "rename" });
      }
      return real(from, to);
    });
    try {
      const w = await world();
      const folder = await acceptedFolder(w);
      const file = join(w.bob.syncDir, "shared-vaults.json");
      expect(held).toEqual([file]);
      expect(spy.mock.calls.filter(([, to]) => to === file).length).toBeGreaterThanOrEqual(2);
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject([{ folder, vaultId: w.vaultId }]);
      expect((await readdir(w.bob.syncDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      setFsRetryWait(null);
    }
  });

  it("a file held for a moment: the link is tried again and finishes", async () => {
    const w = await world();
    const folder = await acceptedFolder(w);
    const preview = w.host.previewLinkFolder.bind(w.host);
    let held = 1;
    w.host.previewLinkFolder = async (input) => {
      const result = await preview(input);
      return {
        ...result,
        execute: async () => {
          if (held-- > 0) throw Object.assign(new Error("EPERM"), { code: "EPERM", syscall: "rename", path: join(w.bob.syncDir, "b1", "index.json") });
          return result.execute();
        },
      };
    };
    expect(await w.shared.finish(folder)).toBe(true);
    expect(await names(folder)).toContain("Plan.md");
    expect(w.logs).toContain("shared-vault: EPERM execute:rename sync:b1/index.json");
    expect(w.waits).toEqual([LINK_RETRY_WAITS_MS[0]]);
    expect(w.events.map((event) => event.state)).not.toContain("error");
  });

  it("a note Windows held while linking: the log says a page and a hash, never the note's name (#tyvz9xxz)", async () => {
    const w = await world();
    const folder = await acceptedFolder(w);
    const preview = w.host.previewLinkFolder.bind(w.host);
    let held = 1;
    w.host.previewLinkFolder = async (input) => {
      const result = await preview(input);
      return {
        ...result,
        execute: async () => {
          if (held-- > 0) throw Object.assign(new Error("EPERM"), { code: "EPERM", syscall: "rename", path: join(folder, "Plan.md") });
          return result.execute();
        },
      };
    };
    expect(await w.shared.finish(folder)).toBe(true);
    expect(w.logs.some((line) => /^shared-vault: EPERM execute:rename vault:page#[0-9a-f]{8}$/.test(line))).toBe(true);
    expect(w.logs.join("\n")).not.toContain("Plan");
  });

  it.skipIf(process.getuid?.() === 0)("a folder that can't be written to: tried again, then the person is told which folder, and it links once it can", async () => {
    const w = await world();
    const folder = await acceptedFolder(w);
    await chmod(folder, 0o555);
    try {
      expect(await w.shared.finish(folder)).toBe(false);
      expect(w.waits).toEqual([...LINK_RETRY_WAITS_MS]);
      const lines = w.logs.filter((line) => line.startsWith("shared-vault: EACCES"));
      expect(lines).toHaveLength(LINK_RETRY_WAITS_MS.length + 1);
      // Which step, which call, and where in the vault; no absolute path.
      expect(lines[0]).toMatch(/^shared-vault: EACCES execute:(open|mkdir|rename|unlink) vault:\S+$/);
      expect(w.logs.join("\n")).not.toContain(dir);
      // #tyvz9xxz: nor the note's name.
      expect(w.logs.join("\n")).not.toContain("Plan");
      expect(w.events.at(-1)).toEqual({ kind: "vault", vaultId: w.vaultId, state: "error", error: "folder_not_writable", folder });
    } finally {
      await chmod(folder, 0o755);
    }
    expect(await w.shared.finish(folder)).toBe(true);
    expect(await names(folder)).toContain("Plan.md");
  });

  it.skipIf(process.getuid?.() === 0)("\"Choose another folder…\" makes a new folder in the place picked, and links it there", async () => {
    const w = await world();
    const folder = await acceptedFolder(w);
    await chmod(folder, 0o555);
    try {
      expect(await w.shared.finish(folder)).toBe(false);
    } finally {
      await chmod(folder, 0o755);
    }
    const other = join(dir, BOB, "Elsewhere");
    await mkdir(other, { recursive: true });
    w.app.switchTo = true;
    // Cancelled: nothing is picked, so the window downloads nothing.
    w.app.picked = null;
    expect(await w.handlers["sync.vault.choosePlace"]!({ vaultId: w.vaultId })).toMatchObject({ picked: false });
    w.app.picked = other;
    expect(await w.handlers["sync.vault.choosePlace"]!({ vaultId: w.vaultId })).toMatchObject({ picked: true });
    await w.handlers["sync.vault.download"]!({ vaultId: w.vaultId });
    expect(w.app.open.startsWith(other)).toBe(true);
    expect(await names(w.app.open)).toContain("Plan.md");
    // The folder that couldn't be written to is no longer waiting to be linked.
    expect(await w.shared.pendingFor(folder)).toBeUndefined();
  });
});
