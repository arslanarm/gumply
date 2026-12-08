/** Shared two-device harness for the T1 rule suite (E7's loop, real API). */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { VaultStore } from "../../../server/src/vault-store.js";
import type { SyncDatabase } from "../../../sync-api/src/database.js";
import { migrate } from "../../../sync-api/src/migrate.js";
import { startSyncApi, type RunningSyncApi } from "../../../sync-api/src/start.js";
import { asSqlDatabase } from "../../../sync-api/test/support/pglite.js";
import { createHttpRemote, type Remote } from "../../src/sync/engine/remote.js";
import { VaultSync } from "../../src/sync/engine/loop.js";
import type { CommitPlaintext } from "../../src/sync/engine/types.js";

export const accountId = "00000000-0000-4000-8000-000000000001";
export const deviceId = "00000000-0000-4000-8000-000000000002";
export const vaultKey = new Uint8Array(32).map((_, index) => index + 1);

export interface RuleHarness {
  dir: string;
  db: ReturnType<typeof asSqlDatabase>;
  raw: PGlite;
  running: RunningSyncApi;
  remote(): Remote;
  device(name: string, files?: Record<string, string>, options?: { now?: () => Date; wrapRemote?: (base: Remote) => Remote }): Promise<Device>;
  close(): Promise<void>;
}

export interface Device {
  name: string;
  root: string;
  binding: string;
  store: VaultStore;
  sync: VaultSync;
}

export async function createRuleHarness(): Promise<RuleHarness> {
  const raw = new PGlite();
  const db = asSqlDatabase(raw);
  await migrate(db);
  await db.query("insert into accounts (id, oidc_issuer, oidc_subject) values ($1, 'https://issuer.test', 'ada')", [accountId]);
  const vault = await db.query<{ id: string }>("insert into vaults default values returning id");
  const vaultId = vault.rows[0]!.id;
  await db.query("insert into vault_members (vault_id, account_id, role) values ($1, $2, 'owner')", [vaultId, accountId]);
  const dir = await mkdtemp(join(tmpdir(), "gumply-rules-"));
  const running = await startSyncApi({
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
        const token = c.req.header("x-gumply-device-session") ?? "";
        const name = token.startsWith("session-") ? token.slice("session-".length) : "A";
        c.set("deviceId", `00000000-0000-4000-8000-${Buffer.from(name).toString("hex").padEnd(12, "0").slice(0, 12)}`);
        await next();
      },
    },
  });
  const remoteFor = (name: string) =>
    createHttpRemote({
      baseUrl: () => `http://127.0.0.1:${running.port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => `session-${name}`,
    });

  return {
    dir,
    db,
    raw,
    running,
    remote: () => remoteFor("A"),
    async device(name, files = {}, options = {}) {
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
      const base = remoteFor(name);
      const params = {
        root,
        bindingDir: binding,
        vaultId,
        remote: options.wrapRemote ? options.wrapRemote(base) : base,
        store,
        vaultKey,
        keysByEpoch: new Map([[1, vaultKey]]),
        epoch: 1,
        author: {
          account: accountId,
          device: `00000000-0000-4000-8000-${Buffer.from(name).toString("hex").padEnd(12, "0").slice(0, 12)}`,
          deviceName: name,
        } satisfies CommitPlaintext["author"],
        now: options.now ?? (() => new Date()),
      };
      return { name, root, binding, store, sync: new VaultSync(params) };
    },
    async close() {
      await running.close();
      await raw.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

export async function tree(root: string, prefix = ""): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const out: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    out.push(rel);
    if (entry.isDirectory()) out.push(...(await tree(join(root, entry.name), rel)));
  }
  return out;
}

export async function text(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}
