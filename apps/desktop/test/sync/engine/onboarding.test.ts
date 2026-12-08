import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decryptCommit, exportAccountPublicKey, generateAccountKeyPair, generateVaultKeyBytes, unwrapVaultKey, wrapVaultKey } from "@gumply/sync-crypto";
import { VaultStore } from "../../../../server/src/vault-store.js";
import type { SyncDatabase } from "../../../../sync-api/src/database.js";
import { migrate } from "../../../../sync-api/src/migrate.js";
import { startSyncApi, type RunningSyncApi } from "../../../../sync-api/src/start.js";
import { asSqlDatabase } from "../../../../sync-api/test/support/pglite.js";
import { createHttpRemote } from "../../../src/sync/engine/remote.js";
import { addBinding, previewLink, startFirstDevice } from "../../../src/sync/engine/onboarding.js";
import { VaultSync } from "../../../src/sync/engine/loop.js";

let raw: PGlite;
let db: ReturnType<typeof asSqlDatabase>;
let running: RunningSyncApi | null = null;
let dir = "";
const accountId = "00000000-0000-4000-8000-000000000001";
const deviceId = "00000000-0000-4000-8000-000000000002";

beforeEach(async () => {
  raw = new PGlite();
  db = asSqlDatabase(raw);
  await migrate(db);
  await db.query("insert into accounts (id, oidc_issuer, oidc_subject) values ($1, 'https://issuer.test', 'ada')", [accountId]);
  dir = await mkdtemp(join(tmpdir(), "gumply-onboarding-"));
  running = await startSyncApi({
    config: { env: "test", host: "127.0.0.1", port: 0, databaseUrl: null, logLevel: "error", oidc: null, blobs: { kind: "fs", dir: join(dir, "blobs") } },
    gcIntervalMs: 60_000,
    database: { ...db, close: async () => undefined } as unknown as SyncDatabase,
    deps: {
      checkDatabase: async () => true,
      auth: { logger: undefined as never, verify: async () => ({ issuer: "https://issuer.test", subject: "ada" }), resolveAccount: async () => ({ id: accountId }) },
      isAllowlisted: async () => true,
      deviceSession: async (c: any, next: any) => { c.set("deviceId", deviceId); await next(); },
    },
  });
});
afterEach(async () => {
  await running?.close();
  running = null;
  await raw.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const remote = () => {
  const base = createHttpRemote({ baseUrl: () => `http://127.0.0.1:${running!.port}`, getAccessToken: async () => "token", getDeviceSession: async () => "session" });
  return { ...base, putWrapping: async () => undefined };
};

async function vault(name: string, files: Record<string, string>): Promise<{ root: string; store: VaultStore }> {
  const root = join(dir, name, "vault");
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
    const first = await startFirstDevice({
      syncDir: join(dir, "A", "appdata"),
      root: a.root,
      remote: remote(),
      store: a.store,
      accountId,
      account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    });

    const b = await vault("B", {});
    const binding = { localFolder: b.root, vaultId: first.binding.vaultId, accountId, bindingId: "b-binding" };
    await addBinding(join(dir, "B", "appdata"), binding);
    const params = {
      syncDir: join(dir, "B", "appdata"),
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
    const bindings = JSON.parse(await readFile(join(dir, "B", "appdata", "vaults.json"), "utf8")) as { bindings: unknown[] };
    expect(bindings.bindings).toHaveLength(1);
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
    await expect(startFirstDevice({
      syncDir: join(dir, "A", "appdata"), root: a.root, remote: crashing, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" }, vaultId, vaultKey,
    })).rejects.toThrow("lost ack");
    const commits = await db.query<{ count: string }>("select count(*)::text as count from vault_commits where vault_id = $1", [vaultId]);
    expect(commits.rows[0]!.count).toBe("1");
    const bindingFile = JSON.parse(await readFile(join(dir, "A", "appdata", "vaults.json"), "utf8")) as { bindings: Array<{ bindingId: string; pending?: boolean }> };
    const binding = bindingFile.bindings[0]!;
    expect(binding.pending).toBe(true);
    const resumes = new VaultSync({
      root: a.root,
      bindingDir: join(dir, "A", "appdata", binding.bindingId),
      syncDir: join(dir, "A", "appdata"),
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
    const after = await db.query<{ count: string }>("select count(*)::text as count from vault_commits where vault_id = $1", [vaultId]);
    expect(after.rows[0]!.count).toBe("1");
    const cleared = JSON.parse(await readFile(join(dir, "A", "appdata", "vaults.json"), "utf8")) as { bindings: Array<{ pending?: boolean }> };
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
    await expect(startFirstDevice({
      syncDir: join(dir, "A", "appdata"), root: a.root, remote: crashing, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    })).rejects.toThrow("lost ack");
    const retry = await startFirstDevice({
      syncDir: join(dir, "A", "appdata"), root: a.root, remote: base, store: a.store, accountId, account,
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
    await expect(startFirstDevice({
      syncDir: join(dir, "A", "appdata"), root: a.root, remote: crashing, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    })).rejects.toThrow("lost ack");
    const before = wrappings.get(`${vaultId}:1`)!;
    const { getWrapping: _drop, ...noRead } = base;
    void _drop;
    await expect(startFirstDevice({
      syncDir: join(dir, "A", "appdata"), root: a.root, remote: noRead as typeof base, store: a.store, accountId, account,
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
    await expect(startFirstDevice({
      syncDir: join(dir, "A", "appdata"), root: a.root, remote: base, store: a.store, accountId, account,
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
    const bindings = JSON.parse(await readFile(join(dir, "A", "appdata", "vaults.json"), "utf8")) as { bindings: Array<Record<string, unknown>> };
    bindings.bindings[0]!.pending = true;
    await writeFile(join(dir, "A", "appdata", "vaults.json"), JSON.stringify(bindings));
    await expect(startFirstDevice({
      syncDir: join(dir, "A", "appdata"), root: a.root, remote: base, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    })).rejects.toThrow();
    expect(Array.from(wrappings.get(`${vaultId}:1`)!)).toEqual(Array.from(forged));
  });

  it("refuses a BLOCK folder-sync marker", async () => {
    const a = await vault("A", { "Plan.md": "one\n" });
    await mkdir(join(a.root, ".stfolder"));
    await expect(startFirstDevice({
      syncDir: join(dir, "A", "appdata"),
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
    await addBinding(join(dir, "A", "appdata"), { localFolder: a.root, vaultId: "v", accountId, bindingId: "b", pending: false });
    await expect(startFirstDevice({
      syncDir: join(dir, "A", "appdata"), root: a.root, remote: remote(), store: a.store, accountId,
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
    await expect(startFirstDevice({
      syncDir: join(dir, "A", "appdata"), root: a.root, remote: flaky, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    })).rejects.toThrow("wrap failed");
    await startFirstDevice({
      syncDir: join(dir, "A", "appdata"), root: a.root, remote: flaky, store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    });
    expect(creates).toBe(1);
  });

  it("resumes a link whose upload failed after the local phase", async () => {
    const account = await generateAccountKeyPair();
    const a = await vault("A", { "p0.md": "same\n", "p1.md": "remote\n" });
    const first = await startFirstDevice({
      syncDir: join(dir, "A", "appdata"), root: a.root, remote: remote(), store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    });
    const b = await vault("B", { "p0.md": "same\n", "p1.md": "local\n" });
    const binding = { localFolder: b.root, vaultId: first.binding.vaultId, accountId, bindingId: "b-binding" };
    await addBinding(join(dir, "B", "appdata"), binding);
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
    const params = {
      syncDir: join(dir, "B", "appdata"), root: b.root, bindingId: binding.bindingId, remote: flaky, store: b.store,
      vaultId: first.binding.vaultId, accountId, vaultKey: first.vaultKey,
      keysByEpoch: new Map([[first.epoch, first.vaultKey]]), epoch: first.epoch,
      author: { account: accountId, device: deviceId, deviceName: "B" },
    };
    const { execute } = await previewLink(params);
    await expect(execute()).rejects.toThrow("upload failed");
    const resumes = new VaultSync({
      root: b.root,
      bindingDir: join(dir, "B", "appdata", binding.bindingId),
      syncDir: join(dir, "B", "appdata"),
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
    const cleared = JSON.parse(await readFile(join(dir, "B", "appdata", "vaults.json"), "utf8")) as { bindings: Array<{ pending?: boolean }> };
    expect(cleared.bindings.find((item) => item.pending === true)).toBeUndefined();
  });

  it("links a mixed folder without overwriting and converges both ways", async () => {
    const account = await generateAccountKeyPair();
    const a = await vault("A", { "p0.md": "same\n", "p1.md": "remote\n", "p2.md": "download\n" });
    const first = await startFirstDevice({
      syncDir: join(dir, "A", "appdata"), root: a.root, remote: remote(), store: a.store, accountId, account,
      author: { account: accountId, device: deviceId, deviceName: "A" },
    });
    const b = await vault("B", { "p0.md": "same\n", "p1.md": "local\n", "extra.md": "extra\n" });
    const binding = { localFolder: b.root, vaultId: first.binding.vaultId, accountId, bindingId: "b-binding" };
    await addBinding(join(dir, "B", "appdata"), binding);
    const params = {
      syncDir: join(dir, "B", "appdata"), root: b.root, bindingId: binding.bindingId, remote: remote(), store: b.store,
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
      bindingDir: join(dir, "A", "appdata", first.binding.bindingId),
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
