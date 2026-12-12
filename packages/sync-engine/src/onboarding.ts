/**
 * Turning sync on (`spec/sync-manifest` §10, §9): bindings, the first-device
 * upload and linking an existing folder. Engine-only; the UI calls these.
 */
import type { VaultKey } from "@gumply/sync-crypto";
import { withBindings } from "./bindings-lock.js";
import { createHash, randomBytes } from "./platform-crypto.js";
import { mkdir, open, readFile, unlink, writeFile } from "./platform-fs.js";
import { renameWithRetry } from "./fs-retry.js";
import { dirname, join, resolve } from "./platform-path.js";
import {
  exportAccountPublicKey,
  generateVaultKeyBytes,
  openBlob,
  unwrapVaultKey,
  wrapVaultKey,
  type AccountKeyPair,
} from "@gumply/sync-crypto";
import { EngineError, manifestPath, type Change, type CommitPlaintext, type Manifest, type ManifestEntry } from "./types.js";
import { fetchRemoteManifest, linkPathKey, markReader, VaultSync, type LoopParams } from "./loop.js";
import { scanVault, type ScannedFile } from "./scan.js";
import { ensureFolderId, readFolderId } from "./folder-id.js";
import { writeVaultName } from "./vault-name.js";
import { detectFolderSync, type FolderSyncDetection } from "./folder-sync.js";
import { planLink, type LinkAction, type LinkPlan } from "./link-plan.js";
import { computeBlobId } from "@gumply/sync-crypto";
import { emptyIndex, loadIndex, saveIndex, setHead, upsertRow, type LocalIndexData } from "./local-index.js";
import { uploadRound } from "./outgoing.js";
import { createVaultStoreSyncPort, type EngineVaultStore } from "./vault-port.js";
import { conflictCopyName } from "./conflict-copy.js";
import type { Remote } from "./remote.js";
import { bytesToBase64Url, bytesToHex } from "./encoding.js";

export interface Binding {
  localFolder: string;
  vaultId: string;
  accountId: string;
  bindingId: string;
  /**
   * Setup has not finished (the first upload/link failed). The UI may show a
   * progress state; it never blocks normal sync. Call `markBindingLinked` (or
   * the onboarding flow) once a round succeeds.
   */
  pending?: boolean;
  /** The id in the folder's `.gumply/sync-folder.json`; none on a binding from before folder ids until its next round. */
  folderId?: string;
  /** H2: the last known role on the server, persisted for a restart. */
  role?: "owner" | "edit" | "read";
}

export interface BindingsFile {
  v: 1;
  bindings: Binding[];
}

const bindingsPath = (syncDir: string) => join(syncDir, "vaults.json");
const pendingVaultPath = (syncDir: string) => join(syncDir, "pending-vault.json");

async function readPendingVault(syncDir: string, localFolder: string): Promise<string | null> {
  try {
    const raw = JSON.parse(await readFile(pendingVaultPath(syncDir), "utf8")) as { vaults?: Record<string, unknown> };
    const value = raw.vaults?.[resolve(localFolder)];
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

async function writePendingVault(syncDir: string, localFolder: string, vaultId: string): Promise<void> {
  let vaults: Record<string, string> = {};
  try {
    const raw = JSON.parse(await readFile(pendingVaultPath(syncDir), "utf8")) as { vaults?: Record<string, string> };
    if (raw.vaults) vaults = raw.vaults;
  } catch {
    // none yet
  }
  vaults[resolve(localFolder)] = vaultId;
  await fsyncWrite(pendingVaultPath(syncDir), JSON.stringify({ vaults }));
}

async function clearPendingVault(syncDir: string, localFolder: string): Promise<void> {
  try {
    const raw = JSON.parse(await readFile(pendingVaultPath(syncDir), "utf8")) as { vaults?: Record<string, string> };
    if (!raw.vaults) return;
    delete raw.vaults[resolve(localFolder)];
    if (Object.keys(raw.vaults).length === 0) await unlink(pendingVaultPath(syncDir)).catch(() => undefined);
    else await fsyncWrite(pendingVaultPath(syncDir), JSON.stringify(raw));
  } catch {
    // none
  }
}

async function fsyncWrite(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${bytesToHex(randomBytes(8))}.tmp`;
  const handle = await open(temp, "w", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await renameWithRetry(temp, file);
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
    const id = bytesToBase64Url(randomBytes(16));
    if (!bindings.some((binding) => binding.bindingId === id)) return id;
  }
}

/** The id of the folder being bound; a copy of another bound folder gets its own. */
async function folderIdFor(syncDir: string, root: string): Promise<string> {
  const { bindings } = await loadBindings(syncDir);
  return ensureFolderId(root, new Set(bindings.flatMap((item) => (item.folderId && item.localFolder !== resolve(root) ? [item.folderId] : []))));
}

/**
 * Read, change and write `vaults.json` behind the one lock every writer takes (#a5zrq658).
 * `change` returns the new list, or null to leave the file as it is.
 */
export async function updateBindings(syncDir: string, change: (bindings: Binding[]) => Promise<Binding[] | null> | Binding[] | null): Promise<void> {
  await withBindings(syncDir, async () => {
    const next = await change((await loadBindings(syncDir)).bindings);
    if (next) await saveBindings(syncDir, next);
  });
}

export async function addBinding(syncDir: string, binding: Binding): Promise<void> {
  await updateBindings(syncDir, (bindings) => [...bindings.filter((item) => item.localFolder !== binding.localFolder), binding]);
}

/**
 * H2: persist the binding's last known role (survives a restart). When it stops
 * being "read", the round is told first: what is local now was never sent.
 */
export async function setBindingRole(syncDir: string, bindingId: string, role: "owner" | "edit" | "read"): Promise<void> {
  await updateBindings(syncDir, async (bindings) => {
    const binding = bindings.find((item) => item.bindingId === bindingId);
    if (!binding || binding.role === role) return null;
    if (binding.role === "read") await markReader(join(syncDir, bindingId));
    return bindings.map((item) => item.bindingId === bindingId ? { ...item, role } : item);
  });
}

/** Clear a binding's pending flag after its first successful round. */
export async function markBindingLinked(syncDir: string, bindingId: string): Promise<void> {
  await updateBindings(syncDir, (bindings) => {
    const binding = bindings.find((item) => item.bindingId === bindingId);
    if (!binding || !binding.pending) return null;
    return bindings.map((item) => item.bindingId === bindingId ? { ...item, pending: false } : item);
  });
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
  store: EngineVaultStore;
  accountId: string;
  account: AccountKeyPair;
  author: CommitPlaintext["author"];
  vaultId?: string;
  vaultKey?: Uint8Array;
  epoch?: number;
  now?: () => Date;
  confirmNotSynced?: boolean;
  /** The vault's display name, saved in `.gumply/vault.json` before the first upload. */
  name?: string;
  /** Environment for OS sync-root detection (the desktop passes its environment). */
  env: Record<string, string | undefined>;
}

export interface FirstDeviceResult {
  binding: Binding;
  /**
   * The caller MUST store this key in the device's keys store. The retry path
   * can recover it by unwrapping the server's epoch-1 wrapping, but that is the
   * only other copy.
   */
  vaultKey: Uint8Array;
  epoch: number;
  /** A tripped brake: the caller must review it; nothing can be assumed applied. */
  pending?: unknown;
}

/** Pre-check, create the server vault + epoch-1 wrapping, then upload everything as intent initial. */
export async function startFirstDevice(params: FirstDeviceParams): Promise<FirstDeviceResult> {
  folderSyncRefusal(await detectFolderSync(params.root, params.env), params.confirmNotSynced === true);
  const { bindings } = await loadBindings(params.syncDir);
  const existing = bindings.find((binding) => binding.localFolder === resolve(params.root));
  if (existing && !existing.pending) throw new EngineError("folder_already_linked");
  const remote = params.remote;
  const pendingVaultId = await readPendingVault(params.syncDir, params.root);
  const isRetry = Boolean(params.vaultId || existing?.pending || pendingVaultId);
  const vaultId = params.vaultId ?? existing?.vaultId ?? pendingVaultId ?? (remote.createVault ? await remote.createVault() : null);
  if (!vaultId) throw new EngineError("no_vault_create");
  if (!params.vaultId && !existing) await writePendingVault(params.syncDir, params.root, vaultId);
  const epoch = params.epoch ?? 1;
  if (!remote.putWrapping) throw new EngineError("no_wrapping");
  const publicKey = await exportAccountPublicKey(params.account);
  let vaultKey = params.vaultKey;
  if (!vaultKey && isRetry) {
    // A retry must never replace the wrapping with a fresh key: every object
    // from the first attempt is encrypted under the server's existing one.
    if (!remote.getWrapping) throw new EngineError("no_wrapping_read");
    const existingWrapping = await remote.getWrapping(vaultId, epoch);
    if (existingWrapping) {
      vaultKey = await unwrapVaultKey({
        wrapped: existingWrapping,
        recipient: params.account,
        trustedSenderPublicKey: publicKey,
        vaultId,
        epoch,
      });
    }
  }
  vaultKey ??= generateVaultKeyBytes();
  const wrapped = await wrapVaultKey({ vaultKey, sender: params.account, recipientPublicKey: publicKey, vaultId, epoch });
  await remote.putWrapping(vaultId, epoch, wrapped);

  const binding: Binding = existing ?? {
    localFolder: resolve(params.root),
    vaultId,
    accountId: params.accountId,
    bindingId: bindingIdFor(bindings),
    folderId: await folderIdFor(params.syncDir, params.root),
    pending: true,
  };
  await addBinding(params.syncDir, { ...binding, pending: true });
  if (params.name) await writeVaultName(params.root, params.name, params.now?.() ?? new Date());
  const bindingDir = join(params.syncDir, binding.bindingId);
  const loop = new VaultSync({
    root: params.root,
    bindingDir,
    syncDir: params.syncDir,
    bindingId: binding.bindingId,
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
  if (outcome.pending) return { binding: { ...binding, pending: true }, vaultKey, epoch, pending: outcome.pending };
  await markBindingLinked(params.syncDir, binding.bindingId);
  await clearPendingVault(params.syncDir, params.root);
  return { binding: { ...binding, pending: false }, vaultKey, epoch };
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
  store: EngineVaultStore;
  vaultId: string;
  accountId: string;
  vaultKey: Uint8Array;
  keysByEpoch: ReadonlyMap<number, VaultKey>;
  epoch: number;
  author: CommitPlaintext["author"];
  now?: () => Date;
  confirmNotSynced?: boolean;
  /** The person's role in the vault, kept on the binding: the first round may already find another one. */
  role?: Binding["role"];
  /** Environment for OS sync-root detection (the desktop passes its environment). */
  env: Record<string, string | undefined>;
  /** Tests: a smaller commit cap, so a link takes several commits. */
  maxCommitBytes?: number;
}

const summaryOf = (summary: LinkPlan["summary"]) =>
  `Linking: ${summary.same} the same, ${summary.download} will download, ${summary.upload} will upload, ${summary.differ} differ (kept as copies)`;

/** Read the remote manifest, scan the local folder and return E10a's plan + summary. */
export async function previewLink(params: LinkParams): Promise<{ preview: LinkPreview; execute(): Promise<void> }> {
  folderSyncRefusal(await detectFolderSync(params.root, params.env), params.confirmNotSynced === true);
  // Linking a folder that is already bound to a different vault would create a second binding.
  // Exact path on purpose: bindings store `resolve(root)` and `addBinding` replaces by the same
  // string. Another spelling (a symlink) is found earlier, by the desktop's `bindingFor`.
  const already = (await loadBindings(params.syncDir)).bindings.find(
    (item) => item.localFolder === resolve(params.root) && !item.pending && item.vaultId !== params.vaultId,
  );
  // Another folder at that path isn't the bound one, so it may be linked to any vault.
  if (already && !(already.folderId && (await readFolderId(params.root)) !== already.folderId)) throw new EngineError("folder_already_linked");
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
  const binding = (await loadBindings(params.syncDir)).bindings.find((item) => item.bindingId === params.bindingId) ?? {
    localFolder: resolve(params.root),
    vaultId: params.vaultId,
    accountId: params.accountId,
    bindingId: params.bindingId,
    pending: true,
  };
  return {
    preview: { plan, summary: summaryOf(plan.summary), binding, manifest: remote.manifest, head: remote.head },
    execute: () => executeLink(params, plan, remote.manifest, remote.head, scan.files),
  };
}

const b64url = (bytes: Uint8Array) => bytesToBase64Url(bytes);

const foldPath = (path: string) => path.normalize("NFC").toLowerCase();

async function executeLink(
  params: LinkParams,
  plan: LinkPlan,
  manifest: Manifest,
  head: { seq: number; frameHash: string } | null,
  scanned: readonly ScannedFile[],
): Promise<void> {
  const bindingDir = join(params.syncDir, params.bindingId);
  const binding: Binding = {
    localFolder: resolve(params.root),
    vaultId: params.vaultId,
    accountId: params.accountId,
    bindingId: params.bindingId,
    folderId: await folderIdFor(params.syncDir, params.root),
    ...(params.role ? { role: params.role } : {}),
    pending: true,
  };
  await addBinding(params.syncDir, binding);
  const port = createVaultStoreSyncPort(params.store);
  const byPath = new Map(scanned.map((file) => [file.path, file]));
  let index = emptyIndex();
  const folders = new Set<string>();
  const uploads: Array<{ change: Extract<Change, { op: "put" }>; bytes: Uint8Array; localPath: string }> = [];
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
    } else if (action.action === "drop-name") {
      const file = byPath.get(action.localPath);
      if (!file) continue;
      const bytes = file.bytes ?? new Uint8Array(await readFile(join(params.root, file.path)));
      await port.writeConflictBackup(action.path, file.kind, bytes, now());
      await port.remove(action.localPath);
    } else if (action.action === "upload") {
      const file = byPath.get(action.localPath);
      if (!file) continue;
      // §6.3: only a conflict-copy rename changes the folded name; an NFC/NFD
      // spelling difference is not a rename.
      const renamed = foldPath(action.localPath) !== foldPath(action.path);
      if (renamed) await port.move(action.localPath, action.path, "rename");
      const bytes = file.bytes ?? new Uint8Array(await readFile(join(params.root, file.path)));
      const fileId = b64url(randomBytes(16));
      const path = manifestPath(action.path);
      const change = await putChange(params, fileId, path, file.kind, bytes, null);
      uploads.push({ change, bytes, localPath: renamed ? path : action.localPath });
      changes.push(change);
    } else if (action.action === "conflict-copy") {
      // L becomes a new version of the remote id at R's path; R's old bytes
      // become a new id at copyPath. No device's id is moved.
      const remoteBytes = await download(params, action.remote);
      const local = byPath.get(action.localPath);
      if (!local) continue;
      const localBytes = local.bytes ?? new Uint8Array(await readFile(join(params.root, local.path)));
      const path = manifestPath(action.path);
      const localChange = await putChange(params, action.remote.fileId, path, action.remote.kind, localBytes, action.remote.hash);
      uploads.push({ change: localChange, bytes: localBytes, localPath: action.localPath });
      changes.push(localChange);
      await port.writeConflictCopy(action.copyPath, remoteBytes);
      const copyId = b64url(randomBytes(16));
      const copyChange = await putChange(params, copyId, manifestPath(action.copyPath), action.remote.kind, remoteBytes, null);
      uploads.push({ change: copyChange, bytes: remoteBytes, localPath: action.copyPath });
      changes.push(copyChange);
      index = upsertRow(index, {
        fileId: action.remote.fileId,
        path,
        localPath: action.localPath,
        kind: action.remote.kind,
        base: action.remote.hash,
        blobId: action.remote.blobId,
        epoch: action.remote.epoch,
      });
    } else if (action.action === "upload-dir" || action.action === "download-dir") {
      await port.mkdir(action.path);
      folders.add(action.path);
      if (action.action === "upload-dir") changes.push({ op: "dir", path: action.path });
    }
  }

  // §9/M3: the binding and index exist before the upload, so a crash leaves a
  // resumable ordinary E7 round, not a second link. The folders still to upload
  // are left out: a resumed round would take them for deleted on the server.
  const unsent = new Set(changes.flatMap((change) => (change.op === "dir" ? [change.path] : [])));
  index = { ...index, folders: [...folders].filter((folder) => !unsent.has(folder)).sort() };
  if (head) index = setHead(index, head);
  await saveIndex(join(bindingDir, "index.json"), index);

  const outboxFile = join(bindingDir, "outbox", "pending.json");
  const existingPaths = new Map([...manifest.files.values()].map((entry) => [foldPath(entry.path), entry.fileId]));
  const upload = () => uploadRound({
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
    ...(params.maxCommitBytes ? { maxCommitBytes: params.maxCommitBytes } : {}),
  });
  let result: Awaited<ReturnType<typeof upload>> | null = null;
  try {
    if (changes.length) result = await upload();
  } catch (error) {
    // Someone committed after the preview. The files and the index are in place,
    // so pull that commit and upload on top of it instead of failing (#xc7as36c).
    if (!lostRace(error)) throw error;
    await finishLink(params, new Map(uploads.map((item) => [linkPathKey(item.localPath), item.change.hash])));
    return;
  }
  for (const item of uploads) {
    index = upsertRow(index, {
      fileId: item.change.fileId,
      path: item.change.path,
      localPath: item.localPath,
      kind: item.change.kind,
      base: item.change.hash,
      blobId: item.change.blobId,
      epoch: item.change.epoch,
    });
  }
  index = { ...index, folders: [...folders].sort() };
  if (result && result.commits > 0 && result.prev !== null) index = setHead(index, { seq: result.seq - 1, frameHash: result.prev });
  await saveIndex(join(bindingDir, "index.json"), index);
  await addBinding(params.syncDir, { ...binding, pending: false });
}

const LINK_RETRIES = 5;

/** The vault moved on since the preview: a newer commit, or a new key epoch. */
function lostRace(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "stale" || code === "stale_epoch" || code === "unknown_epoch";
}

/**
 * Finish a link with ordinary rounds. If it still can't finish (a busy vault, a
 * new key, a mass change to review), the binding stays `pending` and the
 * caller's next round goes on from here.
 */
async function finishLink(params: LinkParams, linkUploads: ReadonlyMap<string, string>): Promise<void> {
  const sync = new VaultSync({
    root: params.root,
    bindingDir: join(params.syncDir, params.bindingId),
    syncDir: params.syncDir,
    bindingId: params.bindingId,
    vaultId: params.vaultId,
    remote: params.remote,
    store: params.store,
    vaultKey: params.vaultKey,
    keysByEpoch: params.keysByEpoch,
    epoch: params.epoch,
    author: params.author,
    linkUploads,
    ...(params.now ? { now: params.now } : {}),
    ...(params.maxCommitBytes ? { maxCommitBytes: params.maxCommitBytes } : {}),
  });
  for (let attempt = 0; attempt < LINK_RETRIES; attempt += 1) {
    try {
      await sync.run();
      return;
    } catch (error) {
      if (!lostRace(error)) throw error;
    }
  }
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
  base: string | null,
): Promise<Extract<Change, { op: "put" }>> {
  const hash = createHash("sha256").update(bytes).digest("hex");
  return {
    op: "put",
    fileId,
    path,
    kind,
    hash,
    size: bytes.length,
    blobId: await computeBlobId(params.vaultKey, params.vaultId, bytes),
    epoch: params.epoch,
    base,
  };
}

export { conflictCopyName };
