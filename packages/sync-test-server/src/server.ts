/**
 * An open, in-memory implementation of the Gumply Sync HTTP/WS API.
 *
 * This is NOT the production server. It implements exactly the contract the
 * desktop client exercises (spec/sync-*), so the client's tests keep testing
 * the same behaviours now that the real server lives in a private repo.
 *
 * Storage is in-memory. Nothing here is tuned for production: no GC, no S3, no
 * multi-node locking. Sequence/epoch/frame/snapshot rules follow the spec so a
 * client that works against this server works against the real one.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import {
  frameEpoch,
  generateEstablishChallenge,
  liveFrameEpoch,
  liveFrameSender,
  parseContainer,
  verifyEd25519,
  verifyEstablishmentProof,
} from "@gumply/sync-crypto";

export type VaultRole = "read" | "edit" | "owner";
export type MemberState = "active" | "pending";
type InviteRole = "edit" | "read";
type LinkStep = "started" | "committed" | "nonce" | "revealed" | "payload";
type LinkOutcome = "linked" | "cancelled" | "mismatch" | "expired";

export interface DeviceView {
  id: string;
  name: string;
  publicKey: string;
  authPublicKey: string;
  createdAt: string;
}

export interface CommitRow {
  seq: number;
  epoch: number;
  author: { account: string; device: string };
  clientCommitId: string;
  addsBlobs: string[];
  frame: Buffer;
}

export interface SnapshotRow {
  seq: number;
  epoch: number;
  container: Buffer;
  liveBlobs: string[];
}

export interface BlobRow {
  blobId: string;
  epoch: number;
  size: number;
  frames: number;
  digest: string;
}

export interface AccountKeyRow {
  kind: "account_public" | "recovery" | "device";
  deviceId: string | null;
  publicKey: Buffer | null;
  wrappedKey: Buffer | null;
}

export interface LinkTransport {
  start(pkN: Uint8Array): Promise<{ rid: string }>;
  view(rid: string): Promise<unknown>;
  commit(rid: string, pkE: Uint8Array, commitment: Uint8Array): Promise<void>;
  nonce(rid: string, nN: Uint8Array): Promise<void>;
  reveal(rid: string, nE: Uint8Array): Promise<void>;
  payload(rid: string, ct: Uint8Array): Promise<void>;
  done(rid: string): Promise<void>;
  cancel(rid: string, reason: "mismatch" | "cancelled"): Promise<void>;
}

export interface TestSyncServer {
  host: string;
  port: number;
  baseUrl: string;
  accountId: string;
  close(): Promise<void>;

  /** Create an account and return its id (default: the server's own account). */
  createAccount(id?: string): string;
  /** Create a vault owned by `accountId` and return its id. */
  createVault(accountId?: string): string;
  /** Add a device row; `established` marks it as having proven its key. */
  registerDevice(
    accountId: string,
    input?: { name?: string; publicKey?: Uint8Array; authPublicKey?: Uint8Array; established?: boolean },
  ): string;
  setVaultEpoch(vaultId: string, epoch: number): void;
  putAccountPublic(accountId: string, publicKey: Uint8Array): void;
  /** The account's email, for the sharing lookup (M1). */
  setAccountEmail(accountId: string, email: string): void;

  // ---- diagnostics (the ported tests used to query the SQL schema) ----
  accounts(): string[];
  vaultCount(): number;
  commits(vaultId: string): CommitRow[];
  frameCounter(vaultId: string, epoch: number): number;
  snapshots(vaultId: string): SnapshotRow[];
  headSeq(vaultId: string): number;
  /** Simulate the server's §4.1 prune: drop commits below the newest snapshot. */
  pruneCommitsBeforeSnapshot(vaultId: string): void;
  blobRows(vaultId: string): BlobRow[];
  devices(accountId: string): Array<DeviceView & { establishedAt: string | null }>;
  accountKeys(accountId: string): AccountKeyRow[];
  /** The device-link transport bound to a device, for the link state-machine tests. */
  linkTransport(accountId: string, deviceId: string): LinkTransport;
  /** Test seam: milliseconds until the socket scheduled for `deviceId` closes. */
  wsSocketDelayMs(deviceId: string): number | null;
}

/**
 * Injectable account auth. Mirrors the real server's three gates so the same
 * contract can be tested: a bad token is `401 unauthorized`, a verified token
 * with no account is `403 unknown_account`, and a non-allowlisted account is
 * `403 sync_not_allowed`. Without hooks the server accepts any bearer as the
 * one configured account (engine tests that do not exercise auth).
 */
export interface AuthHooks {
  /** Verify a bearer token; throw to reject with `401 unauthorized`. */
  verify(token: string): Promise<unknown>;
  /** Map a verified identity to an account; `null` means `403 unknown_account`. */
  resolveAccount(identity: unknown): Promise<{ id: string } | null>;
  /** When set, a false result is `403 sync_not_allowed`. */
  isAllowlisted?(accountId: string): Promise<boolean>;
}

export interface TestServerOptions {
  accountId?: string;
  /** Real account auth (JWT verification, account lookup, allowlist). */
  auth?: AuthHooks;
  /**
   * When set, every session-gated route uses this device id instead of a real
   * device session (the injected-middleware mode the engine tests use).
   * Return null to reject with `device_session_required`.
   */
  deviceSession?: (req: IncomingMessage) => string | null;
  /** Fixed listen port (the browser Worker test proxies to it); 0 = random. */
  port?: number;
  /** Injectable clock (tests). */
  now?: () => Date;
  /** Fault injection for the client's retry path: answer the next matched request with 503 retry. */
  faults?: { retryOnceOnPath?: string };
}

const ROLE_RANK: Record<VaultRole, number> = { read: 1, edit: 2, owner: 3 };
const FRAME_CAP = 2 ** 32 - 2 ** 24;
const MAX_COMMIT_FRAME = 4 * 1024 * 1024 + 64 * 1024;
const MAX_SNAPSHOT = 64 * 1024 * 1024;
const MAX_BLOB_BYTES = 100 * 1024 * 1024;
const CHALLENGE_MS = 60 * 1000;
const SESSION_MS = 60 * 60 * 1000;
const LINK_DEADLINE_MS = 5 * 60 * 1000;

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(code);
  }
}

interface Device {
  id: string;
  accountId: string;
  name: string;
  publicKey: Buffer;
  authPublicKey: Buffer;
  createdAt: string;
  establishedAt: string | null;
}

interface AccountKeys {
  accountPublic?: Buffer;
  recovery?: Buffer;
  device: Map<string, Buffer>;
}

interface Vault {
  id: string;
  currentKeyEpoch: number;
  headSeq: number;
}

interface LinkRow {
  rid: string;
  accountId: string;
  newDeviceId: string;
  existingDeviceId: string | null;
  pkN: Buffer;
  pkE: Buffer | null;
  commitment: Buffer | null;
  nN: Buffer | null;
  nE: Buffer | null;
  ct: Buffer | null;
  step: LinkStep;
  expiresAt: number;
}

interface Socket {
  write(chunk: Buffer): void;
  destroy(): void;
  end?(): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): void;
}

interface Invite {
  id: string;
  vaultId: string;
  accountId: string;
  role: InviteRole;
  invitedBy: string;
  createdAt: string;
}

interface LiveConn {
  account: string;
  device: string;
}

/** One live session per (vault, file id): the stored update frames and its joined sockets. */
interface StoredLiveUpdate {
  /** Absolute per-session index, 0, 1, 2… never reused. */
  index: number;
  frame: Buffer;
}

interface LiveSession {
  id: string;
  vaultId: string;
  fileId: string;
  /** The vault's head seq when the session was created (live.end's lower bound). */
  startSeq: number;
  createdAt: number;
  /** When the last connection left, or null while at least one is joined. */
  emptySince: number | null;
  /** The absolute index the next stored update will get. */
  nextIndex: number;
  /** Stored update frames (absolute indices, contiguous after compaction). */
  updates: StoredLiveUpdate[];
  /** Covers every index < upTo. */
  snapshot: { frame: Buffer; upTo: number } | null;
  /**
   * The writing device asked to seed this still-empty room (#vk3am832), else null. A reader's join
   * cannot seed, so the next editor to join takes the seed instead of waiting for a text nobody sends.
   */
  seedOwner: string | null;
  conns: Map<Socket, LiveConn>;
}

interface State {
  accountId: string;
  auth?: AuthHooks;
  deviceSession?: (req: IncomingMessage) => string | null;
  faults?: { retryOnceOnPath?: string };
  retryServed: Set<string>;
  now: () => Date;
  accounts: Set<string>;
  devices: Map<string, Device>;
  deviceChallenges: Map<string, { deviceId: string; accountId: string; expiresAt: number }>;
  deviceSessions: Map<string, { deviceId: string; accountId: string; expiresAt: number }>;
  /** The close deadline each live socket was actually scheduled with. */
  socketExpiries: WeakMap<Socket, number | null>;
  /** One-time WebSocket tickets, keyed by sha256(ticket). */
  wsTickets: Map<string, { accountId: string; deviceId: string; expiresAt: number; sessionExpiresAt: number | null }>;
  deviceKeyChallenges: Map<
    string,
    {
      deviceId: string;
      accountId: string;
      serverPrivateKey: Uint8Array;
      serverPublicKey: Uint8Array;
      nonce: Uint8Array;
      expiresAt: number;
    }
  >;
  keys: Map<string, AccountKeys>;
  emails: Map<string, string>;
  vaults: Map<string, Vault>;
  members: Map<string, Map<string, VaultRole>>;
  memberStates: Map<string, Map<string, MemberState>>;
  invites: Map<string, Invite>;
  wrappings: Map<string, Buffer>;
  commits: Map<string, CommitRow[]>;
  frameCounters: Map<string, number>;
  snapshots: Map<string, Map<number, SnapshotRow>>;
  blobs: Map<string, Map<string, { epoch: number; size: number; frames: number; digest: string; bytes: Buffer }>>;
  links: Map<string, LinkRow>;
  linkMismatches: Map<string, number[]>;
  linkRequests: Map<string, number[]>;
  socketsByAccount: Map<string, Set<Socket>>;
  socketsByDevice: Map<string, Set<Socket>>;
  wsIdentity: Map<Socket, LiveConn>;
  wsBuffers: Map<Socket, Buffer>;
  liveSessions: Map<string, LiveSession>;
  liveFileIndex: Map<string, string>;
  liveBySocket: Map<Socket, Set<string>>;
}

const b64 = (value: Uint8Array | Buffer) => Buffer.from(value).toString("base64");
const sha256Hex = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");

/** The socket lifetime a consumed ticket gets: the minting session's expiry. */
function ticketSocketEntry(row: { deviceId: string; sessionExpiresAt: number | null }): { deviceId: string; expiresAt: number | null } {
  return { deviceId: row.deviceId, expiresAt: row.sessionExpiresAt };
}

function keysFor(state: State, accountId: string): AccountKeys {
  let entry = state.keys.get(accountId);
  if (!entry) {
    entry = { device: new Map() };
    state.keys.set(accountId, entry);
  }
  return entry;
}

function membersOf(state: State, vaultId: string): string[] {
  return [...(state.members.get(vaultId)?.keys() ?? [])].sort();
}

function activeMembersOf(state: State, vaultId: string): string[] {
  const states = state.memberStates.get(vaultId);
  return [...(state.members.get(vaultId)?.keys() ?? [])]
    .filter((accountId) => states?.get(accountId) === "active")
    .sort();
}

function memberStateOf(state: State, vaultId: string, accountId: string): MemberState | null {
  return state.memberStates.get(vaultId)?.get(accountId) ?? null;
}

function roleOf(state: State, vaultId: string, accountId: string): VaultRole | null {
  if (memberStateOf(state, vaultId, accountId) !== "active") return null;
  return state.members.get(vaultId)?.get(accountId) ?? null;
}

function setMember(state: State, vaultId: string, accountId: string, role: VaultRole, memberState: MemberState): void {
  let roles = state.members.get(vaultId);
  if (!roles) {
    roles = new Map();
    state.members.set(vaultId, roles);
  }
  roles.set(accountId, role);
  let states = state.memberStates.get(vaultId);
  if (!states) {
    states = new Map();
    state.memberStates.set(vaultId, states);
  }
  states.set(accountId, memberState);
}

function dropMember(state: State, vaultId: string, accountId: string): void {
  state.members.get(vaultId)?.delete(accountId);
  state.memberStates.get(vaultId)?.delete(accountId);
  for (const [key] of [...state.wrappings]) {
    if (key.startsWith(`${vaultId}:`) && key.endsWith(`:${accountId}`)) state.wrappings.delete(key);
  }
  for (const [id, invite] of [...state.invites]) {
    if (invite.vaultId === vaultId && invite.accountId === accountId) state.invites.delete(id);
  }
}

function ownsAnyVault(state: State, accountId: string): boolean {
  for (const [vaultId, roles] of state.members) {
    if (roles.get(accountId) === "owner" && memberStateOf(state, vaultId, accountId) === "active") return true;
  }
  return false;
}

function closeAccountSockets(state: State, accountId: string): void {
  for (const socket of state.socketsByAccount.get(accountId) ?? []) {
    safeWrite(socket, wsCloseFrame(4403));
    socket.end?.();
  }
  state.socketsByAccount.delete(accountId);
}

// ---------------------------------------------------------------------------
// Live editing relay (plan/sync-live §15.3 L-S1).
//
// Every client and server message is one binary WebSocket frame:
//   [u8 type][u32be headerLen][header JSON][body?]
// The body is an L-C1 live frame (sync-crypto `encryptLiveFrame`); the server
// never decrypts it, only reads the cleartext sender and epoch.
// ---------------------------------------------------------------------------

const LIVE_JOIN = 1;
const LIVE_UPDATE = 2;
const LIVE_AWARENESS = 3;
const LIVE_LEAVE = 4;
const LIVE_END = 5;
const LIVE_SNAPSHOT = 6;
const LIVE_JOINED = 101;
const LIVE_UPDATE_OUT = 102;
const LIVE_AWARENESS_OUT = 103;
const LIVE_PEER = 104;
const LIVE_ENDED = 105;
const LIVE_ERROR = 200;
const LIVE_SESSION_MAX_BYTES = 16 * 1024 * 1024;
const LIVE_IDLE_MS = 24 * 60 * 60 * 1000;

interface LiveMessage {
  type: number;
  header: Record<string, unknown>;
  body: Buffer;
}

function encodeLiveMessage(type: number, header: unknown, body?: Uint8Array): Buffer {
  const json = Buffer.from(JSON.stringify(header));
  const payload = body ? Buffer.from(body) : Buffer.alloc(0);
  const out = Buffer.alloc(5 + json.length + payload.length);
  out[0] = type;
  out.writeUInt32BE(json.length, 1);
  json.copy(out, 5);
  payload.copy(out, 5 + json.length);
  return out;
}

function decodeLiveMessage(buffer: Buffer): LiveMessage {
  if (buffer.length < 5) throw new ApiError(400, "bad_live_message");
  const type = buffer[0]!;
  const length = buffer.readUInt32BE(1);
  if (5 + length > buffer.length) throw new ApiError(400, "bad_live_message");
  let header: unknown;
  try {
    header = JSON.parse(buffer.subarray(5, 5 + length).toString("utf8"));
  } catch {
    throw new ApiError(400, "bad_live_message");
  }
  if (!header || typeof header !== "object" || Array.isArray(header)) throw new ApiError(400, "bad_live_message");
  return { type, header: header as Record<string, unknown>, body: buffer.subarray(5 + length) };
}

function sendLive(state: State, ws: Socket, type: number, header: unknown, body?: Uint8Array): void {
  safeWrite(ws, wsFrame(0x2, encodeLiveMessage(type, header, body)));
}

function sendLiveError(
  state: State,
  ws: Socket,
  status: number,
  error: string,
  context: Record<string, unknown> = {},
): void {
  sendLive(state, ws, LIVE_ERROR, { status, error, ...context });
}

function roomKey(vaultId: string, fileId: string): string {
  return `${vaultId}:${fileId}`;
}

function liveSessionForFile(state: State, vaultId: string, fileId: string): LiveSession | null {
  const id = state.liveFileIndex.get(roomKey(vaultId, fileId));
  return id ? (state.liveSessions.get(id) ?? null) : null;
}

function liveSessionOf(state: State, vaultId: string, sessionId: string): LiveSession | null {
  if (!vaultId || !sessionId) return null;
  const session = state.liveSessions.get(sessionId);
  return session && session.vaultId === vaultId ? session : null;
}

/** A session may only expire when NO device is connected: an open page keeps it alive. */
function isLiveExpired(state: State, session: LiveSession): boolean {
  return session.conns.size === 0 && session.emptySince !== null && state.now().getTime() - session.emptySince > LIVE_IDLE_MS;
}

function sweepLiveSessions(state: State): void {
  for (const session of [...state.liveSessions.values()]) if (isLiveExpired(state, session)) dropLiveSession(state, session);
}

function dropLiveSession(state: State, session: LiveSession): void {
  state.liveSessions.delete(session.id);
  if (state.liveFileIndex.get(roomKey(session.vaultId, session.fileId)) === session.id) {
    state.liveFileIndex.delete(roomKey(session.vaultId, session.fileId));
  }
  for (const ws of session.conns.keys()) state.liveBySocket.get(ws)?.delete(session.id);
  session.conns.clear();
}

function joinLiveSocket(state: State, session: LiveSession, ws: Socket, identity: LiveConn): void {
  session.conns.set(ws, identity);
  session.emptySince = null;
  let rooms = state.liveBySocket.get(ws);
  if (!rooms) {
    rooms = new Set();
    state.liveBySocket.set(ws, rooms);
  }
  rooms.add(session.id);
}

function leaveLiveSocket(state: State, session: LiveSession, ws: Socket): LiveConn | undefined {
  const identity = session.conns.get(ws);
  session.conns.delete(ws);
  state.liveBySocket.get(ws)?.delete(session.id);
  return identity;
}

/** A writer that left before seeding leaves the empty room free for the next editor to seed. */
function releaseEmptySeed(session: LiveSession, identity: LiveConn): void {
  if (
    session.seedOwner === `${identity.account}:${identity.device}` &&
    session.updates.length === 0 &&
    session.snapshot === null
  ) {
    session.seedOwner = null;
  }
}

function handleLiveJoin(state: State, ws: Socket, identity: LiveConn, header: Record<string, unknown>): void {
  const vaultId = typeof header.vault === "string" ? header.vault : "";
  const fileId = typeof header.fileId === "string" ? header.fileId : "";
  const sessionId = typeof header.sessionId === "string" ? header.sessionId : undefined;
  if (!vaultId || !fileId) throw new ApiError(400, "bad_live_message");
  const role = roleOf(state, vaultId, identity.account);
  if (!role) throw new ApiError(404, "vault_not_found");
  const vault = state.vaults.get(vaultId)!;
  const canSeed = ROLE_RANK[role] >= ROLE_RANK.edit;
  const identityKey = (who: LiveConn) => `${who.account}:${who.device}`;

  sweepLiveSessions(state);
  let session: LiveSession | null = null;
  if (sessionId) {
    session = liveSessionOf(state, vaultId, sessionId);
    if (!session || session.fileId !== fileId) throw new ApiError(404, "session_not_found");
    if (isLiveExpired(state, session)) {
      dropLiveSession(state, session);
      throw new ApiError(404, "session_not_found");
    }
  } else {
    session = liveSessionForFile(state, vaultId, fileId);
    if (session && isLiveExpired(state, session)) {
      dropLiveSession(state, session);
      session = null;
    }
  }

  let seed = false;
  if (!session) {
    // A read member may open the page first; its room carries no state yet, and it cannot seed.
    seed = canSeed;
    const now = state.now().getTime();
    session = {
      id: randomUUID(),
      vaultId,
      fileId,
      startSeq: vault.headSeq,
      createdAt: now,
      emptySince: null,
      nextIndex: 0,
      updates: [],
      snapshot: null,
      seedOwner: canSeed ? identityKey(identity) : null,
      conns: new Map(),
    };
    state.liveSessions.set(session.id, session);
    state.liveFileIndex.set(roomKey(vaultId, fileId), session.id);
  } else if (
    !sessionId &&
    canSeed &&
    session.updates.length === 0 &&
    session.snapshot === null &&
    session.seedOwner === null
  ) {
    // The room exists but no writer has seeded it (it was opened by a read member, or the writer
    // that held the seed left before sending it): a fresh editor open takes the seed. A reconnect
    // names its session and keeps the rejoin role, as before.
    seed = true;
    session.seedOwner = identityKey(identity);
  }
  joinLiveSocket(state, session, ws, identity);
  for (const peerWs of session.conns.keys()) {
    if (peerWs !== ws) {
      sendLive(state, peerWs, LIVE_PEER, { vault: vaultId, sessionId: session.id, device: identity.device, event: "joined" });
    }
  }
  sendLive(state, ws, LIVE_JOINED, {
    vault: vaultId,
    fileId,
    sessionId: session.id,
    seed,
    baseIndex: session.updates[0]?.index ?? session.nextIndex,
    updates: session.updates.map((update) => update.frame.toString("base64")),
    snapshot: session.snapshot ? session.snapshot.frame.toString("base64") : null,
  });
}

function handleLiveFrameMessage(
  state: State,
  ws: Socket,
  identity: LiveConn,
  vaultId: string,
  header: Record<string, unknown>,
  body: Buffer,
  mode: "update" | "awareness" | "snapshot",
): void {
  const sessionId = typeof header.sessionId === "string" ? header.sessionId : "";
  const session = liveSessionOf(state, vaultId, sessionId);
  if (!session) throw new ApiError(404, "session_not_found");
  if (!session.conns.has(ws)) throw new ApiError(403, "not_joined");
  const role = roleOf(state, vaultId, identity.account);
  if (!role) throw new ApiError(404, "vault_not_found");
  if (ROLE_RANK[role] < ROLE_RANK.edit) throw new ApiError(403, "vault_role_required");

  const frame = new Uint8Array(body);
  let sender: { account: string; device: string };
  let epoch: number;
  try {
    sender = liveFrameSender(frame);
    epoch = liveFrameEpoch(frame);
  } catch {
    throw new ApiError(403, "bad_live_frame");
  }
  if (sender.account !== identity.account || sender.device !== identity.device) {
    throw new ApiError(403, "frame_sender_mismatch");
  }
  const vault = state.vaults.get(vaultId);
  if (!vault) throw new ApiError(404, "vault_not_found");
  if (epoch !== vault.currentKeyEpoch) throw new ApiError(409, "stale_epoch");

  if (mode === "update") {
    const stored = session.updates.reduce((total, item) => total + item.frame.length, 0) + frame.length;
    if (stored > LIVE_SESSION_MAX_BYTES) throw new ApiError(409, "live_session_full");
    // Charge only after every check passed, so a refused frame costs no budget.
    reserveFrames(state, vaultId, epoch, 1);
    const index = session.nextIndex;
    session.nextIndex += 1;
    session.updates.push({ index, frame: Buffer.from(frame) });
    session.seedOwner = null;
    for (const peerWs of session.conns.keys()) {
      if (peerWs !== ws) sendLive(state, peerWs, LIVE_UPDATE_OUT, { vault: vaultId, sessionId, index }, frame);
    }
    return;
  }
  if (mode === "awareness") {
    reserveFrames(state, vaultId, epoch, 1);
    for (const peerWs of session.conns.keys()) {
      if (peerWs !== ws) sendLive(state, peerWs, LIVE_AWARENESS_OUT, { vault: vaultId, sessionId }, frame);
    }
    return;
  }
  // snapshot: upTo is absolute; it must not go backwards or past the next index.
  const upTo = Number(header.upTo);
  const current = session.snapshot?.upTo ?? 0;
  if (!Number.isInteger(upTo) || upTo < 0 || upTo < current || upTo > session.nextIndex) {
    throw new ApiError(409, "snapshot_conflict");
  }
  reserveFrames(state, vaultId, epoch, 1);
  session.updates = session.updates.filter((update) => update.index >= upTo);
  session.snapshot = { frame: Buffer.from(frame), upTo };
  session.seedOwner = null;
}

function handleLiveLeave(state: State, ws: Socket, vaultId: string, header: Record<string, unknown>, identity: LiveConn): void {
  const sessionId = typeof header.sessionId === "string" ? header.sessionId : "";
  const session = liveSessionOf(state, vaultId, sessionId);
  if (!session) return;
  leaveLiveSocket(state, session, ws);
  releaseEmptySeed(session, identity);
  if (session.conns.size === 0) session.emptySince = state.now().getTime();
  for (const peerWs of session.conns.keys()) {
    sendLive(state, peerWs, LIVE_PEER, { vault: vaultId, sessionId, device: identity.device, event: "left" });
  }
}

function handleLiveEnd(state: State, ws: Socket, identity: LiveConn, vaultId: string, header: Record<string, unknown>): void {
  const sessionId = typeof header.sessionId === "string" ? header.sessionId : "";
  const session = liveSessionOf(state, vaultId, sessionId);
  if (!session) throw new ApiError(404, "session_not_found");
  const seq = Number(header.seq);
  if (!Number.isInteger(seq) || seq < 1) throw new ApiError(403, "invalid_live_end");
  const row = (state.commits.get(vaultId) ?? []).find((commit) => commit.seq === seq);
  if (
    !row ||
    seq < session.startSeq ||
    row.author.account !== identity.account ||
    row.author.device !== identity.device
  ) {
    throw new ApiError(403, "invalid_live_end");
  }
  for (const peerWs of session.conns.keys()) {
    sendLive(state, peerWs, LIVE_ENDED, { vault: vaultId, sessionId, seq });
  }
  dropLiveSession(state, session);
}

function handleLiveClose(state: State, ws: Socket): void {
  const ids = state.liveBySocket.get(ws);
  if (ids) {
    for (const id of [...ids]) {
      const session = state.liveSessions.get(id);
      if (!session) continue;
      const identity = leaveLiveSocket(state, session, ws);
      if (identity) releaseEmptySeed(session, identity);
      if (session.conns.size === 0) session.emptySince = state.now().getTime();
      if (!identity) continue;
      for (const peerWs of session.conns.keys()) {
        sendLive(state, peerWs, LIVE_PEER, { vault: session.vaultId, sessionId: id, device: identity.device, event: "left" });
      }
    }
    state.liveBySocket.delete(ws);
  }
  state.wsIdentity.delete(ws);
  state.wsBuffers.delete(ws);
}

/** Dispatch one binary WebSocket message; every failure answers a live.error frame. */
function handleLiveMessage(state: State, ws: Socket, bytes: Buffer): void {
  let message: LiveMessage;
  try {
    message = decodeLiveMessage(bytes);
  } catch {
    sendLiveError(state, ws, 400, "bad_live_message");
    return;
  }
  const identity = state.wsIdentity.get(ws);
  if (!identity || !identity.device) {
    sendLiveError(state, ws, 403, "device_session_required");
    return;
  }
  const vaultId = typeof message.header.vault === "string" ? message.header.vault : "";
  const context: Record<string, unknown> = { type: message.type };
  if (typeof message.header.sessionId === "string") context.sessionId = message.header.sessionId;
  if (typeof message.header.id === "string") context.id = message.header.id;
  try {
    switch (message.type) {
      case LIVE_JOIN:
        handleLiveJoin(state, ws, identity, message.header);
        return;
      case LIVE_UPDATE:
        handleLiveFrameMessage(state, ws, identity, vaultId, message.header, message.body, "update");
        return;
      case LIVE_AWARENESS:
        handleLiveFrameMessage(state, ws, identity, vaultId, message.header, message.body, "awareness");
        return;
      case LIVE_SNAPSHOT:
        handleLiveFrameMessage(state, ws, identity, vaultId, message.header, message.body, "snapshot");
        return;
      case LIVE_LEAVE:
        handleLiveLeave(state, ws, vaultId, message.header, identity);
        return;
      case LIVE_END:
        handleLiveEnd(state, ws, identity, vaultId, message.header);
        return;
      default:
        throw new ApiError(400, "bad_live_message");
    }
  } catch (error) {
    if (error instanceof ApiError) {
      sendLiveError(state, ws, error.status, error.code, context);
      return;
    }
    sendLiveError(state, ws, 500, "internal", context);
  }
}

/** Parse masked client WebSocket frames from one socket and dispatch live messages. */
function wsParseFrames(state: State, ws: Socket, chunk: Buffer): void {
  let buffer = Buffer.concat([state.wsBuffers.get(ws) ?? Buffer.alloc(0), chunk]);
  for (;;) {
    if (buffer.length < 2) break;
    const opcode = buffer[0]! & 0x0f;
    const masked = (buffer[1]! & 0x80) !== 0;
    let length = buffer[1]! & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < 4) break;
      length = buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buffer.length < 10) break;
      length = Number(buffer.readBigUInt64BE(2));
      offset = 10;
    }
    const maskLength = masked ? 4 : 0;
    if (buffer.length < offset + maskLength + length) break;
    let payload = buffer.subarray(offset + maskLength, offset + maskLength + length);
    if (masked) {
      const mask = buffer.subarray(offset, offset + 4);
      const unmasked = Buffer.from(payload);
      for (let index = 0; index < unmasked.length; index += 1) unmasked[index] = unmasked[index]! ^ mask[index & 3]!;
      payload = unmasked;
    }
    buffer = buffer.subarray(offset + maskLength + length);
    if (opcode === 0x8) {
      // Leave live rooms before the reply, so a peer sees `left` promptly.
      handleLiveClose(state, ws);
      safeWrite(ws, wsCloseFrame(1000));
      ws.end?.();
      break;
    }
    if (opcode === 0x9) safeWrite(ws, wsFrame(0xa, Buffer.alloc(0)));
    else if (opcode === 0x2) handleLiveMessage(state, ws, Buffer.from(payload));
  }
  state.wsBuffers.set(ws, buffer);
}


function requireRole(state: State, vaultId: string, accountId: string, min: VaultRole): void {
  const role = roleOf(state, vaultId, accountId);
  if (!role) throw new ApiError(404, "vault_not_found");
  if (ROLE_RANK[role] < ROLE_RANK[min]) throw new ApiError(403, "vault_role_required");
}

function isEstablished(state: State, accountId: string, deviceId: string): boolean {
  const device = state.devices.get(deviceId);
  return Boolean(device && device.accountId === accountId && device.establishedAt !== null);
}

function reserveFrames(state: State, vaultId: string, epoch: number, add: number): number {
  const key = `${vaultId}:${epoch}`;
  const next = (state.frameCounters.get(key) ?? 0) + add;
  if (next > FRAME_CAP) throw new ApiError(409, "epoch_exhausted");
  state.frameCounters.set(key, next);
  return next;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "content-type": "application/json", "content-length": String(data.length) });
  res.end(data);
}

function base64Bytes(value: unknown, min: number, max: number, what: string): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new ApiError(400, "bad_request");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length < min || bytes.length > max) throw new ApiError(400, `bad_${what}`);
  return bytes;
}

function positive(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new ApiError(400, `bad_${what}`);
  return value;
}

function ids(value: unknown, what: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 1_000_000) throw new ApiError(400, `bad_${what}`);
  return value.map((item) => {
    if (typeof item !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(item)) throw new ApiError(400, `bad_${what}`);
    return item;
  });
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  try {
    const body = JSON.parse(raw.toString("utf8")) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return body as Record<string, unknown>;
  } catch {
    throw new ApiError(400, "bad_request");
  }
}

function bearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : null;
}

/** Resolve the request's account through the same three gates as the real server. */
async function accountFor(state: State, req: IncomingMessage): Promise<string> {
  const token = bearer(req);
  if (!token) throw new ApiError(401, "unauthorized");
  if (!state.auth) return state.accountId;
  let identity: unknown;
  try {
    identity = await state.auth.verify(token);
  } catch {
    throw new ApiError(401, "unauthorized");
  }
  const account = await state.auth.resolveAccount(identity);
  if (!account) throw new ApiError(403, "unknown_account");
  if (state.auth.isAllowlisted && !(await state.auth.isAllowlisted(account.id))) {
    throw new ApiError(403, "sync_not_allowed");
  }
  return account.id;
}

function sessionEntry(
  state: State,
  token: string,
  accountId: string,
): { deviceId: string; expiresAt: number } | null {
  const raw = Buffer.from(token, "base64");
  if (raw.length !== 32) return null;
  const session = state.deviceSessions.get(sha256Hex(raw));
  if (!session || session.expiresAt <= state.now().getTime()) return null;
  if (session.accountId !== accountId) return null;
  // A revoked device's sessions are dropped, but check the row too.
  const device = state.devices.get(session.deviceId);
  if (!device || device.accountId !== accountId) return null;
  return { deviceId: session.deviceId, expiresAt: session.expiresAt };
}

function verifyDeviceSession(state: State, token: string, accountId: string): string | null {
  return sessionEntry(state, token, accountId)?.deviceId ?? null;
}

function sessionDevice(state: State, req: IncomingMessage, accountId: string): string {
  if (state.deviceSession) {
    const id = state.deviceSession(req);
    if (!id) throw new ApiError(403, "device_session_required");
    return id;
  }
  const header = req.headers["x-gumply-device-session"];
  const token = typeof header === "string" ? header : "";
  const deviceId = verifyDeviceSession(state, token, accountId);
  if (!deviceId) throw new ApiError(403, "device_session_required");
  return deviceId;
}

const view = (device: Device): DeviceView => ({
  id: device.id,
  name: device.name,
  publicKey: b64(device.publicKey),
  authPublicKey: b64(device.authPublicKey),
  createdAt: device.createdAt,
});

function deviceSessionMessage(challenge: string, accountId: string, deviceId: string): Uint8Array {
  return new TextEncoder().encode(`gumply-device-session/v1\n${challenge}\n${accountId}\n${deviceId}`);
}

/** A server-to-client frame (never masked). `opcode` is the low nibble. */
function wsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const first = 0x80 | opcode;
  if (len < 126) return Buffer.concat([Buffer.from([first, len]), payload]);
  if (len < 65536) {
    const header = Buffer.alloc(4);
    header[0] = first;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = first;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function toSocketText(payload: string): Buffer {
  return wsFrame(0x1, Buffer.from(payload));
}

function wsCloseFrame(code: number): Buffer {
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code, 0);
  return wsFrame(0x8, payload);
}

/** Write, ignoring a socket that is already gone (its close event follows). */
function safeWrite(socket: Socket | Duplex, frame: Buffer): void {
  try {
    socket.write(frame);
  } catch {
    // Gone.
  }
}

/** Answer a WebSocket upgrade with an HTTP error, as the real server does. */
function wsReject(socket: Duplex, status: number, code: string): void {
  const body = JSON.stringify({ error: code });
  const reason = status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : "Bad Request";
  const response =
    `HTTP/1.1 ${status} ${reason}\r\n` +
    "content-type: application/json\r\n" +
    `content-length: ${Buffer.byteLength(body)}\r\n` +
    "connection: close\r\n\r\n" +
    body;
  // Defer past the 'upgrade' event tick, then end (not destroy) so it flushes.
  setImmediate(() => {
    try {
      socket.end(response);
    } catch {
      socket.destroy();
    }
  });
}

function notify(state: State, accountId: string, event: unknown): void {
  const sockets = state.socketsByAccount.get(accountId);
  if (!sockets) return;
  const frame = toSocketText(JSON.stringify(event));
  for (const socket of sockets) {
    try {
      socket.write(frame);
    } catch {
      // A dead socket is dropped on its close event.
    }
  }
}

// ---------------------------------------------------------------------------
// Commit / blob / snapshot rules (spec/sync-manifest §3–§5).
// ---------------------------------------------------------------------------

interface CommitInput {
  seq: number;
  epoch: number;
  clientCommitId: string;
  addsBlobs: string[];
  frame: Buffer;
}

function commit(state: State, vaultId: string, accountId: string, deviceId: string, input: CommitInput): { seq: number; repeated: boolean } {
  const vault = state.vaults.get(vaultId);
  if (!vault) throw new ApiError(404, "vault_not_found");
  const rows = state.commits.get(vaultId) ?? [];
  const repeated = rows.find((row) => row.clientCommitId === input.clientCommitId);
  if (repeated) {
    if (Buffer.compare(repeated.frame, input.frame) !== 0) throw new ApiError(409, "client_commit_id_reused");
    return { seq: repeated.seq, repeated: true };
  }
  if (input.epoch !== vault.currentKeyEpoch) throw new ApiError(409, "stale_epoch");
  try {
    if (frameEpoch(input.frame) !== input.epoch) throw new Error("epoch mismatch");
  } catch {
    throw new ApiError(400, "bad_frame");
  }
  const adds = [...new Set(input.addsBlobs)];
  const vaultBlobs = state.blobs.get(vaultId) ?? new Map();
  for (const blobId of adds) if (!vaultBlobs.has(blobId)) throw new ApiError(409, "missing_blob");
  if (input.seq !== vault.headSeq + 1) throw new ApiError(409, "stale", { head: vault.headSeq });
  reserveFrames(state, vaultId, input.epoch, 1);
  rows.push({
    seq: input.seq,
    epoch: input.epoch,
    author: { account: accountId, device: deviceId },
    clientCommitId: input.clientCommitId,
    addsBlobs: input.addsBlobs,
    frame: Buffer.from(input.frame),
  });
  state.commits.set(vaultId, rows);
  vault.headSeq = input.seq;
  return { seq: input.seq, repeated: false };
}

function listCommits(state: State, vaultId: string, after: number, limit: number) {
  const bounded = Math.min(500, Math.max(1, limit));
  const rows = (state.commits.get(vaultId) ?? []).filter((row) => row.seq > after).sort((a, b) => a.seq - b.seq).slice(0, bounded);
  const head = state.vaults.get(vaultId)?.headSeq ?? 0;
  const all = state.commits.get(vaultId) ?? [];
  const oldest = all.length === 0 ? head + 1 : Math.min(...all.map((row) => row.seq));
  if (after < oldest - 1) throw new ApiError(410, "pruned", { oldest });
  return {
    head,
    commits: rows.map((row) => ({ seq: row.seq, epoch: row.epoch, author: row.author, frame: b64(row.frame) })),
  };
}

function putSnapshot(
  state: State,
  vaultId: string,
  seq: number,
  input: { epoch: number; liveBlobs: string[]; container: Buffer },
): { created: boolean } {
  const vault = state.vaults.get(vaultId);
  if (!vault) throw new ApiError(404, "vault_not_found");
  let frames: number;
  try {
    frames = parseContainer(input.container, input.epoch).frames.length;
  } catch {
    throw new ApiError(400, "bad_container");
  }
  if (seq > vault.headSeq) throw new ApiError(409, "stale", { head: vault.headSeq });
  const bySeq = state.snapshots.get(vaultId) ?? new Map<number, SnapshotRow>();
  const existing = bySeq.get(seq);
  if (existing) {
    if (Buffer.compare(existing.container, input.container) !== 0) throw new ApiError(409, "snapshot_exists");
    return { created: false };
  }
  if (input.epoch !== vault.currentKeyEpoch) throw new ApiError(409, "stale_epoch");
  reserveFrames(state, vaultId, input.epoch, frames);
  bySeq.set(seq, { seq, epoch: input.epoch, container: Buffer.from(input.container), liveBlobs: [...new Set(input.liveBlobs)] });
  const kept = [...bySeq.keys()].sort((a, b) => b - a).slice(0, 3);
  for (const key of [...bySeq.keys()]) if (!kept.includes(key)) bySeq.delete(key);
  state.snapshots.set(vaultId, bySeq);
  return { created: true };
}

function latestSnapshot(state: State, vaultId: string): SnapshotRow | null {
  const bySeq = state.snapshots.get(vaultId);
  if (!bySeq || bySeq.size === 0) return null;
  const seq = Math.max(...bySeq.keys());
  return bySeq.get(seq) ?? null;
}

// ---------------------------------------------------------------------------
// Device-link relay (spec/sync-device-link §3).
// ---------------------------------------------------------------------------

function linkRow(state: State, accountId: string, rid: string, missingStatus: 404 | 409 = 409): LinkRow {
  const row = state.links.get(rid);
  if (!row || row.accountId !== accountId) {
    throw new ApiError(missingStatus, missingStatus === 404 ? "link_not_found" : "link_step_conflict");
  }
  if (row.expiresAt <= state.now().getTime()) {
    state.links.delete(rid);
    notify(state, accountId, { event: "link.updated", rid, step: row.step, outcome: "expired" });
    throw new ApiError(409, "link_expired");
  }
  return row;
}

function requireStep(row: LinkRow, step: LinkStep): void {
  if (row.step !== step) throw new ApiError(409, "link_step_conflict");
}

function toLinkView(row: LinkRow) {
  const maybe = (value: Buffer | null) => (value ? b64(value) : null);
  return {
    rid: row.rid,
    step: row.step,
    newDeviceId: row.newDeviceId,
    pkN: maybe(row.pkN),
    pkE: maybe(row.pkE),
    commitment: maybe(row.commitment),
    nN: maybe(row.nN),
    nE: maybe(row.nE),
    ct: maybe(row.ct),
    expiresAt: new Date(row.expiresAt).toISOString(),
  };
}

/** The link repository used both by the HTTP routes and the state-machine tests. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** Three mismatches within 24 h lock approval until the third + 24 h (spec/sync-device-link). */
function assertLinkUnlocked(state: State, accountId: string): void {
  const now = state.now().getTime();
  const times = (state.linkMismatches.get(accountId) ?? []).filter((t) => t > now - 2 * DAY_MS);
  let lockUntil = 0;
  for (let i = 0; i + 2 < times.length; i += 1) {
    if (times[i + 2]! - times[i]! <= DAY_MS) lockUntil = Math.max(lockUntil, times[i + 2]! + DAY_MS);
  }
  if (now < lockUntil) throw new ApiError(429, "link_locked");
}

function createLinkRepository(state: State, accountId: string) {
  const deviceInAccount = (deviceId: string) => state.devices.get(deviceId)?.accountId === accountId;
  return {
    create(newDeviceId: string, pkN: Uint8Array): { rid: string } {
      const now = state.now().getTime();
      if (!deviceInAccount(newDeviceId)) throw new ApiError(404, "device_not_found");
      if (keysFor(state, accountId).device.has(newDeviceId)) throw new ApiError(409, "device_already_wrapped");
      assertLinkUnlocked(state, accountId);
      // Expiry keeps only an audit row; drop this account's expired requests.
      for (const [rid, row] of [...state.links]) {
        if (row.accountId === accountId && row.expiresAt <= now) state.links.delete(rid);
      }
      const open = [...state.links.values()].filter((row) => row.accountId === accountId);
      if (open.some((row) => row.newDeviceId === newDeviceId)) throw new ApiError(429, "link_rate_limited");
      if (open.length >= 3) throw new ApiError(429, "link_rate_limited");
      const recent = (state.linkRequests.get(accountId) ?? []).filter((t) => t > now - 60 * 60 * 1000);
      if (recent.length >= 5) throw new ApiError(429, "link_rate_limited");
      recent.push(now);
      state.linkRequests.set(accountId, recent);
      const rid = randomUUID();
      const row: LinkRow = {
        rid,
        accountId,
        newDeviceId,
        existingDeviceId: null,
        pkN: Buffer.from(pkN),
        pkE: null,
        commitment: null,
        nN: null,
        nE: null,
        ct: null,
        step: "started",
        expiresAt: state.now().getTime() + LINK_DEADLINE_MS,
      };
      state.links.set(rid, row);
      notify(state, accountId, { event: "link.updated", rid, step: "started" });
      return { rid };
    },
    commit(rid: string, deviceId: string, pkE: Uint8Array, commitment: Uint8Array): void {
      const row = linkRow(state, accountId, rid);
      if (!deviceInAccount(deviceId)) throw new ApiError(404, "device_not_found");
      if (deviceId === row.newDeviceId) throw new ApiError(409, "link_step_conflict");
      if (!isEstablished(state, accountId, deviceId)) throw new ApiError(403, "device_not_established");
      requireStep(row, "started");
      row.existingDeviceId = deviceId;
      row.pkE = Buffer.from(pkE);
      row.commitment = Buffer.from(commitment);
      row.step = "committed";
      notify(state, accountId, { event: "link.updated", rid, step: "committed" });
    },
    nonce(rid: string, deviceId: string, nN: Uint8Array): void {
      const row = linkRow(state, accountId, rid);
      if (row.newDeviceId !== deviceId) throw new ApiError(409, "link_step_conflict");
      requireStep(row, "committed");
      row.nN = Buffer.from(nN);
      row.step = "nonce";
      notify(state, accountId, { event: "link.updated", rid, step: "nonce" });
    },
    reveal(rid: string, deviceId: string, nE: Uint8Array): void {
      const row = linkRow(state, accountId, rid);
      if (row.existingDeviceId !== deviceId) throw new ApiError(409, "link_step_conflict");
      requireStep(row, "nonce");
      row.nE = Buffer.from(nE);
      row.step = "revealed";
      notify(state, accountId, { event: "link.updated", rid, step: "revealed" });
    },
    payload(rid: string, deviceId: string, ct: Uint8Array): void {
      const row = linkRow(state, accountId, rid);
      if (row.existingDeviceId !== deviceId) throw new ApiError(409, "link_step_conflict");
      requireStep(row, "revealed");
      row.ct = Buffer.from(ct);
      row.step = "payload";
      notify(state, accountId, { event: "link.updated", rid, step: "payload" });
    },
    done(rid: string, deviceId: string): void {
      const row = linkRow(state, accountId, rid);
      if (row.newDeviceId !== deviceId) throw new ApiError(409, "link_step_conflict");
      requireStep(row, "payload");
      state.links.delete(rid);
      notify(state, accountId, { event: "link.updated", rid, step: row.step, outcome: "linked" });
    },
    cancel(rid: string, deviceId: string, reason: "mismatch" | "cancelled"): void {
      const row = linkRow(state, accountId, rid);
      const participant = deviceId === row.newDeviceId || deviceId === row.existingDeviceId;
      const mayRefuse = row.step === "started" && deviceInAccount(deviceId) && isEstablished(state, accountId, deviceId);
      if (!participant && !mayRefuse) throw new ApiError(404, "link_not_found");
      state.links.delete(rid);
      if (reason === "mismatch") {
        const times = state.linkMismatches.get(accountId) ?? [];
        times.push(state.now().getTime());
        state.linkMismatches.set(accountId, times);
      }
      notify(state, accountId, { event: "link.updated", rid, step: row.step, outcome: reason });
    },
    view(rid: string, deviceId: string): unknown {
      const row = linkRow(state, accountId, rid, 404);
      if (!deviceInAccount(deviceId)) throw new ApiError(404, "link_not_found");
      return toLinkView(row);
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP routing.
// ---------------------------------------------------------------------------

async function handle(state: State, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const segments = url.pathname.split("/").filter(Boolean);
  const method = req.method ?? "GET";

  if (segments[0] === "healthz") return json(res, 200, { status: "ok" });
  if (segments[0] === "readyz") return json(res, 200, { status: "ready" });

  if (segments[0] !== "api") throw new ApiError(404, "not_found");

  // Fault injection: answer one matched request with the retryable 503 the
  // real server returns on a deadlock, so the client's retry path is exercised.
  const retryPath = state.faults?.retryOnceOnPath;
  if (retryPath && url.pathname === retryPath && !state.retryServed.has(url.pathname)) {
    state.retryServed.add(url.pathname);
    throw new ApiError(503, "retry");
  }

  const accountId = await accountFor(state, req);
  const seg = segments.slice(1);

  // ---- /api/me ----
  // A browser WebSocket cannot send headers; it takes a one-time ticket instead.
  if (seg.length === 2 && seg[0] === "ws" && seg[1] === "ticket" && method === "POST") {
    const deviceId = sessionDevice(state, req, accountId);
    const sessionHeader = req.headers["x-gumply-device-session"];
    const sessionToken = typeof sessionHeader === "string" ? sessionHeader : "";
    const session = state.deviceSession ? null : sessionEntry(state, sessionToken, accountId);
    const ticket = randomBytes(32).toString("base64url");
    state.wsTickets.set(sha256Hex(Buffer.from(ticket)), {
      accountId,
      deviceId,
      expiresAt: state.now().getTime() + 30_000,
      sessionExpiresAt: session?.expiresAt ?? null,
    });
    // Prune expired tickets opportunistically; never log the value.
    for (const [hash, row] of state.wsTickets) if (row.expiresAt <= state.now().getTime()) state.wsTickets.delete(hash);
    return json(res, 201, { ticket });
  }

  if (seg.length === 1 && seg[0] === "me") return json(res, 200, { accountId });

  // ---- /api/account/... ----
  if (seg[0] === "account") {
    const keys = keysFor(state, accountId);
    if (seg[1] === "public-key") {
      if (method === "GET") return json(res, 200, { publicKey: keys.accountPublic ? b64(keys.accountPublic) : null });
      if (method === "PUT") {
        const deviceId = sessionDevice(state, req, accountId);
        void deviceId;
        const body = await readJson(req);
        const publicKey = base64Bytes(body.publicKey, 32, 32, "public_key");
        if (keys.accountPublic) {
          if (Buffer.compare(keys.accountPublic, publicKey) !== 0) throw new ApiError(409, "account_key_exists");
        } else {
          keys.accountPublic = publicKey;
        }
        return json(res, 200, { ok: true });
      }
    }
    if (seg[1] === "recovery") {
      if (method === "GET") return json(res, 200, { blob: keys.recovery ? b64(keys.recovery) : null });
      if (method === "PUT") {
        const deviceId = sessionDevice(state, req, accountId);
        const body = await readJson(req);
        const blob = base64Bytes(body.blob, 1, 4096, "wrapping");
        if (keys.recovery !== undefined && !isEstablished(state, accountId, deviceId)) {
          throw new ApiError(403, "device_not_established");
        }
        if (keys.recovery === undefined && keys.accountPublic === undefined) {
          throw new ApiError(409, "account_public_key_required");
        }
        keys.recovery = blob;
        return json(res, 200, { ok: true });
      }
    }
  }

  // ---- /api/accounts... (M1 lookup) ----
  if (seg[0] === "accounts" && seg[1] === "lookup" && method === "GET") {
    sessionDevice(state, req, accountId);
    if (!ownsAnyVault(state, accountId)) throw new ApiError(403, "vault_role_required");
    const email = url.searchParams.get("email");
    if (!email || email.length > 320) throw new ApiError(400, "bad_request");
    for (const candidate of state.accounts) {
      const candidateEmail = state.emails.get(candidate);
      if (!candidateEmail || candidateEmail.toLowerCase() !== email.toLowerCase()) continue;
      const allowed = state.auth?.isAllowlisted ? await state.auth.isAllowlisted(candidate) : true;
      const publicKey = keysFor(state, candidate).accountPublic;
      if (allowed && publicKey) return json(res, 200, { accountId: candidate, publicKey: b64(publicKey) });
    }
    throw new ApiError(404, "account_not_found");
  }

  // ---- /api/invites... (M1) ----
  if (seg[0] === "invites") {
    if (seg.length === 1 && method === "GET") {
      sessionDevice(state, req, accountId);
      const invites = [...state.invites.values()]
        .filter((invite) => invite.accountId === accountId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((invite) => {
          const publicKey = keysFor(state, invite.invitedBy).accountPublic;
          return {
            id: invite.id,
            vaultId: invite.vaultId,
            accountId: invite.accountId,
            role: invite.role,
            invitedBy: invite.invitedBy,
            inviterEmail: state.emails.get(invite.invitedBy) ?? null,
            inviterPublicKey: publicKey ? b64(publicKey) : null,
            createdAt: invite.createdAt,
          };
        });
      return json(res, 200, { invites });
    }
    const inviteId = seg[1] ?? "";
    if (seg[2] === "accept" && method === "POST") {
      sessionDevice(state, req, accountId);
      const invite = state.invites.get(inviteId);
      if (!invite || invite.accountId !== accountId) throw new ApiError(404, "invite_not_found");
      state.memberStates.get(invite.vaultId)?.set(accountId, "active");
      state.invites.delete(inviteId);
      for (const member of activeMembersOf(state, invite.vaultId)) {
        notify(state, member, { event: "vault.members", vault: invite.vaultId });
      }
      return json(res, 200, { vaultId: invite.vaultId, role: invite.role });
    }
    if (seg[2] === "decline" && method === "POST") {
      sessionDevice(state, req, accountId);
      const invite = state.invites.get(inviteId);
      if (!invite || invite.accountId !== accountId) throw new ApiError(404, "invite_not_found");
      dropMember(state, invite.vaultId, accountId);
      notify(state, accountId, { event: "invite.revoked", inviteId });
      return json(res, 200, { ok: true });
    }
  }

  // ---- /api/devices... ----
  if (seg[0] === "devices") {
    if (seg.length === 1) {
      if (method === "POST") {
        const body = await readJson(req);
        if (typeof body.name !== "string" || body.name.length === 0 || body.name.length > 200) {
          throw new ApiError(400, "bad_request");
        }
        const publicKey = base64Bytes(body.publicKey, 1, 128, "public_key");
        const authPublicKey = base64Bytes(body.authPublicKey, 32, 32, "auth_public_key");
        const device: Device = {
          id: randomUUID(),
          accountId,
          name: body.name,
          publicKey,
          authPublicKey,
          createdAt: state.now().toISOString(),
          establishedAt: null,
        };
        state.devices.set(device.id, device);
        return json(res, 201, view(device));
      }
      if (method === "GET") {
        sessionDevice(state, req, accountId);
        const devices = [...state.devices.values()]
          .filter((device) => device.accountId === accountId)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        return json(res, 200, { devices: devices.map(view) });
      }
    }
    const deviceId = seg[1] ?? "";
    const device = state.devices.get(deviceId);
    // challenge + session do not need an existing session, only the account.
    if (seg[2] === "challenge" && method === "POST") {
      if (!device || device.accountId !== accountId || device.authPublicKey.length === 0) throw new ApiError(404, "device_not_found");
      const challenge = randomBytes(32);
      const expiresAt = state.now().getTime() + CHALLENGE_MS;
      state.deviceChallenges.set(b64(challenge), { deviceId, accountId, expiresAt });
      return json(res, 200, { challenge: b64(challenge), expiresAt: new Date(expiresAt).toISOString() });
    }
    if (seg[2] === "session" && method === "POST") {
      if (!device || device.accountId !== accountId) throw new ApiError(401, "invalid_device_signature");
      const body = await readJson(req);
      if (typeof body.challenge !== "string") throw new ApiError(400, "bad_request");
      const signature = base64Bytes(body.signature, 1, 256, "signature");
      const challenge = state.deviceChallenges.get(body.challenge);
      if (!challenge || challenge.deviceId !== deviceId || challenge.expiresAt <= state.now().getTime()) {
        throw new ApiError(401, "invalid_device_signature");
      }
      state.deviceChallenges.delete(body.challenge);
      const ok = await verifyEd25519(device.authPublicKey, deviceSessionMessage(body.challenge, accountId, deviceId), signature);
      if (!ok) throw new ApiError(401, "invalid_device_signature");
      const token = randomBytes(32);
      const expiresAt = state.now().getTime() + SESSION_MS;
      state.deviceSessions.set(sha256Hex(token), { deviceId, accountId, expiresAt });
      return json(res, 200, { token: b64(token), expiresAt: new Date(expiresAt).toISOString() });
    }
    if (seg[2] === "establish" && seg[3] === "challenge" && method === "POST") {
      sessionDevice(state, req, accountId);
      if (!device || device.accountId !== accountId) throw new ApiError(404, "device_not_found");
      const publicKey = keysFor(state, accountId).accountPublic;
      if (!publicKey) throw new ApiError(404, "device_not_found");
      const challenge = await generateEstablishChallenge();
      const serverPrivate = new Uint8Array(await crypto.subtle.exportKey("pkcs8", challenge.serverPrivateKey as never));
      const challengeId = randomUUID();
      const expiresAt = state.now().getTime() + CHALLENGE_MS;
      state.deviceKeyChallenges.set(challengeId, {
        deviceId,
        accountId,
        serverPrivateKey: serverPrivate,
        serverPublicKey: challenge.serverPublicKey,
        nonce: challenge.nonce,
        expiresAt,
      });
      return json(res, 200, {
        challengeId,
        serverEphemeralPub: b64(challenge.serverPublicKey),
        nonce: b64(challenge.nonce),
      });
    }
    if (seg[2] === "establish" && seg[3] === "proof" && method === "POST") {
      sessionDevice(state, req, accountId);
      const body = await readJson(req);
      if (typeof body.challengeId !== "string") throw new ApiError(400, "bad_request");
      const response = base64Bytes(body.response, 1, 128, "response");
      const challenge = state.deviceKeyChallenges.get(body.challengeId);
      if (!challenge || challenge.deviceId !== deviceId || challenge.accountId !== accountId || challenge.expiresAt <= state.now().getTime()) {
        throw new ApiError(401, "invalid_key_proof");
      }
      state.deviceKeyChallenges.delete(body.challengeId);
      const accountPublicKey = keysFor(state, accountId).accountPublic;
      if (!accountPublicKey) throw new ApiError(401, "invalid_key_proof");
      const serverPrivate = await crypto.subtle.importKey(
        "pkcs8",
        challenge.serverPrivateKey as unknown as ArrayBuffer,
        { name: "X25519" },
        false,
        ["deriveBits"],
      );
      const valid = await verifyEstablishmentProof({
        serverPrivateKey: serverPrivate,
        serverPublicKey: challenge.serverPublicKey,
        accountPublicKey,
        accountId,
        deviceId,
        nonce: challenge.nonce,
        challengeId: body.challengeId,
        proof: response,
      });
      if (!valid) throw new ApiError(401, "invalid_key_proof");
      if (device) device.establishedAt = state.now().toISOString();
      return json(res, 200, { established: true });
    }
    if (seg[2] === "wrapping") {
      const sessionId = sessionDevice(state, req, accountId);
      if (deviceId !== sessionId) throw new ApiError(403, "device_wrapping_own_only");
      const keys = keysFor(state, accountId);
      if (method === "GET") return json(res, 200, { blob: keys.device.get(deviceId) ? b64(keys.device.get(deviceId)!) : null });
      if (method === "PUT") {
        if (!isEstablished(state, accountId, deviceId)) throw new ApiError(403, "device_not_established");
        const body = await readJson(req);
        keys.device.set(deviceId, base64Bytes(body.blob, 1, 4096, "wrapping"));
        return json(res, 200, { ok: true });
      }
    }
    if (seg.length === 2 && method === "DELETE") {
      const sessionId = sessionDevice(state, req, accountId);
      if (deviceId !== sessionId && !isEstablished(state, accountId, sessionId)) {
        throw new ApiError(403, "device_not_established");
      }
      if (!device || device.accountId !== accountId) throw new ApiError(404, "device_not_found");
      state.devices.delete(deviceId);
      // Drop the device's sessions and links, and close its live sockets.
      for (const [hash, session] of [...state.deviceSessions]) {
        if (session.deviceId === deviceId) state.deviceSessions.delete(hash);
      }
      for (const [rid, row] of [...state.links]) {
        if (row.newDeviceId === deviceId || row.existingDeviceId === deviceId) state.links.delete(rid);
      }
      const sockets = state.socketsByDevice.get(deviceId);
      if (sockets) {
        for (const socket of sockets) {
          safeWrite(socket, wsCloseFrame(4401));
          socket.end?.();
        }
        state.socketsByDevice.delete(deviceId);
      }
      return json(res, 200, { ok: true });
    }
  }

  // ---- /api/vaults... ----
  if (seg[0] === "vaults") {
    if (seg.length === 1) {
      if (method === "POST") {
        sessionDevice(state, req, accountId);
        const id = randomUUID();
        state.vaults.set(id, { id, currentKeyEpoch: 1, headSeq: 0 });
        setMember(state, id, accountId, "owner", "active");
        state.commits.set(id, []);
        return json(res, 201, { id, role: "owner", keyEpoch: 1 });
      }
      if (method === "GET") {
        const vaults = [...state.vaults.values()]
          .filter((vault) => memberStateOf(state, vault.id, accountId) === "active")
          .map((vault) => ({ id: vault.id, role: roleOf(state, vault.id, accountId), keyEpoch: vault.currentKeyEpoch }));
        return json(res, 200, { vaults });
      }
    }
    const vaultId = seg[1] ?? "";
    if (seg.length === 2 && method === "GET") {
      requireRole(state, vaultId, accountId, "read");
      const vault = state.vaults.get(vaultId)!;
      return json(res, 200, { id: vault.id, role: roleOf(state, vaultId, accountId), keyEpoch: vault.currentKeyEpoch });
    }
    if (seg[2] === "rotate" && method === "POST") {
      const deviceId = sessionDevice(state, req, accountId);
      requireRole(state, vaultId, accountId, "owner");
      if (!isEstablished(state, accountId, deviceId)) throw new ApiError(403, "device_not_established");
      const body = await readJson(req);
      const from = body.from;
      if (typeof from !== "number" || !Number.isInteger(from) || from < 1) throw new ApiError(400, "bad_request");
      if (!Array.isArray(body.wrappings)) throw new ApiError(400, "bad_request");
      const wrappings = body.wrappings.map((item) => {
        const row = item as { member?: unknown; blob?: unknown };
        if (typeof row.member !== "string") throw new ApiError(400, "bad_request");
        return { member: row.member, blob: base64Bytes(row.blob, 1, 4096, "wrapping") };
      });
      const vault = state.vaults.get(vaultId);
      if (!vault) throw new ApiError(404, "vault_not_found");
      if (vault.currentKeyEpoch !== from) throw new ApiError(409, "epoch_conflict");
      const members = membersOf(state, vaultId);
      const supplied = new Set(wrappings.map((row) => row.member));
      if (supplied.size !== wrappings.length || supplied.size !== members.length || !members.every((member) => supplied.has(member))) {
        throw new ApiError(400, "wrappings_incomplete");
      }
      const nextEpoch = from + 1;
      // A rotate must not silently replace a wrapping already written for the
      // target epoch (the real server's unique row rejects it).
      for (const item of wrappings) {
        if (state.wrappings.has(`${vaultId}:${nextEpoch}:${item.member}`)) {
          throw new ApiError(409, "wrapping_exists");
        }
      }
      vault.currentKeyEpoch = nextEpoch;
      for (const item of wrappings) {
        state.wrappings.set(`${vaultId}:${nextEpoch}:${item.member}`, item.blob);
      }
      return json(res, 200, { id: vaultId, keyEpoch: vault.currentKeyEpoch });
    }
    if (seg[2] === "wrappings") {
      const epoch = Number(seg[3]);
      if (!Number.isInteger(epoch) || epoch < 1) throw new ApiError(400, "bad_request");
      const member = seg[4];
      if (member !== undefined && method === "PUT") {
        // Owner writes another (active or pending) member's wrapping.
        const deviceId = sessionDevice(state, req, accountId);
        requireRole(state, vaultId, accountId, "owner");
        if (!isEstablished(state, accountId, deviceId)) throw new ApiError(403, "device_not_established");
        if (!memberStateOf(state, vaultId, member)) throw new ApiError(404, "member_not_found");
        const body = await readJson(req);
        state.wrappings.set(`${vaultId}:${epoch}:${member}`, base64Bytes(body.blob, 1, 4096, "wrapping"));
        return json(res, 200, { ok: true });
      }
      if (method === "GET") {
        sessionDevice(state, req, accountId);
        // A pending invitee may read only its own wrapping; an active member needs 'read'.
        if (!memberStateOf(state, vaultId, accountId)) throw new ApiError(404, "vault_not_found");
        const blob = state.wrappings.get(`${vaultId}:${epoch}:${accountId}`);
        return json(res, 200, { blob: blob ? b64(blob) : null });
      }
      if (method === "PUT") {
        const deviceId = sessionDevice(state, req, accountId);
        // Any ACTIVE member may write its own wrapping, whatever its role
        // (a read member still re-wraps an epoch to itself). Pending gets 404.
        if (memberStateOf(state, vaultId, accountId) !== "active") throw new ApiError(404, "vault_not_found");
        if (!isEstablished(state, accountId, deviceId)) throw new ApiError(403, "device_not_established");
        const body = await readJson(req);
        state.wrappings.set(`${vaultId}:${epoch}:${accountId}`, base64Bytes(body.blob, 1, 4096, "wrapping"));
        return json(res, 200, { ok: true });
      }
    }
    if (seg[2] === "commits") {
      if (method === "POST") {
        const deviceId = sessionDevice(state, req, accountId);
        requireRole(state, vaultId, accountId, "edit");
        const body = await readJson(req);
        const seq = positive(body.seq, "seq");
        const epoch = positive(body.epoch, "epoch");
        if (typeof body.clientCommitId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(body.clientCommitId)) {
          throw new ApiError(400, "bad_client_commit_id");
        }
        const frame = base64Bytes(body.frame, 1, MAX_COMMIT_FRAME, "frame");
        const result = commit(state, vaultId, accountId, deviceId, {
          seq,
          epoch,
          clientCommitId: body.clientCommitId,
          addsBlobs: ids(body.addsBlobs, "adds_blobs"),
          frame,
        });
        if (!result.repeated) {
          for (const member of activeMembersOf(state, vaultId)) {
            notify(state, member, { event: "vault.updated", vault: vaultId, seq: result.seq });
          }
        }
        return json(res, result.repeated ? 200 : 201, { seq: result.seq });
      }
      if (method === "GET") {
        sessionDevice(state, req, accountId);
        requireRole(state, vaultId, accountId, "read");
        const after = Number(url.searchParams.get("after") ?? "0");
        const limit = Number(url.searchParams.get("limit") ?? "500");
        if (!Number.isInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1) {
          throw new ApiError(400, "bad_request");
        }
        return json(res, 200, listCommits(state, vaultId, after, limit));
      }
    }
    if (seg[2] === "snapshots") {
      if (seg[3] === "latest" && method === "GET") {
        sessionDevice(state, req, accountId);
        requireRole(state, vaultId, accountId, "read");
        const snapshot = latestSnapshot(state, vaultId);
        if (!snapshot) throw new ApiError(404, "snapshot_not_found");
        return json(res, 200, { seq: snapshot.seq, epoch: snapshot.epoch, container: b64(snapshot.container) });
      }
      if (seg[3] !== "latest" && method === "PUT") {
        sessionDevice(state, req, accountId);
        requireRole(state, vaultId, accountId, "edit");
        const seq = positive(Number(seg[3]), "seq");
        const body = await readJson(req);
        const epoch = positive(body.epoch, "epoch");
        const container = base64Bytes(body.container, 1, MAX_SNAPSHOT, "container");
        const result = putSnapshot(state, vaultId, seq, { epoch, liveBlobs: ids(body.liveBlobs, "live_blobs"), container });
        return json(res, result.created ? 201 : 200, { seq });
      }
    }
    if (seg[2] === "blobs") {
      const blobId = seg[3] ?? "";
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(blobId)) throw new ApiError(400, "bad_blob_id");
      if (method === "PUT") {
        sessionDevice(state, req, accountId);
        requireRole(state, vaultId, accountId, "edit");
        const rawEpoch = req.headers["x-gumply-epoch"];
        const epoch = Number(typeof rawEpoch === "string" ? rawEpoch : "");
        if (!Number.isInteger(epoch) || epoch < 1) throw new ApiError(400, "bad_epoch");
        const contentLengthRaw = req.headers["content-length"];
        const contentLength = contentLengthRaw === undefined ? undefined : Number(contentLengthRaw);
        if (contentLength !== undefined && (!Number.isInteger(contentLength) || contentLength < 0)) {
          throw new ApiError(400, "bad_request");
        }
        if (contentLength !== undefined && contentLength > MAX_BLOB_BYTES) throw new ApiError(413, "blob_too_large");
        const bytes = await readBody(req);
        if (bytes.length > MAX_BLOB_BYTES) throw new ApiError(413, "blob_too_large");
        let frames: number;
        try {
          frames = parseContainer(bytes, epoch).frames.length;
        } catch {
          throw new ApiError(400, "bad_container");
        }
        const digest = sha256Hex(bytes);
        const vaultBlobs = state.blobs.get(vaultId) ?? new Map();
        state.blobs.set(vaultId, vaultBlobs);
        const existing = vaultBlobs.get(blobId);
        if (existing) {
          if (existing.digest !== digest || existing.size !== bytes.length) throw new ApiError(409, "blob_exists");
          return json(res, 200, { size: bytes.length, frames });
        }
        const vault = state.vaults.get(vaultId);
        if (!vault) throw new ApiError(404, "vault_not_found");
        if (epoch !== vault.currentKeyEpoch) throw new ApiError(409, "stale_epoch");
        if ((state.frameCounters.get(`${vaultId}:${epoch}`) ?? 0) + frames > FRAME_CAP) {
          throw new ApiError(409, "epoch_exhausted");
        }
        vaultBlobs.set(blobId, { epoch, size: bytes.length, frames, digest, bytes: Buffer.from(bytes) });
        reserveFrames(state, vaultId, epoch, frames);
        return json(res, 201, { size: bytes.length, frames });
      }
      if (method === "GET" || method === "HEAD") {
        sessionDevice(state, req, accountId);
        requireRole(state, vaultId, accountId, "read");
        const existing = state.blobs.get(vaultId)?.get(blobId);
        if (!existing) throw new ApiError(404, "blob_not_found");
        if (method === "HEAD") {
          res.writeHead(200, { "content-length": String(existing.size), "x-gumply-epoch": String(existing.epoch) });
          res.end();
          return;
        }
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(existing.size),
          "x-gumply-epoch": String(existing.epoch),
        });
        res.end(existing.bytes);
        return;
      }
    }
    if (seg[2] === "invites") {
      const inviteId = seg[3];
      if (!inviteId && method === "POST") {
        const deviceId = sessionDevice(state, req, accountId);
        requireRole(state, vaultId, accountId, "owner");
        if (!isEstablished(state, accountId, deviceId)) throw new ApiError(403, "device_not_established");
        const body = await readJson(req);
        if (typeof body.accountId !== "string" || body.accountId.length === 0) throw new ApiError(400, "bad_request");
        if (body.role !== "edit" && body.role !== "read") throw new ApiError(400, "bad_request");
        const invitee = body.accountId;
        // Same predicate as lookup: allowlisted, with a key; one identical 404 otherwise.
        const allowed = state.auth?.isAllowlisted ? await state.auth.isAllowlisted(invitee) : true;
        if (!state.accounts.has(invitee) || !allowed || !keysFor(state, invitee).accountPublic) {
          throw new ApiError(404, "account_not_found");
        }
        if (state.members.get(vaultId)?.has(invitee)) throw new ApiError(409, "already_member");
        setMember(state, vaultId, invitee, body.role, "pending");
        const id = randomUUID();
        state.invites.set(id, {
          id,
          vaultId,
          accountId: invitee,
          role: body.role,
          invitedBy: accountId,
          createdAt: state.now().toISOString(),
        });
        notify(state, invitee, { event: "invite.created", inviteId: id });
        return json(res, 201, { inviteId: id });
      }
      if (inviteId && method === "DELETE") {
        sessionDevice(state, req, accountId);
        requireRole(state, vaultId, accountId, "owner");
        const invite = state.invites.get(inviteId);
        if (!invite || invite.vaultId !== vaultId) throw new ApiError(404, "invite_not_found");
        dropMember(state, vaultId, invite.accountId);
        notify(state, invite.accountId, { event: "invite.revoked", inviteId });
        return json(res, 200, { ok: true });
      }
    }
    if (seg[2] === "members") {
      const member = seg[3];
      if (!member && method === "GET") {
        sessionDevice(state, req, accountId);
        requireRole(state, vaultId, accountId, "read");
        const members = [...(state.members.get(vaultId)?.entries() ?? [])].map(([account, role]) => {
          const memberState = memberStateOf(state, vaultId, account);
          // M1-9: a pending row carries the invite id so the owner can revoke it.
          const inviteId = memberState === "pending"
            ? [...state.invites.values()].find((invite) => invite.vaultId === vaultId && invite.accountId === account)?.id ?? null
            : null;
          return {
            accountId: account,
            role,
            state: memberState,
            email: state.emails.get(account) ?? null,
            ...(inviteId ? { inviteId } : {}),
          };
        });
        return json(res, 200, { members });
      }
      if (member && method === "PATCH") {
        sessionDevice(state, req, accountId);
        requireRole(state, vaultId, accountId, "owner");
        const body = await readJson(req);
        if (body.role !== "edit" && body.role !== "read") throw new ApiError(400, "bad_request");
        if (state.members.get(vaultId)?.get(member) === undefined) throw new ApiError(404, "member_not_found");
        if (state.members.get(vaultId)?.get(member) === "owner") throw new ApiError(404, "member_not_found");
        if (memberStateOf(state, vaultId, member) !== "active") throw new ApiError(404, "member_not_found");
        state.members.get(vaultId)!.set(member, body.role);
        for (const m of activeMembersOf(state, vaultId)) notify(state, m, { event: "vault.members", vault: vaultId });
        return json(res, 200, { ok: true });
      }
      if (member && method === "DELETE") {
        sessionDevice(state, req, accountId);
        const callerRole = roleOf(state, vaultId, accountId);
        if (!callerRole) throw new ApiError(404, "vault_not_found");
        if (callerRole === "owner") {
          if (member === accountId) throw new ApiError(400, "owner_cannot_leave");
        } else if (member !== accountId) {
          throw new ApiError(403, "vault_role_required");
        }
        const targetRole = state.members.get(vaultId)?.get(member);
        const targetState = memberStateOf(state, vaultId, member);
        if (!targetRole || targetRole === "owner" || !targetState) throw new ApiError(404, "member_not_found");
        const inviteId = [...state.invites.values()].find((i) => i.vaultId === vaultId && i.accountId === member)?.id ?? null;
        dropMember(state, vaultId, member);
        if (targetState === "pending" && inviteId) notify(state, member, { event: "invite.revoked", inviteId });
        closeAccountSockets(state, member);
        for (const m of activeMembersOf(state, vaultId)) notify(state, m, { event: "vault.members", vault: vaultId });
        return json(res, 200, { ok: true });
      }
    }
  }

  // ---- /api/link... ----
  if (seg[0] === "link") {
    const deviceId = sessionDevice(state, req, accountId);
    const links = createLinkRepository(state, accountId);
    if (seg.length === 1 && method === "POST") {
      const body = await readJson(req);
      const pkN = base64Bytes(body.pkN, 32, 32, "public_key");
      return json(res, 201, links.create(deviceId, pkN));
    }
    const rid = seg[1] ?? "";
    if (seg.length === 2 && method === "GET") return json(res, 200, links.view(rid, deviceId));
    const action = seg[2];
    if (method === "POST") {
      if (action === "commit") {
        const body = await readJson(req);
        links.commit(rid, deviceId, base64Bytes(body.pkE, 32, 32, "public_key"), base64Bytes(body.C, 32, 32, "commitment"));
        return json(res, 200, { ok: true });
      }
      if (action === "nonce") {
        const body = await readJson(req);
        links.nonce(rid, deviceId, base64Bytes(body.nN, 32, 32, "nonce"));
        return json(res, 200, { ok: true });
      }
      if (action === "reveal") {
        const body = await readJson(req);
        links.reveal(rid, deviceId, base64Bytes(body.nE, 32, 32, "nonce"));
        return json(res, 200, { ok: true });
      }
      if (action === "payload") {
        const body = await readJson(req);
        links.payload(rid, deviceId, base64Bytes(body.ct, 1, 4096, "payload"));
        return json(res, 200, { ok: true });
      }
      if (action === "done") {
        links.done(rid, deviceId);
        return json(res, 200, { ok: true });
      }
      if (action === "cancel") {
        const body = await readJson(req);
        const reason = body.reason === "mismatch" ? "mismatch" : body.reason === "cancelled" ? "cancelled" : null;
        if (!reason) throw new ApiError(400, "bad_request");
        links.cancel(rid, deviceId, reason);
        return json(res, 200, { ok: true });
      }
    }
  }

  throw new ApiError(404, "not_found");
}

// ---------------------------------------------------------------------------
// Lifecycle + public helpers.
// ---------------------------------------------------------------------------

export async function startTestSyncServer(options: TestServerOptions = {}): Promise<TestSyncServer> {
  const accountId = options.accountId ?? randomUUID();
  const state: State = {
    accountId,
    auth: options.auth,
    deviceSession: options.deviceSession,
    faults: options.faults,
    retryServed: new Set(),
    now: options.now ?? (() => new Date()),
    accounts: new Set([accountId]),
    devices: new Map(),
    deviceChallenges: new Map(),
    deviceSessions: new Map(),
    wsTickets: new Map(),
    socketExpiries: new WeakMap(),
    deviceKeyChallenges: new Map(),
    keys: new Map(),
    emails: new Map(),
    vaults: new Map(),
    members: new Map(),
    memberStates: new Map(),
    invites: new Map(),
    wrappings: new Map(),
    commits: new Map(),
    frameCounters: new Map(),
    snapshots: new Map(),
    blobs: new Map(),
    links: new Map(),
    linkMismatches: new Map(),
    linkRequests: new Map(),
    socketsByAccount: new Map(),
    socketsByDevice: new Map(),
    wsIdentity: new Map(),
    wsBuffers: new Map(),
    liveSessions: new Map(),
    liveFileIndex: new Map(),
    liveBySocket: new Map(),
  };

  const server = createServer((req, res) => {
    void handle(state, req, res).catch((error: unknown) => {
      if (error instanceof ApiError) return json(res, error.status, { error: error.code, ...(error.details ?? {}) });
      json(res, 500, { error: "internal" });
    });
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/api/ws") {
      socket.destroy();
      return;
    }
    void (async () => {
      // A valid one-time ticket authenticates exactly like the headers; it is
      // consumed here and never logged.
      const ticket = url.searchParams.get("ticket");
      let account: string;
      let entry: { deviceId: string; expiresAt: number | null } | null = null;
      if (ticket !== null) {
        const hash = sha256Hex(Buffer.from(ticket));
        const row = state.wsTickets.get(hash);
        state.wsTickets.delete(hash);
        if (!row || row.expiresAt <= state.now().getTime()) {
          wsReject(socket, 401, "unauthorized");
          return;
        }
        const device = state.devices.get(row.deviceId);
        if (!device || device.accountId !== row.accountId) {
          wsReject(socket, 401, "unauthorized");
          return;
        }
        if (state.auth?.isAllowlisted && !(await state.auth.isAllowlisted(row.accountId))) {
          wsReject(socket, 403, "sync_not_allowed");
          return;
        }
        account = row.accountId;
        entry = ticketSocketEntry(row);
      } else {
        // The same token + allowlist gate as `/api/*`, answered with HTTP statuses.
        try {
          account = await accountFor(state, req);
        } catch (error) {
          if (error instanceof ApiError) wsReject(socket, error.status, error.code);
          else wsReject(socket, 500, "internal");
          return;
        }
        if (!state.deviceSession) {
          const header = req.headers["x-gumply-device-session"];
          const token = typeof header === "string" ? header : "";
          entry = sessionEntry(state, token, account);
          if (!entry) {
            wsReject(socket, 403, "device_session_required");
            return;
          }
        }
      }
      const key = req.headers["sec-websocket-key"];
      if (typeof key !== "string") {
        wsReject(socket, 400, "bad_request");
        return;
      }
      const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const ws = socket as unknown as Socket;
      let sockets = state.socketsByAccount.get(account);
      if (!sockets) {
        sockets = new Set();
        state.socketsByAccount.set(account, sockets);
      }
      sockets.add(ws);
      const deviceId = entry?.deviceId ?? null;
      let deviceSockets: Set<Socket> | undefined;
      if (deviceId) {
        deviceSockets = state.socketsByDevice.get(deviceId);
        if (!deviceSockets) {
          deviceSockets = new Set();
          state.socketsByDevice.set(deviceId, deviceSockets);
        }
        deviceSockets.add(ws);
      }
      const forget = () => {
        handleLiveClose(state, ws);
        sockets?.delete(ws);
        if (sockets?.size === 0) state.socketsByAccount.delete(account);
        if (deviceSockets) {
          deviceSockets.delete(ws);
          if (deviceSockets.size === 0 && deviceId) state.socketsByDevice.delete(deviceId);
        }
      };
      state.wsIdentity.set(ws, { account, device: deviceId ?? "" });
      // A peer that goes away mid-write must not raise an unhandled EPIPE.
      ws.on("error", forget);
      ws.on("close", forget);
      // The HTTP server keeps half-open sockets: a client gone with a FIN would stay in its rooms
      // until a write to it failed. A real WebSocket server closes then, as `ws` does.
      ws.on("end", () => {
        forget();
        ws.destroy();
      });
      // Binary frames are live messages; text is unused; answer close and ping.
      ws.on("data", (chunk: Buffer) => wsParseFrames(state, ws, chunk));
      state.socketExpiries.set(ws, entry?.expiresAt ?? null);
      if (entry && entry.expiresAt !== null) {
        const delay = Math.max(0, entry.expiresAt - state.now().getTime());
        const timer = setTimeout(() => {
          safeWrite(ws, wsCloseFrame(4401));
          ws.end?.();
        }, delay);
        timer.unref?.();
      }
      ws.write(toSocketText(JSON.stringify({ status: "ok" })));
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1");
  });
  const address = server.address() as AddressInfo;

  const liveSweep = setInterval(() => sweepLiveSessions(state), 60_000);
  liveSweep.unref?.();

  const api: TestSyncServer = {
    host: "127.0.0.1",
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    accountId,

    async close() {
      clearInterval(liveSweep);
      for (const sockets of state.socketsByAccount.values()) for (const socket of sockets) socket.destroy();
      state.socketsByAccount.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },

    createAccount(id = randomUUID()) {
      state.accounts.add(id);
      return id;
    },

    createVault(owner = accountId) {
      const id = randomUUID();
      state.vaults.set(id, { id, currentKeyEpoch: 1, headSeq: 0 });
      setMember(state, id, owner, "owner", "active");
      state.commits.set(id, []);
      return id;
    },

    registerDevice(owner, input = {}) {
      const device: Device = {
        id: randomUUID(),
        accountId: owner,
        name: input.name ?? "device",
        publicKey: Buffer.from(input.publicKey ?? new Uint8Array(32).fill(1)),
        authPublicKey: Buffer.from(input.authPublicKey ?? new Uint8Array(32).fill(2)),
        createdAt: state.now().toISOString(),
        establishedAt: input.established ? state.now().toISOString() : null,
      };
      state.devices.set(device.id, device);
      return device.id;
    },

    setVaultEpoch(vaultId, epoch) {
      const vault = state.vaults.get(vaultId);
      if (!vault) throw new Error("vault not found");
      vault.currentKeyEpoch = epoch;
    },

    putAccountPublic(owner, publicKey) {
      keysFor(state, owner).accountPublic = Buffer.from(publicKey);
    },

    setAccountEmail(owner, email) {
      state.emails.set(owner, email);
    },
    wsSocketDelayMs(deviceId) {
      for (const socket of state.socketsByDevice.get(deviceId) ?? []) {
        const expiresAt = state.socketExpiries.get(socket);
        if (expiresAt !== undefined && expiresAt !== null) return Math.max(0, expiresAt - state.now().getTime());
      }
      return null;
    },

    accounts() {
      return [...state.accounts];
    },

    vaultCount() {
      return state.vaults.size;
    },

    commits(vaultId) {
      return (state.commits.get(vaultId) ?? []).slice().sort((a, b) => a.seq - b.seq);
    },

    frameCounter(vaultId, epoch) {
      return state.frameCounters.get(`${vaultId}:${epoch}`) ?? 0;
    },

    snapshots(vaultId) {
      return [...(state.snapshots.get(vaultId)?.values() ?? [])].sort((a, b) => a.seq - b.seq);
    },

    headSeq(vaultId) {
      return state.vaults.get(vaultId)?.headSeq ?? 0;
    },

    pruneCommitsBeforeSnapshot(vaultId) {
      const bySeq = state.snapshots.get(vaultId);
      if (!bySeq || bySeq.size === 0) return;
      const newest = Math.max(...bySeq.keys());
      const rows = (state.commits.get(vaultId) ?? []).filter((row) => row.seq >= newest);
      state.commits.set(vaultId, rows);
    },

    blobRows(vaultId) {
      return [...(state.blobs.get(vaultId)?.entries() ?? [])].map(([blobId, row]) => ({
        blobId,
        epoch: row.epoch,
        size: row.size,
        frames: row.frames,
        digest: row.digest,
      }));
    },

    devices(owner) {
      return [...state.devices.values()]
        .filter((device) => device.accountId === owner)
        .map((device) => ({ ...view(device), establishedAt: device.establishedAt }));
    },

    accountKeys(owner) {
      const keys = keysFor(state, owner);
      const rows: AccountKeyRow[] = [];
      if (keys.accountPublic) {
        rows.push({ kind: "account_public", deviceId: null, publicKey: keys.accountPublic, wrappedKey: null });
      }
      if (keys.recovery) {
        rows.push({ kind: "recovery", deviceId: null, publicKey: null, wrappedKey: keys.recovery });
      }
      for (const [deviceId, wrapped] of keys.device) {
        rows.push({ kind: "device", deviceId, publicKey: null, wrappedKey: wrapped });
      }
      return rows;
    },

    linkTransport(owner, deviceId) {
      const links = createLinkRepository(state, owner);
      return {
        start: async (pkN) => links.create(deviceId, pkN),
        view: async (rid) => links.view(rid, deviceId),
        commit: async (rid, pkE, commitment) => links.commit(rid, deviceId, pkE, commitment),
        nonce: async (rid, nN) => links.nonce(rid, deviceId, nN),
        reveal: async (rid, nE) => links.reveal(rid, deviceId, nE),
        payload: async (rid, ct) => links.payload(rid, deviceId, ct),
        done: async (rid) => links.done(rid, deviceId),
        cancel: async (rid, reason) => links.cancel(rid, deviceId, reason),
      };
    },
  };

  return api;
}
