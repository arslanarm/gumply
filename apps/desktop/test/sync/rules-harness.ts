/** Shared two-device harness for the T1 rule suite (E7's loop, open test server). */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startTestSyncServer, type TestSyncServer } from "../../../../packages/sync-test-server/src/index.js";
import { VaultStore } from "../../../server/src/vault-store.js";
import { createHttpRemote, type Remote } from "../../src/sync/engine/remote.js";
import { VaultSync, type LoopParams } from "../../src/sync/engine/loop.js";
import type { CommitPlaintext } from "../../src/sync/engine/types.js";
import { scratchDir } from "../../../../test-support/scratch-dir";

export const accountId = "00000000-0000-4000-8000-000000000001";
export const vaultKey = new Uint8Array(32).map((_, index) => index + 1);

/** A stable device id for a name, so the injected session and author agree. */
const deviceIdFor = (name: string): string =>
  `00000000-0000-4000-8000-${Buffer.from(name).toString("hex").padEnd(12, "0").slice(0, 12)}`;

export interface RuleHarness {
  dir: string;
  server: TestSyncServer;
  vaultId: string;
  head(): number;
  pruneCommitsBeforeSnapshot(): void;
  remote(): Remote;
  device(name: string, files?: Record<string, string>, options?: { now?: () => Date; wrapRemote?: (base: Remote) => Remote; excludePaths?: () => ReadonlySet<string>; liveRooms?: LoopParams["liveRooms"]; liveMove?: LoopParams["liveMove"]; log?: (event: string) => void }): Promise<Device>;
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
  const dir = await scratchDir("gumply-rules-");
  const server = await startTestSyncServer({
    accountId,
    deviceSession: (req) => {
      const header = req.headers["x-gumply-device-session"];
      const token = typeof header === "string" ? header : "";
      const name = token.startsWith("session-") ? token.slice("session-".length) : "A";
      return deviceIdFor(name);
    },
  });
  const vaultId = server.createVault(accountId);
  const remoteFor = (name: string) =>
    createHttpRemote({
      baseUrl: () => server.baseUrl,
      getAccessToken: async () => "token",
      getDeviceSession: async () => `session-${name}`,
    });

  return {
    dir,
    server,
    vaultId,
    head: () => server.headSeq(vaultId),
    pruneCommitsBeforeSnapshot: () => server.pruneCommitsBeforeSnapshot(vaultId),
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
          device: deviceIdFor(name),
          deviceName: name,
        } satisfies CommitPlaintext["author"],
        now: options.now ?? (() => new Date()),
        ...(options.excludePaths ? { excludePaths: options.excludePaths } : {}),
        ...(options.liveRooms ? { liveRooms: options.liveRooms } : {}),
        ...(options.liveMove ? { liveMove: options.liveMove } : {}),
        ...(options.log ? { log: options.log } : {}),
      };
      return { name, root, binding, store, sync: new VaultSync(params) };
    },
    async close() {
      await server.close();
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
