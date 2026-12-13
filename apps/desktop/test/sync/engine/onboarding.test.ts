import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it as vitestIt } from "vitest";
import { decryptCommit, exportAccountPublicKey, generateAccountKeyPair, generateVaultKeyBytes, unwrapVaultKey, wrapVaultKey } from "@gumply/sync-crypto";
import { VaultStore } from "../../../../server/src/vault-store.js";
import { startTestSyncServer, type TestSyncServer } from "../../../../../packages/sync-test-server/src/index.js";
import { createHttpRemote, type Remote } from "../../../src/sync/engine/remote.js";
import { addBinding, previewLink, saveBindings, startFirstDevice } from "../../../src/sync/engine/onboarding.js";
import { VaultSync } from "../../../src/sync/engine/loop.js";

const accountId = "00000000-0000-4000-8000-000000000001";
const deviceId = "00000000-0000-4000-8000-000000000002";

/**
 * #v8vg5fbc: the vaults live on tmpfs where there is one. A link here makes about a hundred fsync'd
 * writes per test; on a disk shared with a parallel run's other files they queue on the file system's
 * journal (a fsync took 19 times as long next to 40 other writers), and these tests timed out. On
 * tmpfs every write still runs, fsync included, only without that queue.
 */
const scratch = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();

/**
 * #v8vg5fbc: each test's folder and server, read through the test's own async context. A test that
 * timed out goes on running; once its test has ended, `here()` throws for it, so it can never write
 * into the next test's folder or post to its server (a timeout once failed the next test this way).
 */
interface Place { dir: string; server: TestSyncServer; ended: boolean }
const places = new AsyncLocalStorage<Place>();
let current: Place | null = null;
function here(): Place {
  const place = places.getStore();
  if (!place) throw new Error("outside_a_test");
  if (place.ended) throw new Error("test_ended");
  return place;
}
const inPlace = (body: () => Promise<unknown>) => () => places.run(current!, body);
const it = Object.assign(
  (name: string, body: () => Promise<unknown>, timeout?: number) => vitestIt(name, inPlace(body), timeout),
  { fails: (name: string, body: () => Promise<unknown>, timeout?: number) => vitestIt.fails(name, inPlace(body), timeout) },
);

beforeEach(async () => {
  const dir = await mkdtemp(join(scratch, "gumply-onboarding-"));
  current = { dir, server: await startTestSyncServer({ accountId, deviceSession: () => deviceId }), ended: false };
});
afterEach(async () => {
  const place = current;
  current = null;
  if (!place) return;
  place.ended = true;
  await place.server.close();
  await rm(place.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const remote = () => {
  const base = createHttpRemote({ baseUrl: () => here().server.baseUrl, getAccessToken: async () => "token", getDeviceSession: async () => "session" });
  return { ...base, putWrapping: async () => undefined };
};

async function vault(name: string, files: Record<string, string>): Promise<{ root: string; store: VaultStore }> {
  const root = join(here().dir, name, "vault");
  await mkdir(root, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const store = new VaultStore(root);
  await store.init();
  return { root, store };
}

describe("E10b: first device and linking", () => {
  it("a 30-file vault uploads, and an empty second device links and downloads all 30", async () => {
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`p${index}.md`, `page ${index}\n`]));
    const a = await vault("A", files);
    await mkdir(join(a.root, "Empty"));
    const account = await generateAccountKeyPair();
    const first = await startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"),
      root: a.root,
      remote: remote(),
      store: a.store,
      accountId,
      account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    });

    const b = await vault("B", {});
    const binding = { localFolder: b.root, vaultId: first.binding.vaultId, accountId, bindingId: "b-binding" };
    await addBinding(join(here().dir, "B", "appdata"), binding);
    const params = { env: {},
      syncDir: join(here().dir, "B", "appdata"),
      root: b.root,
      bindingId: binding.bindingId,
      remote: remote(),
      store: b.store,
      vaultId: first.binding.vaultId,
      accountId,
      vaultKey: first.vaultKey,
      keysByEpoch: new Map([[first.epoch, first.vaultKey]]),
      epoch: first.epoch,
      author: { account: accountId, device: deviceId, deviceName: "B" },
    };
    const { preview, execute } = await previewLink(params);
    expect(preview.plan.summary.download).toBe(30);
    expect(preview.summary).toContain("30 will download");
    await execute();
    const downloaded = (await readdir(b.root)).filter((name) => name.endsWith(".md"));
    expect(downloaded).toHaveLength(30);
    expect(await readFile(join(b.root, "p0.md"), "utf8")).toBe("page 0\n");
    expect((await (await import("node:fs/promises")).stat(join(b.root, "Empty"))).isDirectory()).toBe(true);
    const bindings = JSON.parse(await readFile(join(here().dir, "B", "appdata", "vaults.json"), "utf8")) as { bindings: unknown[] };
    expect(bindings.bindings).toHaveLength(1);
  });

  it("refuses to link a folder that already has a binding, until it is turned off", async () => {
    const b = await vault("B", {});
    const binding = { localFolder: b.root, vaultId: "11111111-1111-4111-8111-111111111111", accountId, bindingId: "b-binding" };
    await addBinding(join(here().dir, "B", "appdata"), binding);
    const link = () => previewLink({
      env: {},
      syncDir: join(here().dir, "B", "appdata"),
      root: b.root,
      bindingId: binding.bindingId,
      remote: remote(),
      store: b.store,
      vaultId: "22222222-2222-4222-8222-222222222222",
      accountId,
      vaultKey: generateVaultKeyBytes(),
      keysByEpoch: new Map(),
      epoch: 1,
      author: { account: accountId, device: deviceId, deviceName: "B" },
    });
    await expect(link()).rejects.toThrow(/folder_already_linked/);
    await saveBindings(join(here().dir, "B", "appdata"), []);
    // Gets past the check; this vault just doesn't exist on the server.
    await expect(link()).rejects.not.toThrow(/folder_already_linked/);
  });

  it("resumes a crashed first upload without a second commit", async () => {
    const account = await generateAccountKeyPair();
    const a = await vault("A", { "p0.md": "zero\n", "p1.md": "one\n" });
    const base = remote();
    const vaultId = await base.createVault!();
    const vaultKey = generateVaultKeyBytes();
    let crashed = false;
    const crashing = {
      ...base,
      postCommit: async (...args: Parameters<NonNullable<typeof base.postCommit>>) => {
        const result = await base.postCommit(...args);
        if (!crashed) {
          crashed = true;
          throw new Error("lost ack");
        }
        return result;
      },
    };
    await expect(startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: crashing, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" }, vaultId, vaultKey,
    })).rejects.toThrow("lost ack");
    expect(here().server.commits(vaultId)).toHaveLength(1);
    const bindingFile = JSON.parse(await readFile(join(here().dir, "A", "appdata", "vaults.json"), "utf8")) as { bindings: Array<{ bindingId: string; pending?: boolean }> };
    const binding = bindingFile.bindings[0]!;
    expect(binding.pending).toBe(true);
    const resumes = new VaultSync({
      root: a.root,
      bindingDir: join(here().dir, "A", "appdata", binding.bindingId),
      syncDir: join(here().dir, "A", "appdata"),
      bindingId: binding.bindingId,
      vaultId,
      remote: remote(),
      store: a.store,
      vaultKey,
      keysByEpoch: new Map([[1, vaultKey]]),
      epoch: 1,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    });
    await resumes.run();
    expect(here().server.commits(vaultId)).toHaveLength(1);
    const cleared = JSON.parse(await readFile(join(here().dir, "A", "appdata", "vaults.json"), "utf8")) as { bindings: Array<{ pending?: boolean }> };
    expect(cleared.bindings[0]!.pending).toBe(false);
  });

  it("reuses the epoch-1 key and wrapping after a crashed first upload", async () => {
    const account = await generateAccountKeyPair();
    const a = await vault("A", { "p0.md": "zero\n" });
    const wrappings = new Map<string, Uint8Array>();
    const base = {
      ...remote(),
      putWrapping: async (vaultId: string, epoch: number, blob: Uint8Array) => {
        wrappings.set(`${vaultId}:${epoch}`, blob);
      },
      getWrapping: async (vaultId: string, epoch: number) => wrappings.get(`${vaultId}:${epoch}`) ?? null,
    };
    let vaultId = "";
    let crashed = false;
    const crashing = {
      ...base,
      createVault: async () => {
        vaultId = await base.createVault!();
        return vaultId;
      },
      postCommit: async (...args: Parameters<NonNullable<typeof base.postCommit>>) => {
        const result = await base.postCommit(...args);
        if (!crashed) {
          crashed = true;
          throw new Error("lost ack");
        }
        return result;
      },
    };
    await expect(startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: crashing, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    })).rejects.toThrow("lost ack");
    const retry = await startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: base, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    });
    const wrapping = await base.getWrapping!(vaultId, 1);
    const unwrapped = await unwrapVaultKey({
      wrapped: wrapping!,
      recipient: account,
      trustedSenderPublicKey: await exportAccountPublicKey(account),
      vaultId,
      epoch: 1,
    });
    expect(Array.from(retry.vaultKey)).toEqual(Array.from(unwrapped));
    expect(wrappings.size).toBe(1);
    const listed = await base.listCommits(vaultId, 0, 10);
    const frame = new Uint8Array(Buffer.from(listed.commits[0]!.frame, "base64"));
    const plain = await decryptCommit({ vaultKey: retry.vaultKey, vaultId, epoch: 1, seq: listed.commits[0]!.seq, frame, plaintext: new Uint8Array() });
    expect(JSON.parse(Buffer.from(plain).toString("utf8")).changes.length).toBeGreaterThan(0);
  });

  it("refuses to retry without getWrapping and leaves the wrapping unchanged", async () => {
    const account = await generateAccountKeyPair();
    const a = await vault("A", { "p0.md": "zero\n" });
    const wrappings = new Map<string, Uint8Array>();
    const base = {
      ...remote(),
      putWrapping: async (vaultId: string, epoch: number, blob: Uint8Array) => {
        wrappings.set(`${vaultId}:${epoch}`, blob);
      },
      getWrapping: async (vaultId: string, epoch: number) => wrappings.get(`${vaultId}:${epoch}`) ?? null,
    };
    let vaultId = "";
    let crashed = false;
    const crashing = {
      ...base,
      createVault: async () => {
        vaultId = await base.createVault!();
        return vaultId;
      },
      postCommit: async (...args: Parameters<NonNullable<typeof base.postCommit>>) => {
        const result = await base.postCommit(...args);
        if (!crashed) {
          crashed = true;
          throw new Error("lost ack");
        }
        return result;
      },
    };
    await expect(startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: crashing, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    })).rejects.toThrow("lost ack");
    const before = wrappings.get(`${vaultId}:1`)!;
    const { getWrapping: _drop, ...noRead } = base;
    void _drop;
    await expect(startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: noRead as typeof base, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    })).rejects.toThrow("no_wrapping_read");
    expect(Array.from(wrappings.get(`${vaultId}:1`)!)).toEqual(Array.from(before));
  });

  it("refuses a wrapping from another sender and stores nothing", async () => {
    const account = await generateAccountKeyPair();
    const other = await generateAccountKeyPair();
    const a = await vault("A", { "p0.md": "zero\n" });
    const wrappings = new Map<string, Uint8Array>();
    let vaultId = "";
    const base = {
      ...remote(),
      createVault: async () => {
        vaultId = await (remote().createVault!());
        return vaultId;
      },
      putWrapping: async (id: string, epoch: number, blob: Uint8Array) => { wrappings.set(`${id}:${epoch}`, blob); },
      getWrapping: async (id: string, epoch: number) => wrappings.get(`${id}:${epoch}`) ?? null,
    };
    await expect(startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: base, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" }, vaultId: undefined,
    })).resolves.toBeTruthy();
    const forged = await wrapVaultKey({
      vaultKey: generateVaultKeyBytes(),
      sender: other,
      recipientPublicKey: await exportAccountPublicKey(account),
      vaultId,
      epoch: 1,
    });
    wrappings.set(`${vaultId}:1`, forged);
    const bindings = JSON.parse(await readFile(join(here().dir, "A", "appdata", "vaults.json"), "utf8")) as { bindings: Array<Record<string, unknown>> };
    bindings.bindings[0]!.pending = true;
    await writeFile(join(here().dir, "A", "appdata", "vaults.json"), JSON.stringify(bindings));
    await expect(startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: base, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    })).rejects.toThrow();
    expect(Array.from(wrappings.get(`${vaultId}:1`)!)).toEqual(Array.from(forged));
  });

  it("refuses a BLOCK folder-sync marker", async () => {
    const a = await vault("A", { "Plan.md": "one\n" });
    await mkdir(join(a.root, ".stfolder"));
    await expect(startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"),
      root: a.root,
      remote: remote(),
      store: a.store,
      accountId,
      account: await generateAccountKeyPair(),
      author: { account: accountId, device: deviceId, deviceName: "A" },
    })).rejects.toThrow("folder_sync_syncthing");
  });

  it("refuses a folder that is already bound", async () => {
    const a = await vault("A", { "Plan.md": "one\n" });
    await addBinding(join(here().dir, "A", "appdata"), { localFolder: a.root, vaultId: "v", accountId, bindingId: "b", pending: false });
    await expect(startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: remote(), store: a.store, accountId,
      account: await generateAccountKeyPair(), author: { account: accountId, device: deviceId, deviceName: "A" },
    })).rejects.toThrow("folder_already_linked");
  });

  it("reuses the pending vault id after a failed wrapping", async () => {
    const a = await vault("A", { "Plan.md": "one\n" });
    const account = await generateAccountKeyPair();
    const base = remote();
    let creates = 0;
    let wraps = 0;
    const flaky = {
      ...base,
      createVault: async () => {
        creates += 1;
        return base.createVault!();
      },
      putWrapping: async (...args: Parameters<NonNullable<typeof base.putWrapping>>) => {
        wraps += 1;
        if (wraps === 1) throw new Error("wrap failed");
        return base.putWrapping!(...args);
      },
    };
    await expect(startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: flaky, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    })).rejects.toThrow("wrap failed");
    await startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: flaky, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    });
    expect(creates).toBe(1);
  });

  it("resumes a link whose upload failed after the local phase", async () => {
    const account = await generateAccountKeyPair();
    const a = await vault("A", { "p0.md": "same\n", "p1.md": "remote\n" });
    const first = await startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: remote(), store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    });
    const b = await vault("B", { "p0.md": "same\n", "p1.md": "local\n" });
    const binding = { localFolder: b.root, vaultId: first.binding.vaultId, accountId, bindingId: "b-binding" };
    await addBinding(join(here().dir, "B", "appdata"), binding);
    const base = remote();
    let fail = true;
    const flaky = {
      ...base,
      postCommit: async (...args: Parameters<NonNullable<typeof base.postCommit>>) => {
        if (fail) {
          fail = false;
          throw new Error("upload failed");
        }
        return base.postCommit(...args);
      },
    };
    const params = { env: {},
      syncDir: join(here().dir, "B", "appdata"), root: b.root, bindingId: binding.bindingId, remote: flaky, store: b.store,
      vaultId: first.binding.vaultId, accountId, vaultKey: first.vaultKey,
      keysByEpoch: new Map([[first.epoch, first.vaultKey]]), epoch: first.epoch,
      author: { account: accountId, device: deviceId, deviceName: "B" },
    };
    const { execute } = await previewLink(params);
    await expect(execute()).rejects.toThrow("upload failed");
    const resumes = new VaultSync({
      root: b.root,
      bindingDir: join(here().dir, "B", "appdata", binding.bindingId),
      syncDir: join(here().dir, "B", "appdata"),
      bindingId: binding.bindingId,
      vaultId: first.binding.vaultId,
      remote: remote(),
      store: b.store,
      vaultKey: first.vaultKey,
      keysByEpoch: new Map([[first.epoch, first.vaultKey]]),
      epoch: first.epoch,
      author: { account: accountId, device: deviceId, deviceName: "B" },
    });
    await resumes.run();
    const names = await readdir(b.root);
    expect(names.filter((name) => name.includes("Gumply sync conflict"))).toHaveLength(1);
    expect(names).toContain("p1.md");
    const cleared = JSON.parse(await readFile(join(here().dir, "B", "appdata", "vaults.json"), "utf8")) as { bindings: Array<{ pending?: boolean }> };
    expect(cleared.bindings.find((item) => item.pending === true)).toBeUndefined();
  });

  describe("the server vault changes between the preview and Continue (#xc7as36c)", () => {
    const author = (deviceName: "A" | "B") => ({ account: accountId, device: deviceName === "A" ? deviceId : "00000000-0000-4000-8000-000000000003", deviceName });

    /** A's vault is on the server; B has previewed linking its own folder to it. */
    async function previewed(remoteFiles: Record<string, string>, localFiles: Record<string, string>, localFolder?: string, linkRemote = remote(), maxCommitBytes?: number) {
      const a = await vault("A", remoteFiles);
      const first = await startFirstDevice({ env: {},
        syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: remote(), store: a.store, accountId,
        account: await generateAccountKeyPair(), author: author("A"),
      });
      const b = await vault("B", localFiles);
      if (localFolder) await mkdir(join(b.root, localFolder));
      const shared = { vaultId: first.binding.vaultId, vaultKey: first.vaultKey, keysByEpoch: new Map([[first.epoch, first.vaultKey]]), epoch: first.epoch };
      const sync = (who: "A" | "B", keys: Partial<typeof shared> = {}) => new VaultSync({
        ...shared,
        ...keys,
        root: who === "A" ? a.root : b.root,
        store: who === "A" ? a.store : b.store,
        syncDir: join(here().dir, who, "appdata"),
        bindingId: who === "A" ? first.binding.bindingId : "b-binding",
        bindingDir: join(here().dir, who, "appdata", who === "A" ? first.binding.bindingId : "b-binding"),
        remote: remote(),
        author: author(who),
      });
      const { execute } = await previewLink({ ...shared, env: {},
        syncDir: join(here().dir, "B", "appdata"), root: b.root, bindingId: "b-binding", remote: linkRemote, store: b.store, accountId, author: author("B"),
        ...(maxCommitBytes ? { maxCommitBytes } : {}),
      });
      return { a, b, shared, sync, execute };
    }

    /** Every file and folder under the vault, except the app's own `.gumply` data. */
    async function tree(root: string): Promise<Record<string, string>> {
      const out: Record<string, string> = {};
      for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
        const path = join(entry.parentPath, entry.name);
        const name = path.slice(root.length + 1);
        if (name.startsWith(".gumply")) continue;
        out[name] = entry.isDirectory() ? "<folder>" : await readFile(path, "utf8");
      }
      return out;
    }

    const pending = async () =>
      (JSON.parse(await readFile(join(here().dir, "B", "appdata", "vaults.json"), "utf8")) as { bindings: Array<{ pending?: boolean }> }).bindings.map((item) => item.pending);

    it("finishes the link with both sides' files and no strays", async () => {
      const w = await previewed(
        { "same.md": "same\n", "differs.md": "remote\n", "edited.md": "v1\n" },
        { "same.md": "same\n", "differs.md": "local\n", "mine.md": "mine\n" },
        "Empty",
      );
      await writeFile(join(w.a.root, "edited.md"), "v2\n");
      await writeFile(join(w.a.root, "added.md"), "added\n");
      await w.sync("A").run();

      await w.execute();

      const b = await tree(w.b.root);
      const copies = Object.keys(b).filter((name) => name.includes("Gumply sync conflict"));
      expect(copies).toHaveLength(1);
      expect(b).toEqual({
        "same.md": "same\n", "differs.md": "local\n", "edited.md": "v2\n", "added.md": "added\n", "mine.md": "mine\n", "Empty": "<folder>",
        [copies[0]!]: "remote\n",
      });
      expect(await pending()).toEqual([false]);

      await w.sync("A").run();
      expect(await tree(w.a.root)).toEqual(b);
    });

    it("a plain link of a large folder asks nobody, also where the files differ (#x2vtjxhc)", async () => {
      const files = (text: string, count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}.md`, `${text} ${index}\n`]));
      const w = await previewed(files("theirs", 30), files("mine", 80));
      await w.execute();
      expect(await pending()).toEqual([false]);
      for (const who of ["A", "B", "A"] as const) expect((await w.sync(who).run()).pending).toBeUndefined();
      expect(await tree(w.a.root)).toEqual(await tree(w.b.root));
      expect(await readFile(join(w.a.root, "p0.md"), "utf8")).toBe("mine 0\n");
    }, 30_000);

    describe("Continue after a cut-off link covers the rest of what was reviewed (#xxvjiekp)", () => {
      const files = (text: string, count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}.md`, `${text} ${index}\n`]));
      const items = (outcome: { pending?: unknown }) => (outcome.pending as { items: Array<{ path: string; action: string }> } | undefined)?.items.map((item) => `${item.action} ${item.path}`).sort();
      /** Lets `count` commits through, then the connection is gone. */
      const dropsAfter = (count: number) => (base: Remote): Remote => ({
        ...base,
        postCommit: async (...args: Parameters<Remote["postCommit"]>) => {
          if (count-- <= 0) throw new Error("offline");
          return base.postCommit(...args);
        },
      });

      /** B links 30 pages that differ from A's; the connection goes after the first of several commits. */
      async function cutOff() {
        const w = await previewed(files("theirs", 30), files("mine", 30), undefined, dropsAfter(1)(remote()) as ReturnType<typeof remote>, 3000);
        await expect(w.execute()).rejects.toThrow("offline");
        expect(await pending()).toEqual([true]);
        return w;
      }

      it("B is asked once: Continue also covers what is left after the saved part", async () => {
        const w = await cutOff();
        expect(items(await w.sync("B").run())?.length).toBeGreaterThan(0);
        expect(items(await w.sync("B").continuePending())).toBeUndefined();
        expect(await pending()).toEqual([false]);
        // A is still asked about B's replaced pages, as §8 says, and then has B's text.
        expect(items(await w.sync("A").run())?.length).toBeGreaterThan(0);
        expect(items(await w.sync("A").continuePending())).toBeUndefined();
        expect(await tree(w.a.root)).toEqual(await tree(w.b.root));
        expect(await readFile(join(w.a.root, "p29.md"), "utf8")).toBe("mine 29\n");
      }, 30_000);

      it("a change made after the question still asks", async () => {
        const extra = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`x${index}.md`, `extra ${index}\n`]));
        const w = await previewed({ ...files("theirs", 30), ...extra }, files("mine", 30), undefined, dropsAfter(1)(remote()) as ReturnType<typeof remote>, 3000);
        await expect(w.execute()).rejects.toThrow("offline");
        const asked = items(await w.sync("B").run())!;
        expect(asked.some((item) => item.startsWith("delete "))).toBe(false);
        // A deletes pages B hasn't been asked about.
        for (const name of Object.keys(extra)) await rm(join(w.a.root, name));
        await w.sync("A").run();
        await w.sync("A").continuePending();
        const again = items(await w.sync("B").continuePending());
        expect(Object.keys(extra).every((name) => again?.some((item) => item.startsWith("delete .trash/") && item.endsWith(`/${name}`)))).toBe(true);
        expect(await readdir(w.b.root)).toContain("x0.md");
      }, 30_000);
    });

    it("doesn't ask either side to review the files the person just chose to upload", async () => {
      const files = (text: string) => Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`p${index}.md`, `${text} ${index}\n`]));
      const w = await previewed({ ...files("theirs"), "edited.md": "v1\n" }, files("mine"));
      await writeFile(join(w.a.root, "edited.md"), "v2\n");
      await w.sync("A").run();

      await w.execute();

      expect(await pending()).toEqual([false]);
      expect((await w.sync("B").run()).pending).toBeUndefined();
      expect((await w.sync("A").run()).pending).toBeUndefined();
      const a = await tree(w.a.root);
      expect(a).toMatchObject({ ...files("mine"), "edited.md": "v2\n" });
      expect(Object.keys(a).filter((name) => name.includes("Gumply sync conflict"))).toHaveLength(12);
      expect(await tree(w.b.root)).toEqual(a);
    }, 30_000); // a link, a race and four rounds of fsync'd writes outgrow the default 5 s in a busy run, like its neighbours (#cmeg2q6x)

    it("still asks before applying a mass change from the other device", async () => {
      const files = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`p${index}.md`, `v1 ${index}\n`]));
      const w = await previewed(files, { "mine.md": "mine\n" });
      for (const name of Object.keys(files)) await writeFile(join(w.a.root, name), `replaced ${name}\n`);
      expect((await w.sync("A").run()).pending).toBeTruthy();
      await w.sync("A").continuePending();

      await w.execute();

      expect(await pending()).toEqual([true]);
      expect((await w.sync("B").run()).pending).toBeTruthy();
      expect(await tree(w.b.root)).toEqual({ ...files, "mine.md": "mine\n" });
    }, 30_000);

    it("survives another commit landing during the retry", async () => {
      let races = 2;
      const base = remote();
      let edit: () => Promise<unknown> = async () => undefined;
      const w = await previewed({ "p.md": "v0\n" }, { "mine.md": "mine\n" }, undefined, {
        ...base,
        postCommit: async (...args: Parameters<NonNullable<typeof base.postCommit>>) => {
          if (races > 0) {
            races -= 1;
            await edit();
          }
          return base.postCommit(...args);
        },
      });
      edit = async () => {
        await writeFile(join(w.a.root, "p.md"), `race ${races}\n`);
        await w.sync("A").run();
      };

      await w.execute();

      expect(races).toBe(0);
      expect(await pending()).toEqual([false]);
      expect(await tree(w.b.root)).toEqual({ "p.md": "race 0\n", "mine.md": "mine\n" });
    });

    /** Small files go up first and files over 8 MB in a second commit: run `between` just before that one. */
    const racingMidUpload = () => {
      const base = remote();
      const race = { between: async (): Promise<unknown> => undefined, posts: 0 };
      return { race, remote: {
        ...base,
        postCommit: async (...args: Parameters<NonNullable<typeof base.postCommit>>) => {
          race.posts += 1;
          if (race.posts === 2) await race.between();
          return base.postCommit(...args);
        },
      } };
    };
    const numbered = (name: string, text: string) =>
      Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`${name}${index}.md`, `${text} ${index}\n`]));
    const big = { "big.bin": "x".repeat(9 * 1024 * 1024) };

    it("finishes when the race hits between the link's own two commits", async () => {
      const racing = racingMidUpload();
      const w = await previewed({ "p.md": "v1\n" }, { ...numbered("mine", "mine"), ...big }, undefined, racing.remote);
      racing.race.between = async () => {
        await w.sync("A").run(); // A has the link's first commit before it changes anything.
        await writeFile(join(w.a.root, "p.md"), "v2\n");
        await w.sync("A").run();
      };

      await w.execute();

      expect(racing.race.posts).toBeGreaterThan(2);
      expect(await pending()).toEqual([false]);
      expect((await w.sync("A").run()).pending).toBeUndefined();
      const b = await tree(w.b.root);
      expect(Object.keys(b).sort()).toEqual([...Object.keys(numbered("mine", "")), "big.bin", "p.md"].sort());
      expect(b["p.md"]).toBe("v2\n");
      expect((await tree(w.a.root))["big.bin"] === b["big.bin"]).toBe(true);
      expect({ ...(await tree(w.a.root)), "big.bin": "" }).toEqual({ ...b, "big.bin": "" });
    }, 30_000);

    it("finishes it too when the two sides spell the file names differently", async () => {
      const racing = racingMidUpload();
      const w = await previewed({ ...numbered("Note", "theirs"), "p.md": "v1\n" }, { ...numbered("note", "mine"), ...big }, undefined, racing.remote);
      racing.race.between = async () => {
        await w.sync("A").run(); // A has the link's first commit before it changes anything.
        await writeFile(join(w.a.root, "p.md"), "v2\n");
        await w.sync("A").run();
      };
      await w.execute();
      expect(await pending()).toEqual([false]);
      expect(await tree(w.b.root)).toMatchObject({ ...numbered("Note", "mine"), "p.md": "v2\n" });
    }, 30_000);

    it("still asks when the race in the middle is a mass change from the other device", async () => {
      const racing = racingMidUpload();
      const w = await previewed(numbered("p", "v1"), { ...numbered("mine", "mine"), ...big }, undefined, racing.remote);
      racing.race.between = async () => {
        await w.sync("A").run(); // A has the link's first commit before it changes anything.
        for (const [name, text] of Object.entries(numbered("p", "replaced"))) await writeFile(join(w.a.root, name), text);
        await w.sync("A").run();
        await w.sync("A").continuePending();
      };

      await w.execute();

      expect(await pending()).toEqual([true]);
      const review = (await w.sync("B").run()).pending as unknown as { items: Array<{ path: string }> };
      expect(review.items.map((item) => item.path).sort()).toEqual(Object.keys(numbered("p", "")).sort());
      expect(await tree(w.b.root)).toMatchObject(numbered("p", "v1"));
    }, 30_000);

    it("a review right after linking finishes", async () => {
      const racing = racingMidUpload();
      const w = await previewed(numbered("p", "v1"), { ...numbered("mine", "mine"), ...big }, undefined, racing.remote);
      racing.race.between = async () => {
        await w.sync("A").run();
        for (const [name, text] of Object.entries(numbered("p", "replaced"))) await writeFile(join(w.a.root, name), text);
        await w.sync("A").run();
        await w.sync("A").continuePending();
      };
      await w.execute();

      const seen: number[] = [];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const review = (await w.sync("B").continuePending()).pending as unknown as { items: unknown[] } | undefined;
        seen.push(review?.items.length ?? 0);
        if (!review) break;
      }
      expect(seen.at(-1)).toBe(0);
      expect(await pending()).toEqual([false]);
      await w.sync("A").run();
      expect(Object.keys(await tree(w.a.root)).sort()).toEqual(Object.keys(await tree(w.b.root)).sort());
      expect(await tree(w.b.root)).toMatchObject(numbered("p", "replaced"));
    }, 30_000);

    it("a delete in the retried round still counts for the other device's brake", async () => {
      const base = remote();
      let posts = 0;
      let between: () => Promise<unknown> = async () => undefined;
      const w = await previewed({ ...numbered("p", "theirs"), "gone.md": "gone\n", "edited.md": "v1\n" }, numbered("p", "mine"), undefined, {
        ...base,
        postCommit: async (...args: Parameters<NonNullable<typeof base.postCommit>>) => {
          posts += 1;
          if (posts === 1) await between();
          return base.postCommit(...args);
        },
      });
      between = async () => {
        await writeFile(join(w.a.root, "edited.md"), "v2\n");
        await w.sync("A").run();
        await rm(join(w.b.root, "gone.md"));
      };

      await w.execute();

      expect(await pending()).toEqual([false]);
      const review = (await w.sync("A").run()).pending as unknown as { items: Array<{ action: string }> } | undefined;
      expect(review?.items.filter((item) => item.action === "delete")).toHaveLength(1);
      expect(await readFile(join(w.a.root, "gone.md"), "utf8")).toBe("gone\n");
    });

    it("newer edits to the chosen files, on either side, don't make the other device review the rest", async () => {
      const base = remote();
      let posts = 0;
      let between: () => Promise<unknown> = async () => undefined;
      const w = await previewed(numbered("p", "theirs"), numbered("p", "mine"), undefined, {
        ...base,
        postCommit: async (...args: Parameters<NonNullable<typeof base.postCommit>>) => {
          posts += 1;
          if (posts === 1) await between();
          return base.postCommit(...args);
        },
      });
      between = async () => {
        await writeFile(join(w.a.root, "p0.md"), "theirs 0\nand more\n");
        await w.sync("A").run();
        await writeFile(join(w.b.root, "p1.md"), "mine 1\nand more\n");
      };

      await w.execute();

      expect(await pending()).toEqual([false]);
      expect((await w.sync("A").run()).pending).toBeUndefined();
      await w.sync("B").run();
      await w.sync("A").run();
      const a = await tree(w.a.root);
      expect(a).toMatchObject({ ...numbered("p", "mine"), "p1.md": "mine 1\nand more\n" });
      expect(Object.values(a)).toEqual(expect.arrayContaining(["theirs 0\n", "theirs 0\nand more\n", "theirs 1\n"]));
      expect(await tree(w.b.root)).toEqual(a);
    });

    it("leaves a resumable link when the vault's key changed, and the next round finishes it", async () => {
      const w = await previewed({ "p.md": "p\n" }, { "mine.md": "mine\n" });
      here().server.setVaultEpoch(w.shared.vaultId, 2);

      await w.execute();
      expect(await pending()).toEqual([true]);

      const key = generateVaultKeyBytes();
      await w.sync("B", { vaultKey: key, keysByEpoch: new Map([[1, w.shared.vaultKey], [2, key]]), epoch: 2 }).run();
      expect(await pending()).toEqual([false]);
      expect(await tree(w.b.root)).toEqual({ "p.md": "p\n", "mine.md": "mine\n" });
      expect(here().server.commits(w.shared.vaultId)).toHaveLength(2);
    });

    it("a real upload failure is still reported", async () => {
      const w = await previewed({ "p.md": "p\n" }, { "mine.md": "mine\n" }, undefined, {
        ...remote(),
        postCommit: async () => { throw new Error("upload failed"); },
      });
      await expect(w.execute()).rejects.toThrow("upload failed");
    });
  });

  it("links a mixed folder without overwriting and converges both ways", async () => {
    const account = await generateAccountKeyPair();
    const a = await vault("A", { "p0.md": "same\n", "p1.md": "remote\n", "p2.md": "download\n" });
    const first = await startFirstDevice({ env: {},
      syncDir: join(here().dir, "A", "appdata"), root: a.root, remote: remote(), store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    });
    const b = await vault("B", { "p0.md": "same\n", "p1.md": "local\n", "extra.md": "extra\n" });
    const binding = { localFolder: b.root, vaultId: first.binding.vaultId, accountId, bindingId: "b-binding" };
    await addBinding(join(here().dir, "B", "appdata"), binding);
    const params = { env: {},
      syncDir: join(here().dir, "B", "appdata"), root: b.root, bindingId: binding.bindingId, remote: remote(), store: b.store,
      vaultId: first.binding.vaultId, accountId, vaultKey: first.vaultKey,
      keysByEpoch: new Map([[first.epoch, first.vaultKey]]), epoch: first.epoch,
      author: { account: accountId, device: deviceId, deviceName: "B" },
    };
    const { preview, execute } = await previewLink(params);
    expect(preview.plan.summary).toEqual({ same: 1, download: 1, upload: 1, differ: 1 });
    await execute();
    expect(await readFile(join(b.root, "p1.md"), "utf8")).toBe("local\n");
    const names = await readdir(b.root);
    expect(names.some((name) => name.includes("Gumply sync conflict"))).toBe(true);
    expect(names).toContain("extra.md");

    const aSync = new VaultSync({
      root: a.root,
      bindingDir: join(here().dir, "A", "appdata", first.binding.bindingId),
      vaultId: first.binding.vaultId,
      remote: remote(),
      store: a.store,
      vaultKey: first.vaultKey,
      keysByEpoch: new Map([[first.epoch, first.vaultKey]]),
      epoch: first.epoch,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    });
    await aSync.run();
    const aNames = await readdir(a.root);
    const aCopy = aNames.find((name) => name.includes("Gumply sync conflict"));
    expect(aCopy).toBeTruthy();
    expect(await readFile(join(a.root, aCopy!), "utf8")).toBe("remote\n");
    expect(aNames).toContain("extra.md");
  });
});

describe("a test that ran out of time can't touch the next one (#v8vg5fbc)", () => {
  let resume: () => void = () => undefined;
  let leftover: Promise<unknown> = Promise.resolve();

  it.fails("times out and goes on running", async () => {
    leftover = new Promise<void>((resolve) => { resume = resolve; }).then(async () => {
      await mkdir(join(here().dir, "late"), { recursive: true });
      await writeFile(join(here().dir, "late", "p.md"), "late\n");
    });
    await leftover;
  }, 50);

  it("the next test's folder and server stay its own", async () => {
    const mine = here();
    resume();
    await expect(leftover).rejects.toThrow("test_ended");
    expect(await readdir(mine.dir)).toEqual([]);
    expect(here()).toBe(mine);
  });
});
