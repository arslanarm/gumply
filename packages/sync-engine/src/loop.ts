/**
 * E7: one per-vault sync round (`spec/sync-manifest` §4–§9): pull, fold,
 * decide, brake, apply incoming, upload outgoing, record bases. App data lives
 * in the binding directory; no sync state goes into the vault.
 */
import { formatDevice as formatDeviceLabel } from "./device-label.js";
import { withBindings } from "./bindings-lock.js";
import type { VaultKey } from "@gumply/sync-crypto";
import { createHash, randomBytes } from "./platform-crypto.js";
import { createReadStream, mkdir, open, readdir, readFile, rm, stat } from "./platform-fs.js";
import { atomicWrite } from "./fs-retry.js";
import { join } from "./platform-path.js";
import {
  CONTAINER_VERSION,
  computeBlobId,
  decryptBlobFrame,
  decryptCommit,
  decryptSnapshot,
  frameEpoch,
  frameHash,
  openBlob,
} from "@gumply/sync-crypto";
import { EngineError, type Change, type CommitIntent, type CommitPlaintext, type FileKind, type Manifest, type ManifestEntry, type StoredHead } from "./types.js";
import { decide, isTrashPath, samePath, type BaseVersion, type LocalVersion } from "./decide.js";
import { applyDecision, type ApplyResult, type SyncNote, type SyncVaultPort } from "./apply.js";
import { createVaultStoreSyncPort, type EngineVaultStore } from "./vault-port.js";
import { platform } from "./platform.js";
import { assessRound, pendingState, resume, stopRound, type BrakeRound, type BrakeState, type IncomingCommit, type OutgoingChange, type PendingBrakeRound } from "./brake.js";
import { mergeByKind } from "./merge-by-kind.js";
import { withTextOf } from "./merge-page.js";
import { decodeSnapshot, foldCommits, manifestFromSnapshot, snapshotOf } from "./manifest.js";
import { verifyCommit, verifyHead, verifySnapshot } from "./log.js";
import { BaseCache, emptyIndex, loadIndex, removeRow, saveIndex, setDeferred, setHead, upsertRow, type DeferredChange, type IndexRow, type LocalIndexData } from "./local-index.js";
import { uploadRound, maybeWriteSnapshot, STREAM_BLOB_BYTES } from "./outgoing.js";
import { resolveNameClashes } from "./names.js";
import { conflictCopyName, gumplyConflictCopyOf } from "./conflict-copy.js";
import { consumeConflictOrigins, keptCopyOrigin, loadConflictOrigins, type CopyOrigin } from "./copy-origin.js";
import { assertFolder, ensureFolderId, indexFitsFolder } from "./folder-id.js";
import { answerHeld, holdBack, ownHeldFiles, type HeldAction, type HeldFile, type HoldCandidate } from "./held-back.js";
import { clearOutbox } from "./outbox.js";
import { newerVaultName, VAULT_NAME_PATH } from "./vault-name.js";
import { isSyncedPath, scanVault, type ScannedFile, type ScanCacheEntry } from "./scan.js";
import type { Remote } from "./remote.js";
import { base64ToBytes, bytesToBase64Url, bytesToHex, utf8Decode, utf8Encode } from "./encoding.js";
import { errorCode, logPlace } from "./log-place.js";
import { mergeProperties } from "./merge-properties.js";
import { includesState, pageTextKey, readStamp, stampFor, type LeftRoom, type StampIgnored } from "./live/live-stamp.js";
import { onlyUpdatedStampDiffers } from "./stamp-drift.js";

/** A split-round part group the receiver has seen but not yet applied (§8.1). */
export interface WaitingState {
  device: string;
  firstSeq: number;
  n: number;
  partsSeen: number;
  firstSeenAt: string;
  lastPartAt: string;
}

export interface SyncState {
  v: 1;
  status: "running" | "paused" | "pending";
  pending?: ReturnType<typeof pendingState> extends { pending: infer P } ? P : never;
  longAbsent?: boolean;
  waiting?: WaitingState;
  /** The last round was a reader's: what is local now was never sent (#v6nns3e8). */
  reader?: true;
  /** What a reader's rounds left here and the person hasn't agreed to send. */
  heldBack?: HeldFile[];
  commitsSinceSnapshot: number;
  commitBytesSinceSnapshot: number;
}

/** #kzkvfbg7: a held page's file, before and after the server's properties were taken into it. */
export interface LiveMoved {
  before: Uint8Array;
  after: Uint8Array;
}

export interface LoopParams {
  root: string;
  bindingDir: string;
  vaultId: string;
  remote: Remote;
  store: EngineVaultStore;
  vaultKey: VaultKey;
  keysByEpoch: ReadonlyMap<number, VaultKey>;
  epoch: number;
  author: CommitPlaintext["author"];
  now?: () => Date;
  log?: (event: string) => void;
  snapshotEveryCommits?: number;
  snapshotEveryBytes?: number;
  /** Test seam (and an OS-specific reader): path → exact bytes. */
  readFile?: (path: string) => Promise<Uint8Array>;
  /** H2: the caller's role for this vault; missing is treated as read. */
  role?: "owner" | "edit" | "read";
  /** A1: a member account id's display name (email until a name exists). */
  personNameFor?: (accountId: string) => string | undefined;
  /** W-8: a safe point between upload commits (vault close). */
  shouldStop?: () => boolean;
  /** Test seam: shrink the commit split. */
  maxCommitBytes?: number;
  /** U1: upload commit parts done / total. */
  onProgress?: (done: number, total: number) => void;
  /** L-W1-6: paths a live session holds; the round leaves them alone entirely. */
  excludePaths?: () => ReadonlySet<string>;
  /**
   * #2cfkvgw7: what the editor reported when this device left a live page (`live/live-stamp.ts`).
   * `get` decides whether a stamped version put off while the page was held is an earlier state of
   * this device's room (its merge base); `take` stamps this device's next commit of the page.
   */
  liveRooms?: { get(path: string): LeftRoom | undefined; take(path: string): LeftRoom | undefined };
  /**
   * #kzkvfbg7: another device moved a page a live session holds here. The host's session takes the
   * new name (its hold, its outside watcher, its room entry), then calls `apply`, which moves the file
   * and takes the server's properties into it; it gives the file's bytes before and after that (null:
   * the file was only moved). If `apply` throws, the session goes back to the old name. Without this
   * hook the move is put off until the session ends, as before.
   */
  liveMove?: (move: { from: string; to: string }, apply: () => Promise<LiveMoved | null>) => Promise<void>;
  /**
   * Finishing a link whose upload lost a race (`executeLink`): the local files
   * (`linkPathKey` → hash) the person already chose to upload. They don't count
   * for the brake, neither going out nor when this device pulls back a part it
   * had already sent. Everything else brakes as usual.
   */
  linkUploads?: ReadonlyMap<string, string>;
  /** When set, a successful round clears this binding's pending flag. */
  syncDir?: string;
  bindingId?: string;
}

export interface RoundOutcome {
  applied: number;
  notes: SyncNote[];
  conflictCopies: string[];
  backups: string[];
  tooLarge: string[];
  changed?: string[];
  stopped?: boolean;
  uploaded: number;
  seq: number;
  longAbsent: boolean;
  pending?: BrakeState extends { status: "pending"; pending: infer P } ? P : never;
  paused: boolean;
  drained: boolean;
  /** S-1/S-3: the round deferred its brake until an open split-round group ends. */
  waiting?: WaitingState;
  /** When the host should retry a waiting round (the earlier wait deadline). */
  retryAt?: string;
  /** H2: local paths a read-only member could not upload. */
  notSynced?: string[];
  /** Held back since the person could only read, for the question before they are sent. */
  heldBack?: Array<{ path: string; action: HeldAction; ask: boolean }>;
}

/** Wait limits for an open part group (§8.1 rule 3c/3d), on the receiver's clock. */
export const PART_WAIT_IDLE_MS = 2 * 60 * 1000;
export const PART_WAIT_CAP_MS = 10 * 60 * 1000;

const emptyState = (): SyncState => ({ v: 1, status: "running", commitsSinceSnapshot: 0, commitBytesSinceSnapshot: 0 });

function stateFile(bindingDir: string): string {
  return join(bindingDir, "state.json");
}
function indexFile(bindingDir: string): string {
  return join(bindingDir, "index.json");
}
function outboxFile(bindingDir: string): string {
  return join(bindingDir, "outbox", "pending.json");
}

export async function loadState(bindingDir: string): Promise<SyncState> {
  try {
    const raw = JSON.parse(await readFile(stateFile(bindingDir), "utf8")) as Partial<SyncState>;
    if (raw.v !== 1 || !["running", "paused", "pending"].includes(String(raw.status))) throw new EngineError("bad_state");
    return {
      v: 1,
      status: raw.status as SyncState["status"],
      ...(raw.pending ? { pending: raw.pending } : {}),
      ...(raw.longAbsent ? { longAbsent: true } : {}),
      ...(raw.waiting && typeof raw.waiting === "object" ? { waiting: raw.waiting } : {}),
      ...(raw.reader ? { reader: true as const } : {}),
      ...(Array.isArray(raw.heldBack) && raw.heldBack.length > 0 ? { heldBack: raw.heldBack } : {}),
      commitsSinceSnapshot: Number(raw.commitsSinceSnapshot ?? 0),
      commitBytesSinceSnapshot: Number(raw.commitBytesSinceSnapshot ?? 0),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
    throw error;
  }
}

interface BindingFile {
  bindings: Array<{ bindingId?: unknown; folderId?: string }>;
}

/** `vaults.json`, or null without one (unit tests). */
async function readBindings(params: LoopParams): Promise<BindingFile | null> {
  if (!params.syncDir || !params.bindingId) return null;
  try {
    const data = JSON.parse(await readFile(join(params.syncDir, "vaults.json"), "utf8")) as { v?: unknown; bindings?: unknown };
    if (data.v !== 1 || !Array.isArray(data.bindings)) throw new EngineError("bad_bindings");
    return data as BindingFile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * §9: the binding must belong to the folder at its path. Read from disk every
 * round, as the caller's copy can be older. True when the binding is from
 * before folder ids and still has to take one.
 */
async function checkFolder(params: LoopParams): Promise<boolean> {
  const binding = (await readBindings(params))?.bindings.find((item) => item.bindingId === params.bindingId);
  if (!binding) return false;
  if (!binding.folderId) return true;
  await assertFolder(params.root, binding.folderId);
  return false;
}

/** The folder first, then the binding: a crash in between leaves an id the next round takes. */
async function adoptFolder(params: LoopParams): Promise<void> {
  if (!params.syncDir) return;
  // Mid-round, while the app may add or change another binding: behind the same lock (#a5zrq658).
  await withBindings(params.syncDir, async () => {
    const data = await readBindings(params);
    if (!data) return;
    const others = data.bindings.filter((item) => item.bindingId !== params.bindingId);
    const folderId = await ensureFolderId(params.root, new Set(others.flatMap((item) => (item.folderId ? [item.folderId] : []))));
    const bindings = data.bindings.map((item) => (item.bindingId === params.bindingId ? { ...item, folderId } : item));
    await atomicWrite(join(params.syncDir!, "vaults.json"), JSON.stringify({ v: 1, bindings }));
  });
}

async function clearBindingPending(params: LoopParams): Promise<void> {
  if (!params.syncDir || !params.bindingId) return;
  await withBindings(params.syncDir, () => clearPendingNow(params, join(params.syncDir!, "vaults.json")));
}

async function clearPendingNow(params: LoopParams, file: string): Promise<void> {
  try {
    const data = JSON.parse(await readFile(file, "utf8")) as { v?: unknown; bindings?: Array<Record<string, unknown>> };
    if (data.v !== 1 || !Array.isArray(data.bindings)) return;
    let changed = false;
    const bindings = data.bindings.map((binding) => {
      if (binding.bindingId !== params.bindingId || binding.pending !== true) return binding;
      changed = true;
      return { ...binding, pending: false };
    });
    if (changed) await atomicWrite(file, JSON.stringify({ v: 1, bindings }));
  } catch {
    // no bindings file (unit tests) or unreadable: nothing to clear
  }
}

export async function saveState(bindingDir: string, state: SyncState): Promise<void> {
  await atomicWrite(stateFile(bindingDir), JSON.stringify(state));
}

/** The person could only read until now; kept on disk, so a crash or a failed round can't lose it. */
export async function markReader(bindingDir: string): Promise<void> {
  const state = await loadState(bindingDir);
  if (!state.reader) await saveState(bindingDir, { ...state, reader: true });
}

/** Record the answer for the held files the person was shown. The next round acts on it. */
export async function answerHeldBack(bindingDir: string, answer: { upload: boolean; files: readonly string[] }): Promise<void> {
  const state = await loadState(bindingDir);
  if (state.heldBack) await saveState(bindingDir, { ...state, heldBack: answerHeld(state.heldBack, answer) });
}

/** True while this path must not leave the device by any way, a live session included. */
export async function isHeldBack(bindingDir: string, path: string): Promise<boolean> {
  const state = await loadState(bindingDir);
  return state.reader === true || (state.heldBack ?? []).some((file) => file.path === path);
}

function newFileId(): string {
  return bytesToBase64Url(randomBytes(16));
}

function kindOfRow(row: IndexRow | undefined, file: ScannedFile | undefined): FileKind {
  return row?.kind ?? file?.kind ?? "file";
}

function sha(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Key for `linkUploads`: the two sides may spell one path differently (§6.3). */
export const linkPathKey = (path: string): string => path.normalize("NFC").toLowerCase();

function isLinkUpload(params: LoopParams, path: string, hash: string): boolean {
  return params.linkUploads?.get(linkPathKey(path)) === hash;
}

/** This device's own link upload, pulled back after a race in the middle of it. */
function isOwnLinkUpload(params: LoopParams, author: CommitPlaintext["author"], change: Change): boolean {
  return author.account === params.author.account && author.device === params.author.device && change.op === "put" && isLinkUpload(params, change.path, change.hash);
}

/**
 * A resumed link keeps the link's `initial` intent, which no device brakes on,
 * only while it holds nothing but the chosen files (edited since or not), new
 * files and new folders. A delete, a move or another replaced file makes it an edit.
 */
function staysInitial(params: LoopParams, changes: readonly Change[]): boolean {
  return changes.every((change) => change.op === "dir" || (change.op === "put" && (change.base === null || params.linkUploads?.has(linkPathKey(change.path)))));
}

async function isGumplyLocal(params: LoopParams, file: ScannedFile, action: "replace" | "move"): Promise<boolean> {
  if (action === "replace" && isLinkUpload(params, file.path, file.hash)) return true;
  const bytes = await bytesOf(params, file);
  return bytes !== null && params.store.isGumplysBytes(file.path, params.store.contentHash(bytes), action);
}

/** Read a scanned file at most once per round; a hash mismatch marks it stale. */
export async function readScannedBytes(
  root: string,
  file: ScannedFile,
  read: (path: string) => Promise<Uint8Array> = (path) => readFile(path).then((bytes) => new Uint8Array(bytes)),
): Promise<Uint8Array | null> {
  if (file.bytes) return file.bytes;
  if (file.stale) return null;
  const bytes = await read(join(root, file.path));
  if (sha(bytes) !== file.hash) {
    file.stale = true;
    return null;
  }
  file.bytes = bytes;
  return bytes;
}

/** The original page file id for each path here or on the server, for legacy conflict-copy identity. */
function pageIds(rows: readonly IndexRow[], manifest: Manifest): Map<string, string> {
  const ids = new Map<string, string>();
  for (const row of rows) {
    if (copiedPage(row.path) === null) ids.set(row.path.normalize("NFC"), row.fileId);
    if (copiedPage(row.localPath) === null) ids.set(row.localPath.normalize("NFC"), row.fileId);
  }
  for (const entry of manifest.files.values()) {
    if (copiedPage(entry.path) === null) ids.set(entry.path.normalize("NFC"), entry.fileId);
  }
  return ids;
}

/** Legacy: resolve the copy's page id from its conflict-copy name through the current paths. */
function copyPageId(copyPath: string, ids: ReadonlyMap<string, string>): string | null {
  const page = copiedPage(copyPath);
  if (page === null) return null;
  return ids.get(page.normalize("NFC")) ?? page.normalize("NFC");
}

function copyOrder(copyPath: string): string {
  const name = copyPath.slice(copyPath.lastIndexOf("/") + 1);
  const parsed = gumplyConflictCopyOf(name);
  return `${parsed?.at ?? ""}|${copyPath}`;
}
function localOriginFor(copyOrigins: ReadonlyMap<string, CopyOrigin>, path: string): CopyOrigin | undefined {
  return keptCopyOrigin(copyOrigins.get(path));
}


/**
 * #md2pi5xe, #5k57pn6q, #sedjmvjg: two devices kept the same version of the same page in a conflict
 * copy at about the same time. Copies carrying recorded origins (`copy`: origin fileId + immutable
 * version hash) are matched by those fields and their current hash, never by name or bytes, and
 * ordered by the server's commit sequence (`seq`) rather than client clock stamps. Older copies
 * without recorded origins keep the legacy name/hash/clock rule and log a code.
 *
 * The server-earlier copy stays. When the local copy is later, it goes to Trash and the server's
 * earlier copy comes down. When the local copy is earlier (only possible when it is already on the
 * server with a lower seq), it adopts the later server copy's file id and the round renames that
 * copy to the local name, so the copy the user already has stays.
 */
async function reconcileSentCopies(
  params: LoopParams,
  files: ScannedFile[],
  rows: readonly IndexRow[],
  manifest: Manifest,
  copyOrigins: ReadonlyMap<string, CopyOrigin>,
  legacy: (reason: string) => void,
): Promise<{ files: ScannedFile[]; adopt: Array<{ localPath: string; entry: ManifestEntry }>; localAdopt: Array<{ from: string; to: string; entry: ManifestEntry }>; dropped: string[] }> {
  const remoteCopies = [...manifest.files.values()].filter((entry) => copiedPage(entry.path) !== null || keptCopyOrigin(entry.copy) !== undefined);
  if (remoteCopies.length === 0) return { files, adopt: [], localAdopt: [], dropped: [] };
  const paths = new Set(files.map((file) => file.path));
  const synced = new Set(rows.flatMap((row) => [row.localPath, row.path]));
  const rowById = new Map(rows.map((row) => [row.fileId, row]));
  const rowByPath = new Map<string, IndexRow>();
  for (const row of rows) {
    rowByPath.set(row.localPath, row);
    rowByPath.set(row.path, row);
  }
  const ids = pageIds(rows, manifest);
  const localOrigin = (path: string): CopyOrigin | undefined =>
    keptCopyOrigin(copyOrigins.get(path)) ?? keptCopyOrigin(rowByPath.get(path)?.copy);
  /** A server copy that stays: not deleted here, so it comes down or is here already. */
  const stays = (entry: ManifestEntry): boolean => {
    const row = rowById.get(entry.fileId);
    return !row || paths.has(row.localPath) || paths.has(row.path);
  };
  const kept: ScannedFile[] = [];
  const adopt: Array<{ localPath: string; entry: ManifestEntry }> = [];
  const localAdopt: Array<{ from: string; to: string; entry: ManifestEntry }> = [];
  const dropped: string[] = [];
  for (const file of files) {
    const localCopy = synced.has(file.path) ? undefined : localOrigin(file.path);
    const page = copiedPage(file.path);
    if (synced.has(file.path) || (page === null && localCopy === undefined)) {
      kept.push(file);
      continue;
    }
    const same = remoteCopies.filter((entry) => {
      if (entry.path === file.path || !stays(entry)) return false;
      const remoteCopy = keptCopyOrigin(entry.copy);
      if (localCopy && remoteCopy) {
        return localCopy.of === remoteCopy.of && localCopy.base === remoteCopy.base &&
          file.hash === localCopy.base && entry.hash === remoteCopy.base;
      }
      if (localCopy || remoteCopy) legacy("mixed");
      else legacy("missing");
      const origin = page === null ? null : copyPageId(file.path, ids);
      return origin !== null && entry.hash === file.hash && copyPageId(entry.path, ids) === origin;
    });
    if (same.length === 0) {
      kept.push(file);
      continue;
    }
    // Only if it still holds those bytes: one edited since the scan is a copy of its own, and goes
    // up. Into Trash, so it can be got back like any other removal.
    const now = await readFile(join(params.root, file.path)).catch(() => null);
    if (!now || sha(now) !== same[0]!.hash) {
      kept.push(file);
      continue;
    }
    const localHasMeta = localCopy !== undefined;
    const remoteHasSeq = same.every((entry) => typeof keptCopyOrigin(entry.copy)?.seq === "number");
    const serverOrdered = localHasMeta && remoteHasSeq;
    let earlier: ManifestEntry[];
    let byOrder: (a: ManifestEntry, b: ManifestEntry) => number;
    if (serverOrdered) {
      // Recorded server order; an unsent local copy (no seq) is after every server copy.
      const localSeq = localCopy.seq ?? Number.POSITIVE_INFINITY;
      byOrder = (a, b) => keptCopyOrigin(a.copy)!.seq! - keptCopyOrigin(b.copy)!.seq!;
      earlier = same.filter((entry) => keptCopyOrigin(entry.copy)!.seq! < localSeq).sort(byOrder);
    } else {
      if (localHasMeta || same.some((entry) => keptCopyOrigin(entry.copy) !== undefined)) legacy("no_seq");
      const order = copyOrder(file.path);
      byOrder = (a, b) => copyOrder(a.path).localeCompare(copyOrder(b.path));
      earlier = same.filter((entry) => copyOrder(entry.path) < order).sort(byOrder);
    }
    if (earlier.length > 0) {
      if (serverOrdered) {
        // #sedjmvjg: the server-earlier copy wins. The local identical unsent copy is adopted into
        // that server copy's fileId and path by a local rename: no Trash, no download, no new id.
        const winner = earlier[0]!;
        const winnerRow = rowById.get(winner.fileId);
        if (paths.has(winner.path) || winnerRow) {
          kept.push(file);
          continue;
        }
        localAdopt.push({ from: file.path, to: winner.path, entry: winner });
        params.log?.(`conflict_copy_kept:${logPlace(file.path)}:${logPlace(winner.path)}`);
        kept.push(file);
        continue;
      }
      // Legacy fallback: today's rule (local later goes to Trash, server copy stays).
      const to = `.trash/${bytesToHex(randomBytes(16))}/${file.path}`;
      await params.store.syncTrash({ from: file.path, to, fileId: newFileId(), client: params.author.deviceName, source: "sync" });
      params.log?.(`conflict_copy_dropped:${logPlace(file.path)}:${logPlace(earlier[0]!.path)}:${logPlace(to)}`);
      dropped.push(file.path);
      continue;
    }
    // The local copy is earlier: give it the server copy's file id and rename that copy to the
    // local name (an upload-move below), rather than drop the name the user has.
    const target = [...same].sort(byOrder)[0]!;
    const row = rowById.get(target.fileId);
    if (row && (paths.has(row.localPath) || paths.has(row.path))) {
      kept.push(file);
      continue;
    }
    adopt.push({ localPath: file.path, entry: target });
    params.log?.(`conflict_copy_kept:${logPlace(file.path)}:${logPlace(target.path)}`);
    kept.push(file);
  }
  return { files: kept, adopt, localAdopt, dropped };
}

/** The page a conflict copy at `path` was made of (its folder and file name), or null for any other file. */
function copiedPage(path: string): string | null {
  const slash = path.lastIndexOf("/");
  const copy = gumplyConflictCopyOf(path.slice(slash + 1));
  return copy ? `${path.slice(0, slash + 1)}${copy.originalName}`.normalize("NFC") : null;
}

async function bytesOf(params: LoopParams, file: ScannedFile): Promise<Uint8Array | null> {
  return readScannedBytes(params.root, file, params.readFile);
}

async function readBlob(remote: Remote, vaultId: string, entry: ManifestEntry, keys: ReadonlyMap<number, VaultKey>): Promise<Uint8Array> {
  if (!remote.getBlob) throw new EngineError("no_blob_read");
  const { container, epoch } = await remote.getBlob(vaultId, entry.blobId);
  if (epoch !== entry.epoch) throw new EngineError("unknown_epoch");
  return openBlob({ keysByEpoch: keys, epoch, vaultId, blobId: entry.blobId, container });
}

/** The vault's dot-folder temp area for streaming downloads; never synced (§13.1). */
function tmpDir(root: string): string {
  return join(root, ".gumply", "tmp");
}

/** Remove streaming-download temps left by a crash or a killed previous round. */
async function cleanTemps(root: string): Promise<void> {
  const dir = tmpDir(root);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const name of names) await rm(join(dir, name), { recursive: true, force: true }).catch(() => undefined);
}

function u32(bytes: Uint8Array): number {
  return ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
}

/** Pull exact byte counts out of a response stream without buffering the whole body. */
class ByteSource {
  private queue: Uint8Array[] = [];
  private queued = 0;
  private ended = false;
  private readonly iterator: AsyncIterator<Uint8Array>;

  constructor(stream: AsyncIterable<Uint8Array>) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  private async ensure(count: number): Promise<boolean> {
    while (this.queued < count && !this.ended) {
      const next = await this.iterator.next();
      if (next.done) {
        this.ended = true;
        break;
      }
      const chunk = next.value;
      if (!chunk || chunk.length === 0) continue;
      this.queue.push(chunk);
      this.queued += chunk.length;
    }
    return this.queued >= count;
  }

  async read(count: number): Promise<Uint8Array> {
    if (!(await this.ensure(count))) throw new EngineError("short_body");
    const out = new Uint8Array(count);
    let filled = 0;
    while (filled < count) {
      const head = this.queue[0]!;
      const take = Math.min(head.length, count - filled);
      out.set(head.subarray(0, take), filled);
      filled += take;
      this.queued -= take;
      if (take === head.length) this.queue.shift();
      else this.queue[0] = head.subarray(take);
    }
    return out;
  }

  async assertEnd(): Promise<void> {
    if (this.queued > 0) throw new EngineError("bad_container_trailing");
    if (!this.ended) {
      const next = await this.iterator.next();
      if (!next.done && (next.value?.length ?? 0) > 0) throw new EngineError("bad_container_trailing");
    }
  }
}

/**
 * E9b: stream a downloaded blob's container frame by frame, decrypt each frame
 * and append the plaintext to a temp file. The whole body's keyed blob id
 * (HMAC) is checked before returning; any failure removes the temp.
 */
export async function streamBlobToTemp(
  params: { root: string; vaultId: string; keysByEpoch: ReadonlyMap<number, VaultKey> },
  entry: { blobId: string; epoch: number },
  remote: Remote,
): Promise<{ path: string }> {
  if (!remote.getBlobStream) throw new EngineError("no_blob_read");
  const { stream, epoch } = await remote.getBlobStream(params.vaultId, entry.blobId);
  let tempPath: string | null = null;
  try {
    if (epoch !== entry.epoch) throw new EngineError("unknown_epoch");
    const vaultKey = params.keysByEpoch.get(epoch);
    if (!vaultKey) throw new EngineError("unknown_epoch");
    const dir = tmpDir(params.root);
    await mkdir(dir, { recursive: true });
    tempPath = join(dir, `${bytesToHex(randomBytes(12))}.tmp`);
    const handle = await open(tempPath, "w", 0o600);
    try {
      const source = new ByteSource(stream);
      const version = await source.read(1);
      if (version[0] !== CONTAINER_VERSION) throw new EngineError("bad_container_version");
      const count = u32(await source.read(4));
      if (count === 0) throw new EngineError("bad_container");
      const hasher = await platform().blobIdHasher(vaultKey, params.vaultId);
      for (let index = 0; index < count; index += 1) {
        const length = u32(await source.read(4));
        if (length < 1) throw new EngineError("bad_container");
        const frame = await source.read(length);
        const plaintext = await decryptBlobFrame({
          vaultKey,
          epoch,
          vaultId: params.vaultId,
          blobId: entry.blobId,
          index,
          count,
          frame,
        });
        hasher.update(plaintext);
        await handle.write(plaintext);
      }
      await source.assertEnd();
      if (hasher.digest() !== entry.blobId) throw new EngineError("blob_id_mismatch");
      await handle.sync();
    } finally {
      await handle.close();
    }
    return { path: tempPath };
  } catch (error) {
    if (tempPath) await rm(tempPath, { force: true }).catch(() => undefined);
    stream.destroy?.();
    throw error;
  }
}

/**
 * §8.1 rule 1: the open part group at the tail of a pull. A group is open only
 * when it starts at part 1 within this pull and ends before part n; a run that
 * starts above 1 is a final per-part fallback and is never deferred.
 */
export interface OpenPartGroup {
  device: string;
  firstSeq: number;
  n: number;
  partsSeen: number;
  commits: CommitPlaintext[];
}

export function openPartGroup(commits: readonly CommitPlaintext[], headSeq: number): OpenPartGroup | null {
  if (commits.length === 0) return null;
  const last = commits[commits.length - 1]!;
  const part = last.intent.part;
  if (!part || part[0] >= part[1]) return null;
  const n = part[1];
  const device = last.author.device;
  let index = commits.length - 1;
  let expected = part[0];
  while (index >= 0) {
    const commit = commits[index]!;
    const current = commit.intent.part;
    if (!current || current[0] !== expected || current[1] !== n || commit.author.device !== device) return null;
    if (expected === 1) break;
    expected -= 1;
    index -= 1;
  }
  if (index < 0) return null;
  const partsSeen = commits.length - index;
  return { device, firstSeq: headSeq - partsSeen + 1, n, partsSeen, commits: commits.slice(index) };
}

/** §8.1 rule 2: the group counts as a brake only if §8 would count at least one item. */
function groupCountedItems(
  group: OpenPartGroup,
  localFileIds: readonly string[],
  syncedFiles: number,
  pathOf: (fileId: string) => string | undefined,
): number {
  const round: BrakeRound = {
    intent: "edit",
    commits: group.commits.map((commit) => ({ intent: commit.intent.kind, author: { deviceName: commit.author.deviceName }, changes: commit.changes })),
    localFileIds,
    outgoing: [],
    syncedFiles,
    pathOf,
  };
  return assessRound(round).items.length;
}

async function pull(params: LoopParams, index: LocalIndexData, state: SyncState): Promise<{ manifest: Manifest; commits: CommitPlaintext[]; head: StoredHead | null; longAbsent: boolean }> {
  const after = index.head?.seq ?? 0;
  try {
    const commits: CommitPlaintext[] = [];
    let head = index.head;
    let cursor = after;
    for (;;) {
      const listed = await params.remote.listCommits(params.vaultId, cursor, 500);
      verifyHead(listed.head, index.head);
      for (const item of listed.commits) {
        const frame = base64ToBytes(item.frame);
        const epoch = frameEpoch(frame);
        const vaultKey = params.keysByEpoch.get(epoch);
        if (!vaultKey) throw new EngineError("unknown_epoch");
        const plaintext = await decryptCommit({ vaultKey, vaultId: params.vaultId, epoch, seq: item.seq, frame, plaintext: new Uint8Array() });
        const commit = JSON.parse(utf8Decode(plaintext)) as CommitPlaintext;
        if (commit.v !== 1) throw new EngineError("bad_commit");
        assertCommitRevives(commit);
        await verifyCommit({ seq: item.seq, prev: commit.prev, stored: head });
        commits.push(commit);
        head = { seq: item.seq, frameHash: await frameHash(frame) };
        cursor = item.seq;
      }
      if (cursor >= listed.head || listed.commits.length === 0) break;
    }
    const base: Manifest = manifestBase(index);
    const manifest = foldCommits(base, commits);
    return { manifest, commits, head, longAbsent: false };
  } catch (error) {
    if (!(error instanceof Error && (error as { status?: number }).status === 410)) throw error;
    const latest = await params.remote.latestSnapshot(params.vaultId);
    if (!latest) throw error;
    verifySnapshot(latest.seq, index.head);
    const vaultKey = params.keysByEpoch.get(latest.epoch);
    if (!vaultKey) throw new EngineError("unknown_epoch");
    const plaintext = await decryptSnapshot({
      vaultKey,
      vaultId: params.vaultId,
      epoch: latest.epoch,
      seq: latest.seq,
      container: base64ToBytes(latest.container),
    });
    const snapshot = decodeSnapshot(plaintext);
    const base = manifestFromSnapshot(snapshot);
    // §7.2/M7: the snapshot may be old; pull the commits after it up to the
    // head before building on it.
    let commits: CommitPlaintext[] = [];
    let head: StoredHead | null = snapshot.prev === null ? null : { seq: snapshot.seq, frameHash: snapshot.prev };
    let cursor = snapshot.seq;
    for (;;) {
      const listed = await params.remote.listCommits(params.vaultId, cursor, 500);
      for (const item of listed.commits) {
        const frame = base64ToBytes(item.frame);
        const epoch = frameEpoch(frame);
        const key = params.keysByEpoch.get(epoch);
        if (!key) throw new EngineError("unknown_epoch");
        const plain = await decryptCommit({ vaultKey: key, vaultId: params.vaultId, epoch, seq: item.seq, frame, plaintext: new Uint8Array() });
        const commit = JSON.parse(utf8Decode(plain)) as CommitPlaintext;
        if (commit.v !== 1) throw new EngineError("bad_commit");
        assertCommitRevives(commit);
        if (head) await verifyCommit({ seq: item.seq, prev: commit.prev, stored: head });
        commits.push(commit);
        head = { seq: item.seq, frameHash: await frameHash(frame) };
        cursor = item.seq;
      }
      if (cursor >= listed.head) break;
      if (listed.commits.length === 0) throw new EngineError("pruned_gap");
    }
    return { manifest: foldCommits(base, commits), commits, head, longAbsent: true };
  }
}

/**
 * The server's manifest at the stored head: the index's rows, with the changes
 * a live session made this device put off laid over them. Without those, a put-off
 * change would be forgotten and the page's next upload would replace it.
 */
function manifestBase(index: LocalIndexData): Manifest {
  const files = new Map<string, ManifestEntry>();
  for (const row of index.rows) {
    if (row.base === null) continue;
    files.set(row.fileId, {
      fileId: row.fileId,
      path: row.path,
      kind: row.kind,
      hash: row.base,
      size: 0,
      blobId: row.blobId,
      epoch: row.epoch,
      ...(row.copy ? { copy: row.copy } : {}),
    });
  }
  for (const { fileId, entry } of index.deferred ?? []) {
    if (entry) files.set(fileId, { ...entry });
    else files.delete(fileId);
  }
  return { files, folders: new Set(index.folders ?? []) };
}

/** The note is for a delete that was undone, not a page still in Trash. */
export function cameBackApplies(oldPath: string | undefined, remotePath: string): boolean {
  return oldPath !== undefined && isTrashPath(oldPath) && !isTrashPath(remotePath);
}

/** Optional `revives` on a put: old commits have none; a bad one is malformed. */
export function assertCommitRevives(commit: CommitPlaintext): void {
  for (const change of commit.changes) {
    if (change.op !== "put" || change.revives === undefined) continue;
    if (typeof change.revives !== "string" || change.revives === change.fileId) throw new EngineError("bad_commit");
  }
}

/** Trigger sources: app start, WS, local watcher (debounced) and a poll fallback. */
export class VaultTriggers {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly loop: Pick<VaultSync, "run">,
    private readonly options: { debounceMs?: number; pollMs?: number; onError?: (error: unknown) => void } = {},
  ) {}

  /** A `vault.updated` WS event, a local watcher change, or app start. */
  notify(_source: "ws" | "watch" | "start" | "poll" = "start"): void {
    const delay = this.options.debounceMs ?? 250;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      const run = this.last.then(() => this.loop.run());
      this.last = run.catch((error: unknown) => this.options.onError?.(error));
    }, delay);
    this.timer.unref?.();
  }

  start(): void {
    this.notify("start");
    const pollMs = this.options.pollMs ?? 60_000;
    this.poll = setInterval(() => this.notify("poll"), pollMs);
    this.poll.unref?.();
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.poll !== null) clearInterval(this.poll);
    this.poll = null;
  }
}

/** Read the remote manifest (snapshot + log) for E10b linking. */
export async function fetchRemoteManifest(params: LoopParams): Promise<{ manifest: Manifest; head: StoredHead | null; longAbsent: boolean }> {
  const index = emptyIndex();
  const state = emptyState();
  return pull(params, index, state);
}

export class VaultSync {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly params: LoopParams) {}

  /** Any trigger goes through one per-vault queue; never two rounds at once. */
  run(): Promise<RoundOutcome> {
    const run = this.chain.then(() => this.round());
    this.chain = run.catch(() => undefined);
    return run;
  }

  async continuePending(): Promise<RoundOutcome> {
    const state = await loadState(this.params.bindingDir);
    if (state.status !== "pending") return this.run();
    return this.execute(state.pending);
  }

  async stop(): Promise<void> {
    await saveState(this.params.bindingDir, { ...(await loadState(this.params.bindingDir)), ...stopRound() } as SyncState);
  }

  async resume(): Promise<void> {
    await saveState(this.params.bindingDir, { ...(await loadState(this.params.bindingDir)), ...resume() } as SyncState);
  }

  private async round(): Promise<RoundOutcome> {
    const state = await loadState(this.params.bindingDir);
    if (state.status === "paused") return { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], uploaded: 0, seq: (await loadIndex(indexFile(this.params.bindingDir))).head?.seq ?? 0, longAbsent: false, paused: true, drained: false, changed: [] };
    if (state.status === "pending") return { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: [], uploaded: 0, seq: (await loadIndex(indexFile(this.params.bindingDir))).head?.seq ?? 0, longAbsent: false, pending: state.pending, paused: false, drained: false, changed: [] };
    return this.execute();
  }

  private async execute(pending?: PendingBrakeRound): Promise<RoundOutcome> {
    const params = this.params;
    const now = params.now ?? (() => new Date());
    // A1: another person's versions read "<device> (<person>)"; own unchanged.
    const formatDevice = (account: string, deviceName: string): string =>
      formatDeviceLabel(account, deviceName, params.author.account, params.personNameFor);
    const adopts = await checkFolder(params);
    await cleanTemps(params.root);
    let index = await loadIndex(indexFile(params.bindingDir));
    let state = await loadState(params.bindingDir);
    const readOnly = params.role === "read";
    if (readOnly && !state.reader) {
      state = { ...state, reader: true };
      await saveState(params.bindingDir, state);
    }
    // A commit left from then would go out before anything below is decided.
    if (state.reader) await clearOutbox(outboxFile(params.bindingDir));
    const pulled = await pull(params, index, state);
    const baseHeadSeq = index.head?.seq ?? 0;
    if (pulled.head) index = setHead(index, pulled.head);
    const manifest = pulled.manifest;
    const revives = new Map<string, { oldId: string; device: string; account: string }>();
    for (const commit of pulled.commits) {
      for (const change of commit.changes) {
        if (change.op === "put" && typeof change.revives === "string") {
          revives.set(change.fileId, { oldId: change.revives, device: commit.author.deviceName, account: commit.author.account });
        }
      }
    }
    // Read before the scan too: a page released while this round runs may have been
    // scanned before its session's last save, so it waits for the next round.
    const excludedPaths = new Set(params.excludePaths?.() ?? []);
    const cache = new Map<string, ScanCacheEntry>();
    for (const row of index.rows) {
      if (row.scanHash !== undefined && row.scanMtimeMs !== undefined && row.scanCtimeMs !== undefined && row.scanIno !== undefined && row.scanSize !== undefined && row.scanAt !== undefined) {
        cache.set(row.localPath, { size: row.scanSize, mtimeMs: row.scanMtimeMs, ctimeMs: row.scanCtimeMs, ino: row.scanIno, hash: row.scanHash, scanAt: row.scanAt });
      }
    }
    // #rf6fcmj9: the store's renames before the scan; one made while it runs is for the next round.
    const storeMoves = params.store.syncStoreMoves?.() ?? new Map<string, string>();
    const scan = await scanVault(params.root, cache, Date.now(), params.readFile);
    const copyHandoff = await loadConflictOrigins(params.bindingDir);
    if (copyHandoff.problem) params.log?.(`conflict_origins_unreadable:${copyHandoff.problem}`);
    const copyOrigins = copyHandoff.entries;
    const legacyLogged = new Set<string>();
    const legacy = (reason: string) => {
      if (legacyLogged.has(reason)) return;
      legacyLogged.add(reason);
      params.log?.(`conflict_copy_legacy:${reason}`);
    };
    const { files: scannedFiles, adopt, localAdopt, dropped: droppedCopies } = await reconcileSentCopies(params, scan.files, index.rows, manifest, copyOrigins, legacy);
    const adoptedFrom = new Set<string>();
    const failedAdopt = new Set<string>();
    const failedAdoptIds = new Set<string>();
    for (const { from, to, entry } of localAdopt) {
      try {
        await params.store.syncMove(from, to, "rename");
      } catch (error) {
        // Leave the copy where it is and out of this round's decisions; a later round retries.
        failedAdopt.add(from);
        failedAdoptIds.add(entry.fileId);
        params.log?.(`conflict_copy_adopt_failed:${errorCode(error)}`);
        continue;
      }
      adoptedFrom.add(from);
      const copy = keptCopyOrigin(entry.copy);
      index = upsertRow(index, {
        fileId: entry.fileId,
        path: entry.path,
        localPath: to,
        kind: entry.kind,
        base: entry.hash,
        blobId: entry.blobId,
        epoch: entry.epoch,
        ...(copy ? { copy } : {}),
      });
    }
    const movedPaths = new Map(localAdopt.filter((item) => adoptedFrom.has(item.from)).map((item) => [item.from, item.to]));
    const scanned = scannedFiles
      .filter((file) => !failedAdopt.has(file.path))
      .map((file) => {
        const to = movedPaths.get(file.path);
        return to ? { ...file, path: to } : file;
      });
    for (const { localPath, entry } of adopt) {
      if (index.rows.some((row) => row.fileId === entry.fileId)) continue;
      const copy = keptCopyOrigin(entry.copy) ?? localOriginFor(copyOrigins, localPath);
      index = upsertRow(index, {
        fileId: entry.fileId,
        path: entry.path,
        localPath,
        kind: entry.kind,
        base: entry.hash,
        blobId: entry.blobId,
        epoch: entry.epoch,
        ...(copy ? { copy } : {}),
      });
    }
    if (adopts) {
      if (!indexFitsFolder(index.rows, scanned)) await assertFolder(params.root, null);
      // A folder we can't write to syncs as before and takes its id another time.
      await adoptFolder(params).catch(() => undefined);
    }
    const scannedByPath = new Map(scanned.map((file) => [file.path, file]));
    const used = new Set<string>();
    const localById = new Map<string, { file: ScannedFile; row?: IndexRow }>();
    const rowById = new Map(index.rows.map((row) => [row.fileId, row]));
    for (const row of index.rows) {
      const file = scannedByPath.get(row.localPath) ?? scannedByPath.get(row.path);
      if (file && !used.has(file.path)) {
        used.add(file.path);
        localById.set(row.fileId, { file, row });
      }
    }
    // #rf6fcmj9: a rename through the store changes the bytes too (the title is in the frontmatter), so
    // the store says where its file went. Only a hint: the old name's row must have no file (above) and
    // the new name a file no row claims; otherwise the round pairs as below (a new id, the old to Trash).
    /** The hints this round used, by old path: the file id each one gave its new name. */
    const movedByStore = new Map<string, string>();
    for (const [from, to] of storeMoves) {
      const file = scannedByPath.get(to);
      const row = index.rows.find((item) => item.localPath === from && !localById.has(item.fileId));
      if (!file || !row || used.has(to)) continue;
      used.add(to);
      localById.set(row.fileId, { file, row });
      movedByStore.set(from, row.fileId);
    }
    // A file that isn't synced yet keeps the id it had in the review, so Continue
    // recognises it. A file added or renamed since then is new and asks again.
    const reviewedIds = new Map((pending?.round.outgoing ?? []).filter((item) => !rowById.has(item.fileId) && !manifest.files.has(item.fileId)).map((item) => [item.path, item.fileId]));
    for (const file of scanned) {
      if (used.has(file.path)) continue;
      // A remote file at the same path with the same bytes is the same file:
      // adopt its id (initial linking, and a rename on the other device).
      const remote = [...manifest.files.values()].find((entry) => entry.path === file.path && !localById.has(entry.fileId));
      // Two devices naming the vault for the first time name one file, too.
      if (remote && (remote.hash === file.hash || file.path === VAULT_NAME_PATH)) {
        localById.set(remote.fileId, { file });
        continue;
      }
      // A rename keeps the bytes: match an unmoved row with the same hash. Never a file this version
      // doesn't sync: it is never here, so a new file with its bytes isn't it (#ygwdqiwm).
      const match = index.rows.find((row) => !localById.has(row.fileId) && row.base === file.hash && isSyncedPath(row.path));
      if (match) localById.set(match.fileId, { file, row: match });
      else localById.set(reviewedIds.get(file.path) ?? newFileId(), { file });
    }

    // §8.1: defer the brake while a pull ends in an open part group that holds
    // items §8 counts. Nothing is applied or uploaded and the head is not saved,
    // so the next pull sees the whole group and brakes once with its full count.
    if (!pulled.longAbsent) {
      const group = openPartGroup(pulled.commits, pulled.head?.seq ?? baseHeadSeq);
      const counted = group
        ? groupCountedItems(group, [...localById.keys()], Math.max(manifest.files.size, scanned.length), (fileId) => rowById.get(fileId)?.path ?? manifest.files.get(fileId)?.path)
        : 0;
      if (group && counted > 0) {
        const at = now();
        const previous = state.waiting;
        const same = !!previous && previous.device === group.device && previous.firstSeq === group.firstSeq && previous.n === group.n;
        const firstSeenAt = same ? previous!.firstSeenAt : at.toISOString();
        const lastPartAt = same && group.partsSeen > previous!.partsSeen ? at.toISOString() : same ? previous!.lastPartAt : at.toISOString();
        const idleAt = Date.parse(lastPartAt) + PART_WAIT_IDLE_MS;
        const capAt = Date.parse(firstSeenAt) + PART_WAIT_CAP_MS;
        if (at.getTime() < idleAt && at.getTime() < capAt) {
          const waiting: WaitingState = { device: group.device, firstSeq: group.firstSeq, n: group.n, partsSeen: group.partsSeen, firstSeenAt, lastPartAt };
          // A Continue can end in a wait; drop the pending brake it carried so
          // state.json is wholly running (the next round re-brakes in full).
          state = { ...state, status: "running", waiting } as SyncState;
          delete (state as { pending?: unknown }).pending;
          await saveState(params.bindingDir, state);
          return { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: scan.tooLarge, uploaded: 0, seq: baseHeadSeq, longAbsent: false, paused: false, drained: false, changed: [], waiting, retryAt: new Date(Math.min(idleAt, capAt)).toISOString() };
        }
      }
    }
    const ids = new Set<string>([...index.rows.map((row) => row.fileId), ...manifest.files.keys(), ...localById.keys()]);
    // A failed local adopt leaves its winner copy untouched this round; the next round retries.
    for (const id of failedAdoptIds) ids.delete(id);
    // §6.1: a server file outside this version's list (a newer version's settings file) is never
    // scanned here, so it would look deleted. It is neither written nor sent: the index only keeps
    // what the server has for it, so that snapshots and later rounds still know it (#ygwdqiwm).
    for (const id of ids) {
      const remote = manifest.files.get(id);
      const path = remote?.path ?? rowById.get(id)?.path;
      if (path === undefined || localById.has(id)) continue;
      if (isSyncedPath(path)) {
        // Moved to a path this version syncs: it was never here, so it comes as a new file.
        const row = rowById.get(id);
        if (row && !isSyncedPath(row.path)) {
          rowById.delete(id);
          index = removeRow(index, id);
        }
        continue;
      }
      ids.delete(id);
      const remoteCopy = remote ? keptCopyOrigin(remote.copy) : undefined;
      index = remote
        ? upsertRow(index, { fileId: id, path: remote.path, localPath: remote.path, kind: remote.kind, base: remote.hash, blobId: remote.blobId, epoch: remote.epoch, ...(remoteCopy ? { copy: remoteCopy } : {}) })
        : removeRow(index, id);
    }
    const decisions = new Map<string, ReturnType<typeof decide>>();
    const deviceById = new Map<string, string>();
    const accountById = new Map<string, string>();
    const putOff = new Map((index.deferred ?? []).map((item) => [item.fileId, item]));
    for (const item of putOff.values()) {
      if (item.device !== undefined) deviceById.set(item.fileId, item.device);
      if (item.account !== undefined) accountById.set(item.fileId, item.account);
    }
    for (const commit of pulled.commits) for (const change of commit.changes) {
      if (!("fileId" in change)) continue;
      deviceById.set(change.fileId, commit.author.deviceName);
      accountById.set(change.fileId, commit.author.account);
    }
    const port = createVaultStoreSyncPort(params.store);
    /** Every conflict copy here or on the server, by the page version it holds (#md2pi5xe). One deleted here doesn't count. */
    const pageIdMap = pageIds(index.rows, manifest);
    const rowCopyByPath = new Map<string, CopyOrigin>();
    for (const row of index.rows) {
      const copy = keptCopyOrigin(row.copy);
      if (!copy) continue;
      rowCopyByPath.set(row.localPath, copy);
      rowCopyByPath.set(row.path, copy);
    }
    const knownCopies: ReadonlyArray<{ path: string; hash: string; pageId: string | null; copy?: CopyOrigin }> = [
      ...scanned.map((file) => ({
        path: file.path,
        hash: file.hash,
        pageId: copyPageId(file.path, pageIdMap),
        ...(keptCopyOrigin(copyOrigins.get(file.path) ?? rowCopyByPath.get(file.path)) ? { copy: keptCopyOrigin(copyOrigins.get(file.path) ?? rowCopyByPath.get(file.path))! } : {}),
      })),
      ...[...manifest.files.values()].filter((entry) => {
        const row = rowById.get(entry.fileId);
        return !row || scannedByPath.has(row.localPath) || scannedByPath.has(row.path);
      }).map((entry) => ({ path: entry.path, hash: entry.hash, pageId: copyPageId(entry.path, pageIdMap), ...(keptCopyOrigin(entry.copy) ? { copy: keptCopyOrigin(entry.copy)! } : {}) })),
    ].filter((file) => copiedPage(file.path) !== null || file.copy !== undefined);
    const freeCopyPath = async (path: string): Promise<string> => {
      const taken: string[] = [];
      let copyPath = conflictCopyName(path, params.author.deviceName, now(), taken);
      while (await port.exists(copyPath)) {
        taken.push(copyPath.slice(copyPath.lastIndexOf("/") + 1));
        copyPath = conflictCopyName(path, params.author.deviceName, now(), taken);
      }
      return copyPath;
    };
    const fold = (path: string) => path.normalize("NFC").toLowerCase();
    // §6.3: a new remote file at the local spelling is a name clash; the local
    // file is renamed first (after the brake), then R downloads at its path.
    const clashMoves: Array<{ localId: string; localEntry: { file: ScannedFile; row?: IndexRow }; copyPath: string }> = [];
    for (const remote of manifest.files.values()) {
      if (rowById.has(remote.fileId) || localById.has(remote.fileId)) continue;
      const localHit = [...localById].find(([id, entry]) =>
        !rowById.has(id) && fold(entry.file.path) === fold(remote.path) && entry.file.hash !== remote.hash,
      );
      if (!localHit) continue;
      const [localId, localEntry] = localHit;
      clashMoves.push({ localId, localEntry, copyPath: await freeCopyPath(localEntry.file.path) });
    }
    const candidates: HoldCandidate[] = [];
    const decideFor = (id: string) => {
      const row = rowById.get(id);
      const local = localById.get(id);
      const remote = manifest.files.get(id);
      const base: BaseVersion | null = row && row.base !== null ? { hash: row.base, path: row.path } : null;
      const localVersion: LocalVersion | null = local ? { hash: local.file.hash, path: local.file.path, kind: local.file.kind } : null;
      const longAbsent = pulled.longAbsent || putOff.get(id)?.longAbsent === true;
      const decided = decide({ fileId: id, base, local: localVersion, remote: remote ?? null, longAbsent });
      return { row, local, remote, base, localVersion, longAbsent, decided };
    };
    if (!readOnly && (state.reader || state.heldBack)) {
      for (const id of ids) {
        const { row, local, decided } = decideFor(id);
        const path = local?.file.path ?? row?.localPath;
        if (path === undefined || !decided.some((action) => SENDS_LOCAL.has(action.action))) continue;
        if (neverSent(local?.file.kind, decided)) continue;
        const action = !local || (row && isTrashPath(path)) ? "delete" : decided.some((item) => item.action === "upload-move") ? "move" : "upload";
        candidates.push({ id, path, hash: local?.file.hash ?? null, action, fresh: !row });
      }
      for (const folder of scan.folders) {
        if (!(index.folders ?? []).includes(folder) && !manifest.folders.has(folder)) candidates.push({ id: `${folder}/`, path: `${folder}/`, hash: "", action: "upload", fresh: true });
      }
    }
    const present = new Map([...scanned.map((file) => [file.path, file.hash] as const), ...[...scan.folders].map((folder) => [`${folder}/`, ""] as const)]);
    // A reader sends nothing, so nothing is decided anew. What was held stays so, with the other side's changes put off.
    const heldBack = readOnly
      ? { ids: new Set((state.heldBack ?? []).flatMap((file) => file.id ?? [])), files: [...(state.heldBack ?? [])] }
      : holdBack(state.heldBack ?? [], candidates, present, state.reader === true);
    const staysLocal = (id: string): boolean => readOnly || heldBack.ids.has(id);
    /** Saved before each step that gives a held file or its copy a path: a round that fails later must not forget it. */
    const saveHeldBack = async (more: readonly HeldFile[] = []): Promise<void> => {
      const files = [...heldBack.files, ...more];
      if (JSON.stringify(files) === JSON.stringify(state.heldBack ?? [])) return;
      state = { ...state, heldBack: files };
      await saveState(params.bindingDir, state);
    };
    /** Removes a local copy of another person's version, unless it was changed here. */
    const removeCopy = async (copy: HeldFile): Promise<void> => {
      const file = scannedByPath.get(copy.path);
      if (!file || file.hash !== copy.hash || sha(await readFile(join(params.root, copy.path)).catch(() => new Uint8Array())) !== copy.hash) return;
      await port.remove(copy.path);
      heldBack.files.splice(heldBack.files.indexOf(copy), 1);
    };
    /**
     * Held pages that someone else changed too. Their change is put off as for a
     * live page, so that Upload merges with it. Meanwhile a copy of it is here.
     */
    const apart = new Set<string>();
    /**
     * #5vjgzpbb: a read member's page that H2 sends to a copy. If its file is the synced version
     * but for its own `updated:` stamp (an old live save), the remote is taken instead (below).
     */
    const readerDrift = new Set<string>();
    /** Changed here, not sent, and renamed by someone else: it takes that name once it is sent (#be38en24). */
    const renamedThere = new Set<string>();
    for (const id of ids) {
      const { row, local, remote, base, localVersion, longAbsent, decided } = decideFor(id);
      // §7.2: a long-absent device that cannot prove B is an ancestor of R
      // always makes a conflict copy when L differs from B.
      if (remote?.path === VAULT_NAME_PATH && local) {
        // One name, never a copy file: the newer rename wins (below), and the other goes to `.gumply/conflicts/`.
        decisions.set(id, decide({ fileId: id, base, local: localVersion, remote }).map((item) =>
          item.action === "merge" || item.action === "conflict-copy" ? { action: staysLocal(id) ? "remote-wins-keep-local" : "merge", remote } : item));
      } else if (longAbsent && row && row.base !== null && local && remote && local.file.hash !== row.base && local.file.hash !== remote.hash) {
        decisions.set(id, [{ action: "conflict-copy", remote }]);
      } else if (heldBack.ids.has(id) && remote?.kind === "settings" && decided.some((item) => item.action === "merge")) {
        decisions.set(id, [{ action: "remote-wins-keep-local", remote }]);
      } else if (staysLocal(id) && row && row.base !== null && local && remote && local.file.hash !== row.base && remote.hash !== row.base) {
        // H2: a read member never overwrites; a remote change to a locally
        // edited path arrives as a conflict copy.
        decisions.set(id, [{ action: "conflict-copy", remote }]);
        if (readOnly && remote.kind === "page" && local.file.kind === "page") readerDrift.add(id);
      } else {
        decisions.set(id, decided);
      }
      if (heldBack.ids.has(id) && row && row.base !== null && decisions.get(id)!.some((item) => item.action === "conflict-copy")) apart.add(id);
      if (staysLocal(id) && row && row.base !== null && remote && !samePath(row.path, remote.path) && decisions.get(id)!.some((item) => item.action === "upload" || item.action === "upload-delete")) renamedThere.add(id);
    }

    // L-W1-6: the live page is written by the session's autosave and committed at its end;
    // a round must neither upload nor overwrite it while a session holds it. A file that
    // the server puts at a held page's path waits too: writing it would replace the page.
    const held = new Set<string>();
    /** Already applied or queued by this round: too late to put off. */
    const handled = new Set<string>();
    const holdLivePages = (): void => {
      const heldPaths = new Set<string>();
      for (const id of decisions.keys()) {
        // Both names of a page renamed here since the last round.
        const paths = [localById.get(id)?.file.path, rowById.get(id)?.path].filter((path) => path !== undefined);
        if (handled.has(id) || !paths.some((path) => excludedPaths.has(path))) continue;
        held.add(id);
        for (const path of paths) heldPaths.add(fold(path));
      }
      for (const id of decisions.keys()) {
        const target = manifest.files.get(id)?.path;
        if (target && !handled.has(id) && heldPaths.has(fold(target))) held.add(id);
      }
    };
    /** Sessions start while a round runs: each file is checked just before it's touched. */
    const holdNewLivePages = (): void => {
      const known = excludedPaths.size;
      for (const path of params.excludePaths?.() ?? []) excludedPaths.add(path);
      if (excludedPaths.size > known) holdLivePages();
    };
    for (const path of params.excludePaths?.() ?? []) excludedPaths.add(path);
    if (excludedPaths.size > 0) holdLivePages();

    // #kzkvfbg7: a held page's move goes out and comes in while live; its text still waits for the session's end.
    const byStore = new Set(movedByStore.values());
    /**
     * Moved here by the store (Gumply's rename, #rf6fcmj9) with no change from the server: the move goes
     * out now, with the new properties. Another app's rename of a live page waits, as before.
     */
    const liveSends = new Set<string>();
    /** Moved by another device: the session and the file take the new name now. */
    const liveFollows = new Map<string, { from: string; to: string }>();
    const livePutOff = new Map<string, number>();
    for (const id of held) {
      const row = rowById.get(id);
      const local = localById.get(id)?.file;
      const remote = manifest.files.get(id);
      if (!row || row.base === null || !local || !remote) continue;
      if (samePath(remote.path, row.path)) {
        if (byStore.has(id) && remote.hash === row.base && !staysLocal(id)) liveSends.add(id);
        continue;
      }
      if (!params.liveMove) continue;
      const reason = isTrashPath(remote.path) ? "trash"
        : staysLocal(id) ? "reader"
        : !samePath(local.path, row.path) ? "renamed_here"
        : scanned.some((file) => file !== local && fold(file.path) === fold(remote.path)) || (await port.exists(remote.path)) ? "path_taken"
        : null;
      if (reason) livePutOff.set(reason, (livePutOff.get(reason) ?? 0) + 1);
      else liveFollows.set(id, { from: local.path, to: remote.path });
    }

    // §8: this device's side of the round. What other devices sent never changes it.
    const firstUpload = index.rows.length === 0 && pulled.head === null && pulled.commits.length === 0;
    // A device pulls its own `initial` commit only when its first upload or link
    // was cut off part way. The new files still to send belong to that upload.
    const resumesUpload = pulled.commits.some((commit) => commit.intent.kind === "initial" && commit.author.account === params.author.account && commit.author.device === params.author.device);
    // The brake runs before anything is applied or uploaded (§8).
    {
      // A move applied now counts now (its text, if put off, counts again when it's applied).
      const putOffNow = new Set([...held, ...apart, ...renamedThere].filter((id) => !liveFollows.has(id)));
      const brakeOutgoing: OutgoingChange[] = [];
      for (const id of liveSends) brakeOutgoing.push({ fileId: id, path: localById.get(id)!.file.path, action: "move", byGumply: true, device: params.author.deviceName });
      for (const [id, actions] of decisions) {
        // Only what this round would send: a reader sends nothing.
        if (held.has(id) || staysLocal(id)) continue;
        const local = localById.get(id)?.file;
        if (neverSent(local?.kind, actions)) continue;
        for (const action of actions) {
          if (action.action === "upload") {
            brakeOutgoing.push({
              fileId: id,
              path: local?.path ?? action.path ?? "",
              action: "replace",
              byGumply: (resumesUpload && !rowById.has(id) && !manifest.files.has(id)) || (local ? await isGumplyLocal(params, local, "replace") : false),
              device: params.author.deviceName,
            });
          } else if (action.action === "upload-move") {
            brakeOutgoing.push({ fileId: id, path: action.path, action: action.path.startsWith(".trash/") ? "delete" : "move", byGumply: local ? await isGumplyLocal(params, local, "move") : true, device: params.author.deviceName });
          } else if (action.action === "upload-delete") {
            brakeOutgoing.push({ fileId: id, path: action.base.path, action: "delete", byGumply: true, device: params.author.deviceName });
          } else if (action.action === "upload-remove") {
            brakeOutgoing.push({ fileId: id, path: rowById.get(id)?.path ?? "", action: "remove", byGumply: true, device: params.author.deviceName });
          } else if (action.action === "keep-local-new-id" || action.action === "conflict-copy") {
            if (local) brakeOutgoing.push({ fileId: id, path: local.path, action: "replace", byGumply: await isGumplyLocal(params, local, "replace"), device: params.author.deviceName });
          }
        }
      }
      const brakeRound: BrakeRound = {
        intent: firstUpload ? "initial" : "edit",
        // A held page's change counts in the round that handles it, not in this one.
        commits: [...releasedCommits(putOff, putOffNow, pulled.commits, manifest, rowById, (item) => formatDevice(item.account ?? params.author.account, item.device ?? "remote")), ...pulled.commits.map((commit) => ({
          intent: commit.intent.kind,
          author: { deviceName: formatDevice(commit.author.account, commit.author.deviceName) },
          changes: commit.changes
            .filter((change) => !("fileId" in change) || !putOffNow.has(change.fileId))
            .filter((change) => !isOwnLinkUpload(params, commit.author, change))
            .map((change) => ({ ...change, device: formatDevice(commit.author.account, commit.author.deviceName) })),
        }))],
        localFileIds: [...localById.keys()],
        outgoing: brakeOutgoing,
        syncedFiles: Math.max(manifest.files.size, scanned.length),
        pathOf: (id) => rowById.get(id)?.path ?? manifest.files.get(id)?.path,
      };
      const assessment = assessRound(brakeRound);
      const key = (item: { fileId: string; action: string }) => `${item.fileId}\u0000${item.action}`;
      const unreviewed = pending
        ? assessment.items.some((item) => !new Set(pending.items.map(key)).has(key(item)))
        : assessment.trips;
      if (unreviewed) {
        await saveHeldBack();
        state = { ...state, ...(pendingState(brakeRound, assessment) as SyncState) };
        await saveState(params.bindingDir, state);
        return { applied: 0, notes: [], conflictCopies: [], backups: [], tooLarge: scan.tooLarge, uploaded: 0, seq: pulled.head?.seq ?? 0, longAbsent: pulled.longAbsent, pending: (state as { pending?: never }).pending, paused: false, drained: false, changed: [] };
      }
    }

    // §6.1: empty plain folders (dir/rmdir); a folder with files is implied.
    const baseFolders = new Set(index.folders ?? []);
    const remoteFolders = manifest.folders;
    const mkdirs: string[] = [];
    const rmdirs: string[] = [];
    const folderChanges: Change[] = [];
    const exists = async (path: string) => stat(join(params.root, path)).then(() => true, () => false);
    for (const folder of baseFolders) {
      if (scan.folders.has(folder)) {
        if (!remoteFolders.has(folder)) rmdirs.push(folder);
      } else if (await exists(folder)) {
        // The folder gained files: it is implied by them now, so the empty
        // folder entry goes away and it can never become an outgoing rmdir
        // for a folder that once had files.
        if (remoteFolders.has(folder) && !state.reader) folderChanges.push({ op: "rmdir", path: folder });
        baseFolders.delete(folder);
      } else if (remoteFolders.has(folder)) {
        // The local empty folder is already gone: upload the rmdir, do not
        // try to remove a directory that is not there. A reader's deletion
        // isn't sent: the folder comes back below.
        if (state.reader) baseFolders.delete(folder);
        else folderChanges.push({ op: "rmdir", path: folder });
      }
    }
    for (const folder of remoteFolders) {
      if (baseFolders.has(folder) || scan.folders.has(folder)) continue;
      if (!(await exists(folder))) mkdirs.push(folder);
    }
    for (const folder of scan.folders) {
      if (!baseFolders.has(folder) && !remoteFolders.has(folder) && !staysLocal(`${folder}/`)) folderChanges.push({ op: "dir", path: folder });
    }
    for (const path of mkdirs) {
      await port.mkdir(path);
      baseFolders.add(path);
    }
    for (const path of rmdirs) {
      try {
        await port.rmdir(path);
        baseFolders.delete(path);
      } catch (error) {
        // A file appeared after the scan: the folder is implied by its files.
        if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
      }
    }
    index = { ...index, folders: [...baseFolders].sort() };

    /** The file takes the name the other side gave it before its new text is written or sent (#be38en24). */
    const follows = (id: string): string | null => {
      const row = rowById.get(id);
      const local = localById.get(id)?.file;
      const remote = manifest.files.get(id);
      if (!row || row.base === null || !local || !remote || heldBack.ids.has(id)) return null;
      if (samePath(row.path, remote.path) || samePath(local.path, remote.path) || isTrashPath(local.path) || isTrashPath(remote.path)) return null;
      return decisions.get(id)?.some((item) => ["fast-forward", "merge", "conflict-copy", "remote-wins-keep-local", "upload"].includes(item.action)) ? remote.path : null;
    };
    /** Every path this round puts a file at, unless that file is there already. */
    const arrivesAt = (id: string): string | null => {
      const remote = manifest.files.get(id);
      if (!remote || held.has(id) || apart.has(id) || isTrashPath(remote.path)) return null;
      const arrives = decisions.get(id)?.some((item) => ["download", "restore-remote", "apply-move", "move-to-remote"].includes(item.action));
      return arrives ? remote.path : follows(id);
    };
    const leaves = (id: string): boolean => follows(id) !== null || Boolean(decisions.get(id)?.some((item) => ["apply-move", "move-to-remote", "apply-delete"].includes(item.action)));
    // §6.3 also holds for a synced file: whatever else is at a path that a file arrives at steps aside first.
    const order = new Map([...decisions.keys()].map((id, at) => [id, at]));
    const idsAt = new Map<string, string[]>();
    for (const [id, entry] of localById) idsAt.set(fold(entry.file.path), [...(idsAt.get(fold(entry.file.path)) ?? []), id]);
    for (const [id, at] of order) {
      const target = arrivesAt(id);
      if (target === null) continue;
      for (const otherId of idsAt.get(fold(target)) ?? []) {
        // Two new files are handled above, and a file that leaves before this one arrives needs no other name.
        if (otherId === id || (!rowById.has(id) && !rowById.has(otherId)) || (leaves(otherId) && order.get(otherId)! < at)) continue;
        const localEntry = localById.get(otherId)!;
        clashMoves.push({ localId: otherId, localEntry, copyPath: await freeCopyPath(localEntry.file.path) });
      }
    }
    // A round that fails after a rename must still know the file: its bytes may be new to the index.
    let found = await loadIndex(indexFile(params.bindingDir));
    /**
     * Renames a file here and returns where it went. Something sync doesn't know may sit at the name
     * (a live page or a file made since the scan): it stays, and this file takes a copy name (#be38en24).
     */
    const renameHere = async (id: string, wanted: string): Promise<string> => {
      const entry = localById.get(id)!;
      const from = entry.file.path;
      let to = wanted;
      for (;;) {
        try {
          await port.move(from, to, from.slice(0, from.lastIndexOf("/") + 1) === to.slice(0, to.lastIndexOf("/") + 1) ? "rename" : "move");
          break;
        } catch (error) {
          if ((error as { code?: string }).code !== "EEXIST") throw error;
          to = await freeCopyPath(wanted);
        }
      }
      entry.file = { ...entry.file, path: to };
      const row = rowById.get(id);
      if (!row) return to;
      rowById.set(id, { ...row, localPath: to });
      index = upsertRow(index, { ...index.rows.find((item) => item.fileId === id)!, localPath: to });
      found = upsertRow(found, { ...found.rows.find((item) => item.fileId === id)!, localPath: to });
      await saveIndex(indexFile(params.bindingDir), found);
      return to;
    };
    // §8: nothing of a tripped round is applied, so the local renames happen
    // only now, after the brake check and before any write.
    const heldMoves = clashMoves.filter((move) => !held.has(move.localId) && heldBack.ids.has(move.localId));
    // Both paths: the rename itself may fail, too.
    await saveHeldBack(heldMoves.flatMap((move) => heldBack.files.filter((file) => file.path === move.localEntry.file.path).map((file) => ({ ...file, path: move.copyPath }))));
    for (const move of clashMoves) {
      if (held.has(move.localId)) continue;
      const from = move.localEntry.file.path;
      const to = await renameHere(move.localId, move.copyPath);
      for (const file of heldBack.files) if (heldBack.ids.has(move.localId) && file.path === from) file.path = to;
    }

    const baseCache = new BaseCache(join(params.bindingDir, "base"));
    /** #952e56mm: counted, then logged once at the end of the round (§1.2), codes only (§1.3). */
    const count = (counts: Map<string, number>, key: string): void => void counts.set(key, (counts.get(key) ?? 0) + 1);
    const baseFetchFailed = new Map<string, number>();
    const merges = new Map<string, number>();
    /** A blob that couldn't be read for a file: its id and the error's code; the round then stops. */
    const downloadFailed = (id: string, error: unknown): void => params.log?.(`download_failed:${id}:${errorCode(error)}`);
    const recoverBytes = async (row: IndexRow | undefined): Promise<Uint8Array | null> => {
      let bytes = row?.base ? await baseCache.get(row.base) : null;
      if (!bytes && row?.blobId && params.remote.getBlob) {
        try {
          const blob = await params.remote.getBlob(params.vaultId, row.blobId);
          bytes = await openBlob({
            keysByEpoch: params.keysByEpoch,
            epoch: blob.epoch,
            vaultId: params.vaultId,
            blobId: row.blobId,
            container: blob.container,
          });
        } catch (error) {
          count(baseFetchFailed, errorCode(error));
          bytes = null;
        }
      }
      return bytes;
    };
    const outgoing: Array<{ change: Change; bytes?: Uint8Array; base: string | null; row?: IndexRow; file?: ScannedFile; byGumply: boolean }> = [];
    const notes: SyncNote[] = [];
    const moveSourceFolders = new Set<string>();
    const conflictCopies: string[] = [];
    const backups: string[] = [];
    const mergedById = new Map<string, Uint8Array>();
    /** #5vjgzpbb: reader pages whose stale own stamp gave way to the remote this round. */
    const healed = new Set<string>();
    const healFailed = new Map<string, number>();
    /** #2cfkvgw7: the hash of a page file's text, as the editor's room text is hashed. */
    const textHash = (bytes: Uint8Array): string => sha(utf8Encode(pageTextKey(utf8Decode(bytes))));
    const stampsIgnored = new Map<StampIgnored, number>();
    /**
     * #2cfkvgw7: is the put-off `remote` an earlier state of the room this device left the page in?
     * Its stamp names that room, its text is the stamp's, this device's doc had all of its state, and
     * this device's file is still the text that doc wrote.
     * If this device's file changed outside the room (a History restore, another app), the base stays
     * the old one, not the stamped version: with that as base a restore to older text would win
     * silently over the room's text. The old base gives a merge or a copy, and a copy is allowed
     * (docs/engineering.md §1.1; @lead's ruling on #2cfkvgw7). Don't "fix" this to the stamped base.
     */
    const fromOwnRoom = (path: string, localBytes: Uint8Array, remote: ManifestEntry, remoteBytes: Uint8Array): boolean => {
      const read = readStamp(remote.live);
      if (!read) return false;
      if ("ignored" in read) {
        stampsIgnored.set(read.ignored, (stampsIgnored.get(read.ignored) ?? 0) + 1);
        return false;
      }
      const mine = params.liveRooms?.get(path);
      return mine !== undefined &&
        read.stamp.room === mine.room &&
        read.stamp.text === textHash(remoteBytes) &&
        textHash(localBytes) === mine.hash &&
        includesState(mine.sv, read.stamp.sv);
    };
    let roomBases = 0;
    let applied = 0;
    const notSynced: string[] = [];
    if (readOnly) {
      for (const [id, actions] of decisions) {
        if (!actions.some((action) => ["upload", "upload-move", "upload-delete", "upload-remove", "keep-local-new-id"].includes(action.action))) continue;
        const entry = localById.get(id);
        // A local delete/move leaves no local file; the base row names the path.
        const path = entry?.file.path ?? entry?.row?.localPath ?? rowById.get(id)?.localPath ?? rowById.get(id)?.path;
        if (path) notSynced.push(path);
      }
    }

    const remoteBytesFor = (entry: ManifestEntry) => readBlob(params.remote, params.vaultId, entry, params.keysByEpoch);

    // #kzkvfbg7: the held pages' moves, before anything else of the round touches a file.
    /** The base's bytes, only if they are the base (a linked device may never have cached them). */
    const baseBytesOf = async (row: IndexRow): Promise<Uint8Array | null> => {
      const bytes = await recoverBytes(row);
      return bytes && sha(bytes) === row.base ? bytes : null;
    };
    const liveProps = new Map<string, number>();
    let propsConflicts = 0;
    /** This file's properties from `ours`, every other byte from `onto` (a page's); null when it can't tell. */
    const withProperties = (base: Uint8Array, onto: Uint8Array, ours: Uint8Array): { bytes: Uint8Array; conflicts: number } | null => {
      const merged = mergeProperties(base, onto, ours);
      if (!merged.ok) count(liveProps, "unparsed");
      return merged.ok ? merged : null;
    };
    for (const id of liveSends) {
      const row = rowById.get(id)!;
      const file = localById.get(id)!.file;
      const remote = manifest.files.get(id)!;
      // The store moved the file already: the session here takes its new name. It's held by both
      // names either way, so the move goes out even if it can't.
      await params.liveMove?.({ from: row.localPath, to: file.path }, async () => null)
        .catch((error: unknown) => params.log?.(`live_move_failed:${errorCode(error)}`));
      const base = remote.kind === "page" ? await baseBytesOf(row) : null;
      const local = base ? await bytesOf(params, file) : null;
      // Only the properties go with the move; the text is the room's and goes when the session ends.
      const props = base && local ? withProperties(base, base, local) : null;
      if (remote.kind === "page" && !base) count(liveProps, "no_base");
      if (props) {
        outgoing.push({ change: await putChange(params, { ...file, hash: sha(props.bytes), size: props.bytes.length, bytes: props.bytes }, id, row.base), bytes: props.bytes, base: row.base, byGumply: true });
      } else {
        outgoing.push({ change: { op: "move", fileId: id, path: file.path }, base: row.base, byGumply: true });
      }
    }
    let followed = 0;
    for (const [id, move] of liveFollows) {
      const row = rowById.get(id)!;
      const remote = manifest.files.get(id)!;
      // A server version put off earlier, held as well, had its properties taken when it moved the
      // page: the properties' base is that version then, not the text's base (a rename back).
      const earlier = putOff.get(id)?.entry;
      const base = remote.kind !== "page" ? null
        : earlier && earlier.kind === "page" && earlier.hash !== remote.hash ? await remoteBytesFor(earlier).catch(() => null) ?? await baseBytesOf(row)
        : await baseBytesOf(row);
      if (remote.kind === "page" && !base) count(liveProps, "no_base");
      const theirs = base ? await remoteBytesFor(remote).catch((error: unknown) => {
        downloadFailed(id, error);
        throw error;
      }) : null;
      const apply = async (): Promise<LiveMoved | null> => {
        const sameFolder = move.from.slice(0, move.from.lastIndexOf("/") + 1) === move.to.slice(0, move.to.lastIndexOf("/") + 1);
        await port.move(move.from, move.to, sameFolder ? "rename" : "move");
        if (!base || !theirs) return null;
        let moved: LiveMoved | null = null;
        let conflicts = 0;
        // In the store's queue: a save of the page can't land between the read and the write.
        // The file has moved by now, and the move stands: properties that can't be written wait
        // for the session's end, as unreadable ones do.
        return params.store.syncRewrite(move.to, remote.kind, (before) => {
          const props = withProperties(base, before, theirs);
          if (!props) return null;
          moved = { before, after: props.bytes };
          conflicts = props.conflicts;
          return props.bytes;
        }).then(() => {
          propsConflicts += conflicts;
          return moved;
        }, (error: unknown) => {
          params.log?.(`live_props_write_failed:${errorCode(error)}`);
          count(liveProps, "write");
          return null;
        });
      };
      try {
        await params.liveMove!(move, apply);
        followed += 1;
      } catch (error) {
        // The file stays where it is, and the move waits for the session's end.
        params.log?.(`live_move_failed:${errorCode(error)}`);
        continue;
      }
      const local = localById.get(id)!;
      local.file = { ...local.file, path: move.to };
      // The base stays: the server's text is still put off, and the index knows the file by its new name.
      const next = { ...row, path: remote.path, localPath: move.to };
      rowById.set(id, next);
      index = upsertRow(index, next);
      found = upsertRow(found, { ...(found.rows.find((item) => item.fileId === id) ?? next), path: remote.path, localPath: move.to });
      await saveIndex(indexFile(params.bindingDir), found);
    }
    if (liveSends.size + followed > 0) params.log?.(`live_moved:${liveSends.size}:${followed}`);
    for (const [reason, n] of livePutOff) params.log?.(`live_move_put_off:${reason}:${n}`);
    for (const [reason, n] of liveProps) params.log?.(`live_props_put_off:${reason}:${n}`);
    if (propsConflicts > 0) params.log?.(`live_props_conflict:${propsConflicts}`);

    for (const [id, actions] of decisions) {
      holdNewLivePages();
      if (held.has(id)) continue;
      handled.add(id);
      const row = rowById.get(id);
      const local = localById.get(id);
      let localBytes = local?.file.bytes;
      const bytesNow = async (): Promise<Uint8Array | undefined> => {
        if (!local) return undefined;
        if (!localBytes) localBytes = (await bytesOf(params, local.file)) ?? undefined;
        return localBytes;
      };
      const remote = manifest.files.get(id);
      // E9b: a large incoming attachment is streamed to a temp file, never held whole.
      const largeFile =
        !!remote && remote.kind === "file" && remote.size > STREAM_BLOB_BYTES && !!params.remote.getBlobStream;
      const needsLocalBytes = actions.some((action) => ["merge", "conflict-copy", "remote-wins-keep-local"].includes(action.action));
      // Item 3: a large attachment's conflict-copy never reads the local bytes whole.
      if (needsLocalBytes && local && !largeFile && !(await bytesNow())) {
        // The file changed or went away after the scan: the next round decides again.
        held.add(id);
        continue;
      }
      if (apart.has(id)) {
        held.add(id);
        // This version of theirs already has its copy.
        if (putOff.get(id)?.entry?.hash === remote?.hash) continue;
      }
      const newName = follows(id);
      if (newName !== null && local) {
        const parent = local.file.path.slice(0, Math.max(0, local.file.path.lastIndexOf("/")));
        if (parent) moveSourceFolders.add(parent);
        await renameHere(id, newName);
      }
      for (const action of actions) {
        let mergedBytes: Uint8Array | undefined;
        // #md2pi5xe: a copy of this page that already holds R's bytes, here or on the server. Not a held page's copy: it is only shown until the page is
        // sent, and then removed, as this round's copy is the one for everyone (#v6nns3e8).
        const copyOf = local?.file.path ?? remote?.path;
        const sameCopy = remote && copyOf && (action.action === "merge" || action.action === "conflict-copy")
          ? knownCopies.find((copy) => {
              if (copy.path === copyOf || heldBack.files.some((held) => held.copy && held.path === copy.path)) return false;
              const origin = keptCopyOrigin(copy.copy);
              if (origin) {
                return copy.hash === origin.base && origin.of === id && origin.base === remote.hash;
              }
              if (copy.hash !== remote.hash || copy.pageId !== id) return false;
              legacy("missing");
              return true;
            })?.path
          : undefined;
        // A large attachment is never merged (both versions are kept), so any
        // action that consumes the remote bytes streams them to the temp file.
        const streamThis =
          largeFile && ["download", "fast-forward", "conflict-copy", "merge", "restore-remote"].includes(action.action);
        // decide returns one action per id today; this fetch is per action, so
        // a split action would fetch the same blob twice (harmless for now).
        const remoteBytes =
          remote && !streamThis && !(largeFile && action.action === "record-base") && ["download", "fast-forward", "merge", "conflict-copy", "remote-wins-keep-local", "restore-remote", "record-base"].includes(action.action)
            ? await remoteBytesFor(remote).catch((error: unknown) => {
              downloadFailed(id, error);
              throw error;
            })
            : undefined;
        if (action.action === "merge" && remote?.path === VAULT_NAME_PATH && localBytes) {
          if (newerVaultName(localBytes, remoteBytes!) === "local") {
            mergedBytes = localBytes;
            mergedById.set(id, localBytes);
            backups.push(await port.writeConflictBackup(remote.path, remote.kind, remoteBytes!, now()));
          }
        } else if (action.action === "merge" && remote && local && row?.base && !streamThis) {
          const localNow = await bytesNow();
          // A device that linked the vault has the base's hash but never cached its bytes. After an
          // unsent merge `blobId` isn't the base's any more, hence the check.
          const recovered = await recoverBytes(row);
          const baseBytes = recovered && sha(recovered) === row.base ? recovered : null;
          if (baseBytes) {
            // Kept for a retry: if the upload fails, the row names this base but no longer its blob.
            await baseCache.put(remote.kind, baseBytes).catch(() => undefined);
            // #2cfkvgw7: a version stamped with a state of the room this device left the page in, and
            // this file still that room's text: that version is where this side's text came from. Its
            // text is the base of the text (the room's later text wins, its deletions too); the
            // properties still merge from the old base.
            const roomBase = fromOwnRoom(local.file.path, localNow!, remote, remoteBytes!)
              ? withTextOf(baseBytes, remoteBytes!)
              : null;
            if (roomBase) roomBases += 1;
            const result = mergeByKind(remote.kind, remote.path, roomBase ?? baseBytes, localNow!, remoteBytes!);
            count(merges, `${remote.kind}:${result.ok ? "ok" : "clash"}`);
            if (result.ok) {
              mergedBytes = result.bytes;
              mergedById.set(id, result.bytes);
            }
          } else {
            // Neither the base cache nor the server had the base: the version is kept as a copy.
            count(merges, `${remote.kind}:no_base`);
          }
        }
        if ((action.action === "apply-move" || action.action === "apply-delete") && local) {
          const parent = local.file.path.includes("/") ? local.file.path.slice(0, local.file.path.lastIndexOf("/")) : "";
          if (parent) moveSourceFolders.add(parent);
        }
        let remoteFilePath: string | undefined;
        if (streamThis && remote) {
          try {
            remoteFilePath = (await streamBlobToTemp(params, remote, params.remote)).path;
          } catch (error) {
            // A-4: the target is untouched and the temp is gone; the round
            // aborts before recording the head so the next round retries.
            downloadFailed(id, error);
            throw error;
          }
        }
        let result: ApplyResult | undefined;
        // #5vjgzpbb: only the reader's own `updated:` stamp differs from the synced version. The remote
        // is taken as a fast-forward: the store keeps the file's bytes in History (`before-sync`)
        // before it writes, and if that fails the file is untouched and a copy is made as before.
        if (action.action === "conflict-copy" && readerDrift.has(id) && remote && local && row?.base && !streamThis && !sameCopy) {
          const localNow = await bytesNow();
          const recovered = await recoverBytes(row);
          const baseBytes = recovered && sha(recovered) === row.base ? recovered : null;
          if (localNow && baseBytes && onlyUpdatedStampDiffers(baseBytes, localNow)) {
            try {
              result = await applyDecision(port, { action: "fast-forward", remote }, {
                fileId: id,
                local: { hash: local.file.hash, path: local.file.path, kind: local.file.kind },
                base: { hash: row.base, path: row.path },
                remote,
                remoteBytes,
                remoteDeviceName: formatDevice(accountById.get(id) ?? params.author.account, deviceById.get(id) ?? "remote"),
                now: now(),
              });
              healed.add(id);
            } catch (error) {
              count(healFailed, errorCode(error));
              result = undefined;
            }
          }
        }
        try {
          result ??= await applyDecision(port, action, {
            fileId: id,
            local: local ? { hash: local.file.hash, path: local.file.path, kind: local.file.kind } : null,
            base: row && row.base !== null ? { hash: row.base, path: row.path } : null,
            remote: remote ?? null,
            remoteBytes,
            remoteFilePath,
            mergedBytes,
            localBytes: !streamThis && ["merge", "conflict-copy", "remote-wins-keep-local"].includes(action.action) ? await bytesNow() : undefined,
            remoteDeviceName: formatDevice(accountById.get(id) ?? params.author.account, deviceById.get(id) ?? "remote"),
            now: now(),
            ...(sameCopy ? { sameCopy } : {}),
          });
        } catch (error) {
          if (remoteFilePath) await rm(remoteFilePath, { force: true }).catch(() => undefined);
          throw error;
        }
        if (result.recordBase || result.wrote || result.trash || result.conflictCopy) applied += 1;
        if (result.note) notes.push(result.note);
        if (action.action === "download" && remote) {
          const revived = revives.get(id);
          if (revived) {
            const oldRow = rowById.get(revived.oldId);
            if (cameBackApplies(oldRow?.path, remote.path)) {
              notes.push({ kind: "came-back", fileId: id, path: result.wrote ?? remote.path, device: formatDevice(revived.account, revived.device) });
              // A phantom trash row (the file never landed locally, e.g. an
              // outside delete) would otherwise re-upload a remove next round.
              const present = scanned.some((file) => file.path === oldRow!.localPath || file.path === oldRow!.path);
              if (!present) index = removeRow(index, revived.oldId);
            }
          }
        }
        if (result.sameCopy) params.log?.(`conflict_copy_skipped:${id}:${logPlace(result.sameCopy)}`);
        if (result.conflictCopy) {
          conflictCopies.push(result.conflictCopy);
          if (heldBack.ids.has(id) && remote) {
            const older = heldBack.files.filter((file) => file.of === id);
            heldBack.files.push({ path: result.conflictCopy, hash: remote.hash, action: "upload", ask: false, copy: true, of: id });
            await saveHeldBack();
            // One copy with their latest text, not one for each time they save.
            for (const copy of older) await removeCopy(copy);
          }
        }
        if (result.backup) backups.push(result.backup);
        if (remote && !apart.has(id) && (result.recordBase || result.wrote || result.trash || result.conflictCopy)) {
          // An applied move (including into Trash) changes the index path to the
          // committed path; the hash stays the same, so a later remove still
          // matches B and takes apply-delete.
          const nextLocalPath = result.wrote ?? result.trash ?? local?.file.path ?? remote.path;
          const remoteCopy = keptCopyOrigin(remote.copy);
          index = upsertRow(index, {
            fileId: id,
            path: remote.path,
            localPath: nextLocalPath,
            kind: remote.kind,
            base: mergedBytes && sha(mergedBytes) !== remote.hash ? row?.base ?? remote.hash : remote.hash,
            blobId: remote.blobId,
            epoch: remote.epoch,
            ...(remoteCopy ? { copy: remoteCopy } : {}),
            phantom:
              result.wrote || result.trash
                ? false
                : (index.rows.find((entry) => entry.fileId === id)?.phantom ?? false),
          });
          if (remoteBytes) await baseCache.put(remote.kind, remoteBytes).catch(() => undefined);
        }
        if (!remote && result.recordBase) index = removeRow(index, id);
      }

      // Outgoing decisions. A healed reader page took the remote: it has nothing of its own to send.
      if (heldBack.ids.has(id) || healed.has(id)) continue;
      for (const action of actions) {
        const localFile = local?.file;
        const merged = mergedById.get(id);
        // A merge that gives the server's own bytes has nothing to send.
        if (merged && localFile && remote && sha(merged) !== remote.hash) {
          const file: ScannedFile = { path: localFile.path, kind: remote.kind, hash: sha(merged), size: merged.length, mtimeMs: localFile.mtimeMs, ctimeMs: localFile.ctimeMs, ino: localFile.ino, scanAt: localFile.scanAt, bytes: merged };
          outgoing.push({ change: await putChange(params, file, id, remote.hash), bytes: merged, base: remote.hash, row, file, byGumply: true });
        }
        if (localFile && remote && ((action.action === "conflict-copy") || (action.action === "merge" && merged === undefined && ["page", "board", "base", "file"].includes(remote.kind)))) {
          const bytes = await bytesOf(params, localFile);
          if (bytes === null) continue;
          outgoing.push({ change: await putChange(params, localFile, id, remote.hash), bytes, base: remote.hash, row, file: localFile, byGumply: true });
        }
        if (action.action === "keep-local-new-id" && localFile) {
          const bytes = await bytesOf(params, localFile);
          if (bytes === null) continue;
          const change = await putChange(params, localFile, newFileId(), null);
          outgoing.push({ change: { ...change, revives: id }, bytes, base: null, file: localFile, byGumply: true });
        }
      }
      if (!local || !localFileNeedsUpload(actions)) continue;
      const file = local.file;
      if (localFileNeedsUpload(actions)) {
        const uploadAction = actions.find((action) => action.action === "upload" || action.action === "upload-move")!;
        const base = uploadAction.action === "upload" ? uploadAction.base : uploadAction.base.hash;
        if (file.kind !== "page" && file.kind !== "board" && file.kind !== "base" && file.kind !== "ink" && file.kind !== "settings" && file.kind !== "file") continue;
        if (uploadAction.action === "upload-move") {
          outgoing.push({ change: { op: "move", fileId: id, path: file.path }, base, row, file, byGumply: true });
        } else {
          const bytes = await bytesOf(params, file);
          if (bytes === null) continue;
          outgoing.push({ change: await putChange(params, file, id, base), bytes, base, row, file, byGumply: await isGumplyLocal(params, file, "replace") });
        }
      }
    }
    const preUploadRows = new Map(index.rows.map((row) => [row.fileId, row] as const));
    const trashWritten: Array<{ fileId: string; paths: string[] }> = [];

    // upload-delete / upload-remove local decisions.
    for (const [id, actions] of decisions) {
      if (held.has(id) || heldBack.ids.has(id)) continue;
      for (const action of actions) {
        if (action.action === "upload-remove") {
          const row = rowById.get(id);
          if (row?.phantom && isTrashPath(row.localPath)) {
            // Retry the byte recovery on later rounds; clear the flag once it
            // works, so going offline does not leave a permanent hole.
            const bytes = await recoverBytes(row);
            if (bytes) {
              await port.trashWrite({ to: row.localPath, bytes, fileId: id, client: params.author.deviceName });
              index = upsertRow(index, { ...row, phantom: false });
            }
            continue;
          }
          // Only a row explicitly marked phantom is skipped; real Empty Trash
          // removes must propagate.
          if (!row || !row.phantom) {
            outgoing.push({ change: { op: "remove", fileId: id }, base: row?.base ?? null, byGumply: true });
          }
        }
        if (action.action === "upload-delete") {
          const trashPath = `.trash/${bytesToHex(randomBytes(16))}/${action.base.path}`;
          const row = rowById.get(id);
          // §6.4: the author downloads the last synced version into its Trash.
          // Base cache first (text kinds), then the still-live server blob.
          const bytes = await recoverBytes(row);
          if (bytes) {
            await port.trashWrite({ to: trashPath, bytes, fileId: id, client: params.author.deviceName });
          } else {
            const metaPath = `${trashPath.slice(0, trashPath.lastIndexOf("/"))}/meta.json`;
            const pageId = action.base.path.endsWith(".md") ? action.base.path.slice(0, -3) : action.base.path;
            const metaBytes = new TextEncoder().encode(
              JSON.stringify({
                id: pageId,
                trashId: trashPath.split("/")[1],
                deleted: [pageId],
                deletedAt: new Date().toISOString(),
                file: action.base.path,
              }),
            );
            await port.write({ path: metaPath, bytes: metaBytes, kind: "file", history: "none", client: params.author.deviceName });
          }
          if (row) {
            index = upsertRow(index, {
              ...row,
              localPath: trashPath,
              ...(bytes ? { phantom: false } : { phantom: true }),
            });
          }
          outgoing.push({ change: { op: "move", fileId: id, path: trashPath }, base: action.base.hash, byGumply: true });
          const metaPath = `${trashPath.slice(0, trashPath.lastIndexOf("/"))}/meta.json`;
          const metaBytes = await readFile(join(params.root, metaPath)).catch(() => null);
          trashWritten.push({ fileId: id, paths: [trashPath, metaPath] });
          if (metaBytes) {
            const bytesMeta = new Uint8Array(metaBytes);
            outgoing.push({
              change: {
                op: "put",
                fileId: newFileId(),
                path: metaPath,
                kind: "file",
                hash: sha(bytesMeta),
                size: bytesMeta.length,
                blobId: await computeBlobId(params.vaultKey, params.vaultId, bytesMeta),
                epoch: params.epoch,
                base: null,
              },
              bytes: bytesMeta,
              base: null,
              byGumply: true,
            });
          }
        }
      }
    }

    // §7.4: the file and History first, then the index; save the applies
    // before the upload so a failed POST cannot repeat a conflict copy.
    // An incoming move/delete can leave its source folder empty; remove it
    // unless it was an explicit empty folder or created this round.
    for (const folder of [...moveSourceFolders].sort((a, b) => b.length - a.length)) {
      let current: string = folder;
      while (current) {
        if (baseFolders.has(current) || mkdirs.includes(current)) break;
        try {
          await port.rmdir(current);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOTEMPTY" && code !== "ENOENT") throw error;
          break;
        }
        current = current.includes("/") ? current.slice(0, current.lastIndexOf("/")) : "";
      }
    }

    // Counts only (§1.3): how many put-off versions were the room's own earlier state, and stamps
    // this version can't read (a newer version's, or broken): those merge as without one.
    if (roomBases > 0) params.log?.(`live_round_base_from_room:${roomBases}`);
    // A round that throws before here (a download that fails later on) writes none of these counts.
    // That's accepted: the next round redoes those merges and fetches, and counts them then.
    for (const [reason, n] of baseFetchFailed) params.log?.(`base_fetch_failed:${reason}:${n}`);
    for (const [what, n] of merges) params.log?.(`merge:${what}:${n}`);
    if (healed.size > 0) params.log?.(`reader_stale_stamp_healed:${healed.size}`);
    for (const [reason, n] of healFailed) params.log?.(`reader_stale_stamp_heal_failed:${reason}:${n}`);
    for (const [reason, count] of stampsIgnored) params.log?.(`live_stamp_ignored:${reason}:${count}`);
    // The head is past these changes, so the index keeps what the server has for them.
    const deferred: DeferredChange[] = [];
    for (const id of new Set([...held, ...renamedThere, ...failedAdoptIds])) {
      const entry = manifest.files.get(id) ?? null;
      const row = rowById.get(id);
      const known = row && row.base !== null ? row : null;
      if (entry ? known && known.base === entry.hash && samePath(known.path, entry.path) : !known) continue;
      const device = deviceById.get(id);
      const account = accountById.get(id);
      deferred.push({
        fileId: id,
        entry,
        ...(device !== undefined ? { device } : {}),
        ...(account !== undefined ? { account } : {}),
        ...(pulled.longAbsent || putOff.get(id)?.longAbsent ? { longAbsent: true } : {}),
      });
    }
    index = setDeferred(index, deferred);

    index = withScan(index, scanned);
    await saveIndex(indexFile(params.bindingDir), index);

    // #2cfkvgw7: a page this device left goes out with its room state, while its text is still the
    // text the room wrote. Its left room is used up either way: a later commit is not the room's.
    if (params.liveRooms) {
      let stamped = 0;
      for (const item of outgoing) {
        const change = item.change;
        if (change.op !== "put" || !item.bytes || !item.file) continue;
        const stamp = stampFor(params.liveRooms.take(item.file.path), textHash(item.bytes));
        if (!stamp) continue;
        item.change = { ...change, live: stamp };
        stamped += 1;
      }
      if (stamped > 0) params.log?.(`live_stamped:${stamped}`);
    }

    // Names first: rename local files before the POST (§6.3/E6).
    const existingPaths = new Map([...manifest.files.values()].map((entry) => [entry.path.normalize("NFC").toLowerCase(), entry.fileId]));
    const named = resolveNameClashes([...folderChanges, ...outgoing.map((item) => item.change)], existingPaths, params.author.deviceName, now());
    if (!readOnly) for (const rename of named.renamed) await port.move(rename.from, rename.to, "rename");

    const uploadIntent: CommitIntent = { kind: firstUpload || ((params.linkUploads || resumesUpload) && staysInitial(params, named.changes)) ? "initial" : "edit" };
    let result = !readOnly && named.changes.length
      ? await uploadRound({
          remote: params.remote,
          vaultId: params.vaultId,
          epoch: params.epoch,
          vaultKey: params.vaultKey,
          seq: (pulled.head?.seq ?? 0) + 1,
          prev: pulled.head?.frameHash ?? null,
          author: params.author,
          intent: uploadIntent,
          changes: named.changes,
          outboxFile: outboxFile(params.bindingDir),
          blobFile: (change) => {
            const item = outgoing.find((entry) => "fileId" in entry.change && entry.change.fileId === change.fileId);
            return item?.file ? { path: join(params.root, item.file.path), size: item.file.size } : null;
          },
          readBlob: async (change) => {
            const item = outgoing.find((entry) => "fileId" in entry.change && entry.change.fileId === change.fileId);
            if (item?.bytes) return item.bytes;
            if (!item?.file) throw new EngineError("missing_local_bytes");
            const bytes = await bytesOf(params, item.file);
            if (bytes === null) throw new EngineError("scan_changed");
            return bytes;
          },
          existingPaths,
          now,
          log: params.log,
          ...(params.shouldStop ? { shouldStop: params.shouldStop } : {}),
          ...(params.maxCommitBytes ? { maxCommitBytes: params.maxCommitBytes } : {}),
          ...(params.onProgress ? { onProgress: params.onProgress } : {}),
        })
      : { seq: pulled.head?.seq ?? 0, prev: pulled.head?.frameHash ?? null, commits: 0, uploadedBlobs: 0, tooLarge: [] as string[], renamed: [], plaintextBytes: 0, committedChanges: [] as Change[], changed: [] as string[] };

    // The saved part went first; the rest is decided again. A Continue given for this
    // round still covers what it showed: only changes it didn't show ask (#xxvjiekp).
    if (result.drained) return this.execute(pending);

    // The base is recorded only after the server acknowledged the commit.
    const committedIds = new Set(result.committedChanges.map((change) => "fileId" in change ? change.fileId : undefined).filter((id): id is string => Boolean(id)));
    const committedDirs = new Set(result.committedChanges.flatMap((change) => change.op === "dir" ? [change.path] : change.op === "rmdir" ? [`!${change.path}`] : []));
    if (result.stopped) {
      for (const [fileId, row] of preUploadRows) {
        const current = index.rows.find((entry) => entry.fileId === fileId);
        if (!committedIds.has(fileId) && current !== row) index = upsertRow(index, row);
      }
      for (const item of trashWritten) {
        if (committedIds.has(item.fileId)) continue;
        for (const path of item.paths) await port.trashRemove?.(path).catch(() => undefined);
      }
    }
    if (!readOnly) for (const item of outgoing) {
      if (item.change.op === "move") {
        if (result.stopped && !committedIds.has(item.change.fileId)) continue;
        const moveId = item.change.fileId;
        // Not the row from before the round: the other side's text may have been taken since.
        const row = index.rows.find((entry) => entry.fileId === moveId);
        if (row) {
          index = upsertRow(index, {
            ...row,
            path: item.change.path,
            localPath: item.change.path,
            phantom: index.rows.find((entry) => entry.fileId === moveId)?.phantom ?? false,
          });
        }
        continue;
      }
      if (item.change.op !== "put" || result.tooLarge.includes(item.change.path)) continue;
      if (result.stopped && !committedIds.has(item.change.fileId)) continue;
      if (result.changed.includes(item.change.path)) {
        // Keep the previous row untouched; the next scan sees the new bytes
        // against the old base and uploads them under the same id.
        continue;
      }
      const handoffCopy = item.file ? localOriginFor(copyOrigins, item.file.path) : undefined;
      index = upsertRow(index, {
        fileId: item.change.fileId,
        path: item.change.path,
        localPath: item.file?.path ?? item.change.path,
        kind: item.change.kind,
        base: item.change.hash,
        blobId: item.change.blobId,
        epoch: item.change.epoch,
        ...(handoffCopy ? { copy: handoffCopy } : {}),
      });
      if (item.bytes) await baseCache.put(item.change.kind, item.bytes).catch(() => undefined);
    }
    for (const change of named.changes) {
      if (change.op === "dir" && (!result.stopped || committedDirs.has(change.path))) baseFolders.add(change.path);
      else if (change.op === "rmdir" && (!result.stopped || committedDirs.has(`!${change.path}`))) baseFolders.delete(change.path);
    }
    index = { ...index, folders: [...baseFolders].sort() };
    if (result.commits > 0 && result.prev !== null) index = setHead(index, { seq: result.seq - 1, frameHash: result.prev });
    if (!result.stopped) index = withScan(index, scanned);
    await saveIndex(indexFile(params.bindingDir), index);
    // #rf6fcmj9: a hint is done once the index knows its file at the new name, or if it couldn't be
    // used. A page still held keeps its hint for the round after the release.
    params.store.syncForgetStoreMoves?.([...storeMoves].filter(([from, to]) => {
      const id = movedByStore.get(from);
      return id === undefined || index.rows.some((row) => row.fileId === id && row.localPath === to);
    }));
    await baseCache.prune(new Set(index.rows.map((row) => row.base).filter((hash): hash is string => hash !== null)));

    const commitsSince = state.commitsSinceSnapshot + result.commits;
    const bytesSince = state.commitBytesSinceSnapshot + result.plaintextBytes;
    const snapshotManifest = result.commits > 0
      ? foldCommits(manifest, [{
          v: 1,
          prev: null,
          author: params.author,
          at: now().toISOString(),
          intent: uploadIntent,
          changes: result.committedChanges,
        }])
      : manifest;
    const snapshotSeq = result.commits > 0 ? result.seq - 1 : (pulled.head?.seq ?? 0);
    const snapshotPrev = result.commits > 0 ? result.prev : (pulled.head?.frameHash ?? null);
    const wroteSnapshot = !readOnly && !result.stopped && snapshotSeq >= 1 && await maybeWriteSnapshot({
      remote: params.remote,
      vaultId: params.vaultId,
      epoch: params.epoch,
      vaultKey: params.vaultKey,
      manifest: snapshotManifest,
      seq: snapshotSeq,
      prev: snapshotPrev,
      commitsSinceSnapshot: commitsSince,
      commitBytesSinceSnapshot: bytesSince,
      ...(params.snapshotEveryCommits !== undefined ? { maxCommits: params.snapshotEveryCommits } : {}),
      ...(params.snapshotEveryBytes !== undefined ? { maxBytes: params.snapshotEveryBytes } : {}),
    });
    state = { ...state, status: "running", commitsSinceSnapshot: wroteSnapshot ? 0 : commitsSince, commitBytesSinceSnapshot: wroteSnapshot ? 0 : bytesSince, longAbsent: pulled.longAbsent };
    if (pulled.longAbsent) state.longAbsent = true;
    // The group is applied (or gone); a later group is judged on its own.
    delete (state as { waiting?: WaitingState }).waiting;
    if (!readOnly) {
      // The page is sent or back in sync, and their version is in it or in a conflict copy for everyone.
      for (const copy of heldBack.files.filter((file) => file.of && !heldBack.ids.has(file.of))) if (!result.stopped) await removeCopy(copy);
      delete state.reader;
      delete state.heldBack;
      if (heldBack.files.length > 0) state.heldBack = heldBack.files;
    }
    const asked = ownHeldFiles(state.heldBack ?? []).map(({ path, action, ask }) => ({ path, action, ask }));
    await saveState(params.bindingDir, state);
    if (!result.stopped) await clearBindingPending(params);
    if (!result.stopped && copyOrigins.size > 0) {
      const dropped = new Set(droppedCopies);
      const consumed: string[] = [];
      for (const path of copyOrigins.keys()) {
        if (dropped.has(path) || adoptedFrom.has(path) || index.rows.some((row) => row.localPath === path || row.path === path)) {
          consumed.push(path);
          continue;
        }
        // A stale handoff entry (e.g. a crash after the local adopt rename) no longer names a file
        // and must not trip later rounds.
        const exists = await params.store.syncExists(path).catch(() => true);
        if (!exists) consumed.push(path);
      }
      if (consumed.length > 0) {
        await consumeConflictOrigins(params.bindingDir, consumed).catch(() => params.log?.("conflict_origins_write_failed"));
      }
    }
    return { applied, notes, conflictCopies, backups, tooLarge: [...new Set([...scan.tooLarge, ...result.tooLarge])], uploaded: result.commits, seq: result.seq, longAbsent: pulled.longAbsent, paused: false, drained: false, changed: result.changed, ...(readOnly ? { notSynced } : asked.length > 0 ? { heldBack: asked } : {}), ...(result.stopped ? { stopped: true } : {}) };
  }
}

/**
 * §8: changes put off by a live session count in the round that handles them. Their commits
 * were read earlier, so each is counted here as the one change it amounts to now.
 */
/** An entry without its `live` stamp (only for counting it, here). */
function withoutStamp(entry: ManifestEntry): Omit<ManifestEntry, "live"> {
  const { live: _stamp, ...rest } = entry;
  return rest;
}

function releasedCommits(
  putOff: ReadonlyMap<string, DeferredChange>,
  held: ReadonlySet<string>,
  commits: readonly CommitPlaintext[],
  manifest: Manifest,
  rowById: ReadonlyMap<string, IndexRow>,
  deviceOf: (item: DeferredChange) => string,
): IncomingCommit[] {
  const again = new Set(commits.flatMap((commit) => commit.changes.flatMap((change) => ("fileId" in change ? [change.fileId] : []))));
  const result: IncomingCommit[] = [];
  for (const item of putOff.values()) {
    const fileId = item.fileId;
    // A newer commit for the same file is counted on its own.
    if (held.has(fileId) || again.has(fileId)) continue;
    const entry = manifest.files.get(fileId);
    const row = rowById.get(fileId);
    const change: Change = !entry
      ? { op: "remove", fileId }
      : row && !samePath(row.path, entry.path)
        ? { op: "move", fileId, path: entry.path }
        : { op: "put", ...withoutStamp(entry), base: row?.base ?? null };
    result.push({ intent: "edit", author: { deviceName: deviceOf(item) }, changes: [change] });
  }
  return result;
}

function withScan(index: LocalIndexData, files: readonly ScannedFile[]): LocalIndexData {
  const byPath = new Map(files.map((file) => [file.path, file]));
  let next = index;
  for (const row of index.rows) {
    const file = byPath.get(row.localPath) ?? byPath.get(row.path);
    if (!file) continue;
    next = upsertRow(next, { ...row, scanSize: file.size, scanMtimeMs: file.mtimeMs, scanCtimeMs: file.ctimeMs, scanIno: file.ino, scanHash: file.hash, scanAt: file.scanAt });
  }
  return next;
}

/** Decisions that send something of this device: its bytes, a path or a delete. */
const SENDS_LOCAL: ReadonlySet<string> = new Set(["upload", "upload-move", "upload-delete", "upload-remove", "keep-local-new-id", "merge", "conflict-copy"]);

/** `.obsidian/` files stay on the device: the upload skips them, so they are neither asked about nor counted. */
function neverSent(kind: FileKind | undefined, actions: ReturnType<typeof decide>): boolean {
  return kind === "obsidian" && actions.every((action) => action.action === "upload" || action.action === "upload-move");
}

function localFileNeedsUpload(actions: ReturnType<typeof decide>): boolean {
  return actions.some((action) => action.action === "upload" || action.action === "upload-move");
}

async function putChange(params: LoopParams, file: ScannedFile, fileId: string, base: string | null): Promise<Extract<Change, { op: "put" }>> {
  let blobId: string;
  if (file.bytes) {
    blobId = await computeBlobId(params.vaultKey, params.vaultId, file.bytes);
  } else {
    const hasher = await platform().blobIdHasher(params.vaultKey, params.vaultId);
    for await (const chunk of createReadStream(join(params.root, file.path))) hasher.update(chunk as Uint8Array);
    blobId = hasher.digest();
  }
  return {
    op: "put",
    fileId,
    path: file.path,
    kind: file.kind,
    hash: file.hash,
    size: file.size,
    blobId,
    epoch: params.epoch,
    base,
  };
}

