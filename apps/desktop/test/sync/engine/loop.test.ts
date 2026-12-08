import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readHistory, historyDir } from "../../../../server/src/history.js";
import { VaultStore } from "../../../../server/src/vault-store.js";
import type { SyncDatabase } from "../../../../sync-api/src/database.js";
import { migrate } from "../../../../sync-api/src/migrate.js";
import { startSyncApi, type RunningSyncApi } from "../../../../sync-api/src/start.js";
import { asSqlDatabase } from "../../../../sync-api/test/support/pglite.js";
import { createHttpRemote } from "../../../src/sync/engine/remote.js";
import { VaultSync } from "../../../src/sync/engine/loop.js";

let raw: PGlite;
let db: ReturnType<typeof asSqlDatabase>;
let running: RunningSyncApi | null = null;
let vaultId = "";
let dir = "";
const accountId = "00000000-0000-4000-8000-000000000001";
const deviceId = "00000000-0000-4000-8000-000000000002";
const vaultKey = new Uint8Array(32).map((_, index) => index + 1);

beforeEach(async () => {
  raw = new PGlite();
  db = asSqlDatabase(raw);
  await migrate(db);
  await db.query("insert into accounts (id, oidc_issuer, oidc_subject) values ($1, 'https://issuer.test', 'ada')", [accountId]);
  const vault = await db.query<{ id: string }>("insert into vaults default values returning id");
  vaultId = vault.rows[0]!.id;
  await db.query("insert into vault_members (vault_id, account_id, role) values ($1, $2, 'owner')", [vaultId, accountId]);
  dir = await mkdtemp(join(tmpdir(), "gumply-loop-"));
  running = await startSyncApi({
    config: {
      env: "test",
      host: "127.0.0.1",
      port: 0,
      databaseUrl: null,
      logLevel: "error",
      oidc: null,
      blobs: { kind: "fs", dir: join(dir, "blobs") },
    },
    gcIntervalMs: 60_000,
    database: { ...db, close: async () => undefined } as unknown as SyncDatabase,
    deps: {
      checkDatabase: async () => true,
      auth: {
        logger: undefined as never,
        verify: async () => ({ issuer: "https://issuer.test", subject: "ada" }),
        resolveAccount: async () => ({ id: accountId }),
      },
      isAllowlisted: async () => true,
      deviceSession: async (c: any, next: any) => {
        c.set("deviceId", deviceId);
        await next();
      },
    },
  });
});

afterEach(async () => {
  await running?.close();
  running = null;
  await raw.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const remote = () =>
  createHttpRemote({
    baseUrl: () => `http://127.0.0.1:${running!.port}`,
    getAccessToken: async () => "token",
    getDeviceSession: async () => "session",
  });

interface Device {
  root: string;
  binding: string;
  store: VaultStore;
  sync: VaultSync;
  restart(): VaultSync;
}

async function device(name: string, files: Record<string, string> = {}): Promise<Device> {
  const root = join(dir, name, "vault");
  await mkdir(root, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, text);
  }
  const store = new VaultStore(root);
  await store.init();
  const binding = join(dir, name, "appdata");
  const params = {
    root,
    bindingDir: binding,
    vaultId,
    remote: remote(),
    store,
    vaultKey,
    keysByEpoch: new Map([[1, vaultKey]]),
    epoch: 1,
    author: { account: accountId, device: deviceId, deviceName: name },
    now: () => new Date("2026-12-08T04:30:05Z"),
  };
  return { root, binding, store, sync: new VaultSync(params), restart: () => new VaultSync(params) };
}

describe("E7 sync loop against the real sync-api", () => {
  it("uploads an initial page and delivers a later edit with before-sync/sync History", async () => {
    const a = await device("A", { "Plan.md": "one\n" });
    const b = await device("B", { "Plan.md": "one\n" });
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("one\n");

    await writeFile(join(a.root, "Plan.md"), "two\n");
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("two\n");
    const { entries } = await readHistory(historyDir(b.root, "Plan"));
    expect(entries.some((entry) => entry.reason === "before-sync")).toBe(true);
    expect(entries.some((entry) => entry.reason === "sync")).toBe(true);
  });

  it("serializes concurrent triggers into one round at a time", async () => {
    const a = await device("A", { "Plan.md": "one\n" });
    const [first, second] = await Promise.all([a.sync.run(), a.sync.run()]);
    expect(first.uploaded + second.uploaded).toBe(1);
    const head = JSON.parse(await readFile(join(dir, "A", "appdata", "index.json"), "utf8")) as { head: { seq: number } };
    expect(head.head.seq).toBe(1);
  });

  it("keeps sync state out of the vault", async () => {
    const a = await device("A", { "Plan.md": "one\n" });
    await a.sync.run();
    const walk = async (at: string, prefix = ""): Promise<string[]> => {
      const out: string[] = [];
      for (const entry of await (await import("node:fs/promises")).readdir(at, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        out.push(rel);
        if (entry.isDirectory()) out.push(...(await walk(join(at, entry.name), rel)));
      }
      return out;
    };
    const tree = await walk(a.root);
    expect(tree.filter((path) => path.includes("sync") || path.includes("index.json") || path.includes("outbox") || path.includes("state.json"))).toEqual([]);
    expect(tree).toContain("Plan.md");
  });
});

describe("E7 two-device outcomes", () => {
  it("merges edits to different lines from both devices", async () => {
    const base = "one\ntwo\nthree\nfour\nfive\n";
    const a = await device("A", { "Plan.md": base });
    const b = await device("B", { "Plan.md": base });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), "ONE\ntwo\nthree\nfour\nfive\n");
    await writeFile(join(b.root, "Plan.md"), "one\ntwo\nTHREE\nfour\nfive\n");
    await a.sync.run();
    await b.sync.run();
    await a.sync.run();
    await b.sync.run();
    const aText = await readFile(join(a.root, "Plan.md"), "utf8");
    const bText = await readFile(join(b.root, "Plan.md"), "utf8");
    expect(aText).toContain("ONE");
    expect(bText).toContain("THREE");
    expect(aText).toContain("THREE");
    expect(bText).toContain("ONE");
  });

  it("makes a conflict copy when both edit the same line", async () => {
    const a = await device("A", { "Plan.md": "same\n" });
    const b = await device("B", { "Plan.md": "same\n" });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), "from A\n");
    await writeFile(join(b.root, "Plan.md"), "from B\n");
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("from B\n");
    const copy = (await import("node:fs/promises")).readdir(b.root);
    expect((await copy).some((name) => name.includes("Gumply sync conflict"))).toBe(true);
  });

  it("keeps B's edit and returns the came-back note when A deleted the page", async () => {
    const a = await device("A", { "Plan.md": "base\n" });
    const b = await device("B", { "Plan.md": "base\n" });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(b.root, "Plan.md"), "edited on B\n");
    await (await import("node:fs/promises")).rm(join(a.root, "Plan.md"));
    await a.sync.run();
    const outcome = await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("edited on B\n");
    expect(outcome.notes.some((note) => note.kind === "came-back")).toBe(true);
  });

  it("delivers A's rename to B", async () => {
    const a = await device("A", { "P.md": "same\n" });
    const b = await device("B", { "P.md": "same\n" });
    await a.sync.run();
    await b.sync.run();
    await a.store.syncMove("P.md", "Q.md", "rename");
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Q.md"), "utf8")).toBe("same\n");
  });

  it("B's brake trips on 60 deletes from A, applies nothing, then Continue applies them", async () => {
    const files = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`p${index}.md`, `page ${index}\n`]));
    const a = await device("A", files);
    const b = await device("B", files);
    const aInitial = await a.sync.run();
    if (aInitial.pending) await a.sync.continuePending();
    const first = await b.sync.run();
    if (first.pending) await b.sync.continuePending();
    for (let index = 0; index < 60; index += 1) await (await import("node:fs/promises")).rm(join(a.root, `p${index}.md`));
    const aDelete = await a.sync.run();
    if (aDelete.pending) await a.sync.continuePending();
    const tripped = await b.sync.run();
    expect((tripped.pending as { items: unknown[] } | undefined)?.items).toHaveLength(60);
    expect(await readFile(join(b.root, "p0.md"), "utf8")).toBe("page 0\n");
    const restarted = b.restart();
    const again = await restarted.run();
    expect((again.pending as { items: unknown[] } | undefined)?.items).toHaveLength(60);
    expect(await readFile(join(b.root, "p0.md"), "utf8")).toBe("page 0\n");
    const resumed = await restarted.continuePending();
    expect(resumed.applied).toBeGreaterThan(0);
    await expect(readFile(join(b.root, "p0.md"))).rejects.toThrow();
  });
});

describe("E7 triggers", () => {
  it("debounces WS/watch events and serializes them through one loop", async () => {
    const { VaultTriggers } = await import("../../../src/sync/engine/loop.js");
    let runs = 0;
    let active = 0;
    let maxActive = 0;
    const triggers = new VaultTriggers(
      {
        run: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          runs += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
          active -= 1;
          return {} as never;
        },
      },
      { debounceMs: 5 },
    );
    triggers.notify("ws");
    triggers.notify("watch");
    await new Promise((resolve) => setTimeout(resolve, 80));
    triggers.notify("start");
    await new Promise((resolve) => setTimeout(resolve, 80));
    triggers.stop();
    expect(runs).toBe(2);
    expect(maxActive).toBe(1);
  });
});
