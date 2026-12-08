/**
 * Turning sync on (`spec/sync-manifest` §10, §9): bindings, the first-device
 * upload and linking an existing folder. Engine-only; the UI calls these.
 */
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  exportAccountPublicKey,
  generateVaultKeyBytes,
  openBlob,
  wrapVaultKey,
  type AccountKeyPair,
} from "@gumply/sync-crypto";
import { EngineError, type Change, type CommitPlaintext, type Manifest, type ManifestEntry } from "./types.js";
import { fetchRemoteManifest, VaultSync, type LoopParams } from "./loop.js";
import { scanVault, type ScannedFile } from "./scan.js";
import { detectFolderSync, type FolderSyncDetection } from "./folder-sync.js";
import { planLink, type LinkAction, type LinkPlan } from "./link-plan.js";
import { computeBlobId } from "@gumply/sync-crypto";
import { emptyIndex, loadIndex, saveIndex, setHead, upsertRow, type LocalIndexData } from "./local-index.js";
import { uploadRound } from "./outgoing.js";
import { createVaultStoreSyncPort } from "./vault-store-port.js";
import { conflictCopyName } from "./conflict-copy.js";
import type { Remote } from "./remote.js";
import type { VaultStore } from "../../../../server/src/vault-store.js";

export interface Binding {
  localFolder: string;
  vaultId: string;
  accountId: string;
  bindingId: string;
}

export interface BindingsFile {
  v: 1;
  bindings: Binding[];
}

const bindingsPath = (syncDir: string) => join(syncDir, "vaults.json");

async function fsyncWrite(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temp, "w", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
  const dir = await open(dirname(file), "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

/** `<userData>/sync/vaults.json`, read leniently (missing = no bindings). */
export async function loadBindings(syncDir: string): Promise<BindingsFile> {
  try {
    const raw = JSON.parse(await readFile(bindingsPath(syncDir), "utf8")) as Partial<BindingsFile>;
    if (raw.v !== 1 || !Array.isArray(raw.bindings)) throw new EngineError("bad_bindings");
    return { v: 1, bindings: raw.bindings };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { v: 1, bindings: [] };
    throw error;
  }
}

export async function saveBindings(syncDir: string, bindings: Binding[]): Promise<void> {
  await fsyncWrite(bindingsPath(syncDir), JSON.stringify({ v: 1, bindings }));
}

function bindingIdFor(bindings: readonly Binding[]): string {
  for (;;) {
    const id = randomBytes(16).toString("base64url");
    if (!bindings.some((binding) => binding.bindingId === id)) return id;
  }
}

export async function addBinding(syncDir: string, binding: Binding): Promise<void> {
  const { bindings } = await loadBindings(syncDir);
  await saveBindings(syncDir, [...bindings.filter((item) => item.localFolder !== binding.localFolder), binding]);
}

export function folderSyncRefusal(detection: FolderSyncDetection | null, confirmNotSynced: boolean): void {
  if (!detection) return;
  if (detection.level === "block") throw new EngineError(`folder_sync_${detection.tool}`);
  if (!confirmNotSynced) throw new EngineError("folder_sync_confirm");
}

export interface FirstDeviceParams {
  syncDir: string;
  root: string;
  remote: Remote;
  store: VaultStore;
  accountId: string;
  account: AccountKeyPair;
  author: CommitPlaintext["author"];
  vaultId?: string;
  vaultKey?: Uint8Array;
  epoch?: number;
  now?: () => Date;
  confirmNotSynced?: boolean;
}

export interface FirstDeviceResult {
  binding: Binding;
  vaultKey: Uint8Array;
  epoch: number;
}

/** Pre-check, create the server vault + epoch-1 wrapping, then upload everything as intent initial. */
export async function startFirstDevice(params: FirstDeviceParams): Promise<FirstDeviceResult> {
  folderSyncRefusal(await detectFolderSync(params.root), params.confirmNotSynced === true);
  const remote = params.remote;
  const vaultId = params.vaultId ?? (remote.createVault ? await remote.createVault() : null);
  if (!vaultId) throw new EngineError("no_vault_create");
  const vaultKey = params.vaultKey ?? generateVaultKeyBytes();
  const epoch = params.epoch ?? 1;
  if (!remote.putWrapping) throw new EngineError("no_wrapping");
  const publicKey = await exportAccountPublicKey(params.account);
  const wrapped = await wrapVaultKey({ vaultKey, sender: params.account, recipientPublicKey: publicKey, vaultId, epoch });
  await remote.putWrapping(vaultId, epoch, wrapped);

  const { bindings } = await loadBindings(params.syncDir);
  const existing = bindings.find((binding) => binding.localFolder === resolve(params.root));
  const binding: Binding = existing ?? {
    localFolder: resolve(params.root),
    vaultId,
    accountId: params.accountId,
    bindingId: bindingIdFor(bindings),
  };
  await addBinding(params.syncDir, binding);
  const bindingDir = join(params.syncDir, binding.bindingId);
  const loop = new VaultSync({
    root: params.root,
    bindingDir,
    vaultId,
    remote,
    store: params.store,
    vaultKey,
    keysByEpoch: new Map([[epoch, vaultKey]]),
    epoch,
    author: params.author,
    ...(params.now ? { now: params.now } : {}),
  });
  const outcome = await loop.run();
  if (outcome.pending) await loop.continuePending();
  return { binding, vaultKey, epoch };
}

export interface LinkPreview {
  plan: LinkPlan;
  summary: string;
  binding: Binding;
  manifest: Manifest;
  head: LoopParams["remote"] extends never ? never : Awaited<ReturnType<typeof fetchRemoteManifest>>["head"];
}

export interface LinkParams {
  syncDir: string;
  root: string;
  bindingId: string;
  remote: Remote;
  store: VaultStore;
  vaultId: string;
  accountId: string;
  vaultKey: Uint8Array;
  keysByEpoch: ReadonlyMap<number, Uint8Array>;
  epoch: number;
  author: CommitPlaintext["author"];
  now?: () => Date;
  confirmNotSynced?: boolean;
}

const summaryOf = (summary: LinkPlan["summary"]) =>
  `Linking: ${summary.same} the same, ${summary.download} will download, ${summary.upload} will upload, ${summary.differ} differ (kept as copies)`;

/** Read the remote manifest, scan the local folder and return E10a's plan + summary. */
export async function previewLink(params: LinkParams): Promise<{ preview: LinkPreview; execute(): Promise<void> }> {
  folderSyncRefusal(await detectFolderSync(params.root), params.confirmNotSynced === true);
  const loopParams: LoopParams = {
    root: params.root,
    bindingDir: join(params.syncDir, params.bindingId),
    vaultId: params.vaultId,
    remote: params.remote,
    store: params.store,
    vaultKey: params.vaultKey,
    keysByEpoch: params.keysByEpoch,
    epoch: params.epoch,
    author: params.author,
    ...(params.now ? { now: params.now } : {}),
  };
  const remote = await fetchRemoteManifest(loopParams);
  const scan = await scanVault(params.root);
  const local = new Map(scan.files.map((file) => [file.path, file.hash]));
  const plan = planLink({
    local,
    remote: remote.manifest,
    deviceName: params.author.deviceName,
    ...(params.now ? { now: params.now() } : {}),
    localFolders: scan.folders,
  });
  const binding = (await loadBindings(params.syncDir)).bindings.find((item) => item.bindingId === params.bindingId);
  if (!binding) throw new EngineError("no_binding");
  return {
    preview: { plan, summary: summaryOf(plan.summary), binding, manifest: remote.manifest, head: remote.head },
    execute: () => executeLink(params, plan, remote.manifest, remote.head, scan.files),
  };
}

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

async function executeLink(
  params: LinkParams,
  plan: LinkPlan,
  manifest: Manifest,
  head: { seq: number; frameHash: string } | null,
  scanned: readonly ScannedFile[],
): Promise<void> {
  const bindingDir = join(params.syncDir, params.bindingId);
  const port = createVaultStoreSyncPort(params.store);
  const byPath = new Map(scanned.map((file) => [file.path, file]));
  let index = emptyIndex();
  const folders = new Set<string>();
  const uploads: Array<{ change: Extract<Change, { op: "put" }>; bytes: Uint8Array }> = [];
  const changes: Change[] = [];
  const now = params.now ?? (() => new Date());

  for (const action of plan.actions) {
    if (action.action === "adopt") {
      const remote = [...manifest.files.values()].find((entry) => entry.fileId === action.fileId)!;
      index = upsertRow(index, {
        fileId: remote.fileId,
        path: remote.path,
        localPath: action.localPath,
        kind: remote.kind,
        base: remote.hash,
        blobId: remote.blobId,
        epoch: remote.epoch,
      });
    } else if (action.action === "download") {
      const bytes = await download(params, action.remote);
      await port.write({ path: action.path, bytes, kind: action.remote.kind, history: "sync-new", client: params.author.deviceName });
      index = upsertRow(index, {
        fileId: action.remote.fileId,
        path: action.path,
        localPath: action.path,
        kind: action.remote.kind,
        base: action.remote.hash,
        blobId: action.remote.blobId,
        epoch: action.remote.epoch,
      });
      const parent = dirname(action.path);
      if (action.remote.kind === "page" && parent !== ".") folders.add(parent);
    } else if (action.action === "upload") {
      const file = byPath.get(action.localPath);
      if (!file) continue;
      if (action.localPath !== action.path) await port.move(action.localPath, action.path, "rename");
      const fileId = b64url(randomBytes(16));
      const bytes = file.bytes ?? new Uint8Array(await readFile(join(params.root, file.path)));
      uploads.push({ change: await putChange(params, fileId, action.path, file.kind, bytes), bytes });
      changes.push(uploads.at(-1)!.change);
    } else if (action.action === "conflict-copy") {
      const bytes = await download(params, action.remote);
      await port.writeConflictCopy(action.copyPath, bytes);
      changes.push({ op: "move", fileId: action.remote.fileId, path: action.copyPath });
      index = upsertRow(index, {
        fileId: action.remote.fileId,
        path: action.copyPath,
        localPath: action.copyPath,
        kind: action.remote.kind,
        base: action.remote.hash,
        blobId: action.remote.blobId,
        epoch: action.remote.epoch,
      });
      const local = byPath.get(action.localPath);
      if (local) {
        const fileId = b64url(randomBytes(16));
        const bytes = local.bytes ?? new Uint8Array(await readFile(join(params.root, local.path)));
        uploads.push({ change: await putChange(params, fileId, action.localPath, local.kind, bytes), bytes });
        changes.push(uploads.at(-1)!.change);
      }
    } else if (action.action === "upload-dir" || action.action === "download-dir") {
      await port.mkdir(action.path);
      folders.add(action.path);
      if (action.action === "upload-dir") changes.push({ op: "dir", path: action.path });
    }
  }

  const outboxFile = join(bindingDir, "outbox", "pending.json");
  const existingPaths = new Map([...manifest.files.values()].map((entry) => [entry.path, entry.fileId]));
  const result = changes.length
    ? await uploadRound({
        remote: params.remote,
        vaultId: params.vaultId,
        epoch: params.epoch,
        vaultKey: params.vaultKey,
        seq: (head?.seq ?? 0) + 1,
        prev: head?.frameHash ?? null,
        author: params.author,
        intent: { kind: "initial" },
        changes,
        outboxFile,
        readBlob: async (change) => {
          const item = uploads.find((entry) => entry.change.fileId === change.fileId);
          if (!item) throw new EngineError("missing_local_bytes");
          return item.bytes;
        },
        existingPaths,
        now,
      })
    : null;
  for (const item of uploads) {
    index = upsertRow(index, {
      fileId: item.change.fileId,
      path: item.change.path,
      localPath: item.change.path,
      kind: item.change.kind,
      base: item.change.hash,
      blobId: item.change.blobId,
      epoch: item.change.epoch,
    });
  }
  for (const change of changes) {
    if (change.op === "dir") folders.add(change.path);
  }
  index = { ...index, folders: [...folders].sort() };
  if (result && result.commits > 0 && result.prev !== null) index = setHead(index, { seq: result.seq - 1, frameHash: result.prev });
  await saveIndex(join(bindingDir, "index.json"), index);
  await addBinding(params.syncDir, {
    localFolder: resolve(params.root),
    vaultId: params.vaultId,
    accountId: params.accountId,
    bindingId: params.bindingId,
  });
}

async function download(params: LinkParams, entry: ManifestEntry): Promise<Uint8Array> {
  if (!params.remote.getBlob) throw new EngineError("no_blob_read");
  const { container, epoch } = await params.remote.getBlob(params.vaultId, entry.blobId);
  return openBlob({ keysByEpoch: params.keysByEpoch, epoch, vaultId: params.vaultId, blobId: entry.blobId, container });
}

async function putChange(
  params: LinkParams,
  fileId: string,
  path: string,
  kind: ScannedFile["kind"],
  bytes: Uint8Array,
): Promise<Extract<Change, { op: "put" }>> {
  const hash = (await import("node:crypto")).createHash("sha256").update(bytes).digest("hex");
  return {
    op: "put",
    fileId,
    path,
    kind,
    hash,
    size: bytes.length,
    blobId: await computeBlobId(params.vaultKey, params.vaultId, bytes),
    epoch: params.epoch,
    base: null,
  };
}

export { conflictCopyName };
