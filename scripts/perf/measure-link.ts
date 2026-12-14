/**
 * Linking time on a big vault (#twbqsbhp, dev/performance-budget).
 *
 *   npx tsx scripts/perf/measure-link.ts <vault> <work dir> [--runs 1] [--cap-min 0]
 *
 * Device A starts the vault on an in-process test sync server (a COPY of <vault>
 * is made under <work dir>); then an empty device B links to it and downloads
 * every file: the time of B's link (preview and execute), and how often B's
 * VaultStore walked the whole vault while doing it. Make the vault with
 * scripts/perf/make-vault.mjs. <work dir> must be empty or missing; it is
 * removed at the end. One heavy run at a time.
 */
import { existsSync, rmSync } from "node:fs";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import "../../packages/sync-engine/src/node-platform.js";
import { generateAccountKeyPair } from "@gumply/sync-crypto";
import { VaultStore } from "../../apps/server/src/vault-store.js";
import { startTestSyncServer } from "../../packages/sync-test-server/src/index.js";
import { createHttpRemote } from "../../apps/desktop/src/sync/engine/remote.js";
import { addBinding, previewLink, startFirstDevice } from "../../apps/desktop/src/sync/engine/onboarding.js";

const args = process.argv.slice(2);
const [vault, work] = args.filter((arg) => !arg.startsWith("--"));
const option = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? (args[at + 1] ?? fallback) : fallback;
};
const RUNS = Number(option("runs", "1"));
if (!vault || !work) {
  console.error("usage: npx tsx scripts/perf/measure-link.ts <vault> <work dir> [--runs 1]");
  process.exit(2);
}
if ((await readdir(work).catch(() => [])).length > 0) {
  console.error(`${work} is not empty`);
  process.exit(2);
}

const accountId = "00000000-0000-4000-8000-000000000001";
const deviceId = "00000000-0000-4000-8000-000000000002";
console.warn = () => undefined; // the store's own notes (renamed pages and the like), not timings

/** Counts the store's whole-vault walks (`scanRecords`), paths-only re-reads and full link rebuilds (`reindexAll`). */
function counted(store: VaultStore) {
  const internals = store as unknown as {
    scanRecords: (...a: unknown[]) => Promise<unknown>;
    rereadKnownFiles: (...a: unknown[]) => Promise<unknown>;
    reindexAll: () => void;
  };
  const counts = { walks: 0, rereads: 0, rebuilds: 0 };
  const walk = internals.scanRecords.bind(store);
  const reread = internals.rereadKnownFiles.bind(store);
  const rebuild = internals.reindexAll.bind(store);
  internals.scanRecords = (...a) => { counts.walks += 1; return walk(...a); };
  internals.reindexAll = () => { counts.rebuilds += 1; rebuild(); };
  internals.rereadKnownFiles = async (...a) => { const result = await reread(...a); if (result) counts.rereads += 1; return result; };
  return counts;
}

async function files(root: string): Promise<number> {
  let n = 0;
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) if (entry.isFile()) n += 1;
  return n;
}

// GUMPLY_PERF_STOP_FILE: stop as soon as this file exists (a shared machine that needs to be quiet).
const stopFile = process.env.GUMPLY_PERF_STOP_FILE ?? "";
const capMs = Number(option("cap-min", "0")) * 60_000;
const startedAt = performance.now();
let progress: { walks: number; root: string } | null = null;
// Every minute, how far B got; --cap-min: stop after that long (an O(N²) "before" run).
const ticker = setInterval(async () => {
  const stop = stopFile !== "" && existsSync(stopFile) ? "the stop file appeared" : capMs > 0 && performance.now() - startedAt > capMs ? "the time cap" : null;
  if (progress) console.log(`  ${((performance.now() - startedAt) / 60_000).toFixed(1)} min: B walked ${progress.walks} times, ${await files(progress.root).catch(() => 0)} files on B`);
  if (stop) {
    console.log(`stopped: ${stop}`);
    rmSync(work, { recursive: true, force: true });
    process.exit(3);
  }
}, 60_000);
for (let run = 1; run <= RUNS; run += 1) {
  const dir = join(work, `run-${run}`);
  const server = await startTestSyncServer({ accountId, deviceSession: () => deviceId });
  try {
    const remote = () => ({ ...createHttpRemote({ baseUrl: () => server.baseUrl, getAccessToken: async () => "token", getDeviceSession: async () => "session" }), putWrapping: async () => undefined });
    const aRoot = join(dir, "A", "vault");
    await mkdir(join(dir, "A"), { recursive: true });
    await cp(vault, aRoot, { recursive: true });
    const a = new VaultStore(aRoot);
    await a.init();
    const uploadStart = performance.now();
    const first = await startFirstDevice({
      env: {}, syncDir: join(dir, "A", "appdata"), root: aRoot, remote: remote(), store: a, accountId,
      account: await generateAccountKeyPair(), author: { account: accountId, device: deviceId, deviceName: "A" },
    });
    const uploadMs = performance.now() - uploadStart;

    const bRoot = join(dir, "B", "vault");
    await mkdir(bRoot, { recursive: true });
    const b = new VaultStore(bRoot);
    await b.init();
    const counts = counted(b);
    progress = { walks: 0, root: bRoot };
    Object.defineProperty(progress, "walks", { get: () => counts.walks });
    const binding = { localFolder: bRoot, vaultId: first.binding.vaultId, accountId, bindingId: "b-binding" };
    await addBinding(join(dir, "B", "appdata"), binding);
    const linkStart = performance.now();
    const { preview, execute } = await previewLink({
      env: {}, syncDir: join(dir, "B", "appdata"), root: bRoot, bindingId: binding.bindingId, remote: remote(), store: b,
      vaultId: first.binding.vaultId, accountId, vaultKey: first.vaultKey, keysByEpoch: new Map([[first.epoch, first.vaultKey]]),
      epoch: first.epoch, author: { account: accountId, device: deviceId, deviceName: "B" },
    });
    await execute();
    // The links as the app shows them next (backlinks, the graph): a rebuild left for the first read is counted here.
    b.backlinks("Hub");
    const linkMs = performance.now() - linkStart;
    const downloaded = await files(bRoot);
    console.log(
      `run ${run}: ${preview.plan.summary.download} to download, ${downloaded} files on B; ` +
        `upload ${(uploadMs / 1000).toFixed(1)} s; link ${(linkMs / 1000).toFixed(1)} s; ` +
        `B walked the vault ${counts.walks} times, re-read known files ${counts.rereads} times, rebuilt all links ${counts.rebuilds} times`,
    );
    a.stopWatching();
    b.stopWatching();
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
clearInterval(ticker);
await rm(work, { recursive: true, force: true });
