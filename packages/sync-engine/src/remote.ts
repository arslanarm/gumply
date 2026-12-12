/** HTTP writes for outgoing commits, blobs and snapshots (`spec/sync-manifest` §5). */
import { SyncApiError, type SyncApiDeps } from "./client.js";
import { Readable } from "./platform-stream.js";
import { base64ToBytes, bytesToBase64 } from "./encoding.js";

export interface CommitUpload {
  seq: number;
  epoch: number;
  clientCommitId: string;
  addsBlobs: string[];
  frame: Uint8Array;
}

export type VaultRole = "owner" | "edit" | "read";

export interface AccountLookup {
  accountId: string;
  publicKey: Uint8Array;
}

export interface InviteView {
  id: string;
  vaultId: string;
  role: "edit" | "read";
  invitedBy: string;
  inviterEmail?: string | null;
  inviterPublicKey: Uint8Array | null;
  createdAt: string;
}

export interface MemberView {
  accountId: string;
  role: VaultRole;
  state: "pending" | "active";
  email?: string | null;
  /** H2: the pending invite's id, so the owner can revoke it. */
  inviteId?: string | null;
  /** R1: a key rotation is still pending for this vault. */
  rotationPending?: boolean;
}

export interface Remote {
  /** Create a fresh server vault owned by the signed-in account. */
  createVault?(): Promise<string>;
  /** The account's server vault ids (W-11). */
  listVaults?(): Promise<string[]>;
  /** The vault's current key epoch (W1's key loader). */
  getVaultInfo?(vaultId: string): Promise<{ id: string; keyEpoch: number; role?: VaultRole } | null>;
  putWrapping?(vaultId: string, epoch: number, blob: Uint8Array): Promise<void>;
  getWrapping?(vaultId: string, epoch: number): Promise<Uint8Array | null>;
  /** M1: owner writes another member's wrapping. */
  putMemberWrapping?(vaultId: string, epoch: number, member: string, blob: Uint8Array): Promise<void>;
  /** M1: account lookup by email (owners only on the server). */
  lookupAccount?(email: string): Promise<AccountLookup>;
  createInvite?(vaultId: string, accountId: string, role: "edit" | "read"): Promise<{ inviteId: string }>;
  listInvites?(): Promise<InviteView[]>;
  acceptInvite?(inviteId: string): Promise<{ vaultId: string; role: "edit" | "read" }>;
  declineInvite?(inviteId: string): Promise<void>;
  revokeInvite?(vaultId: string, inviteId: string): Promise<void>;
  listMembers?(vaultId: string): Promise<MemberView[]>;
  setMemberRole?(vaultId: string, accountId: string, role: "edit" | "read"): Promise<void>;
  removeMember?(vaultId: string, accountId: string): Promise<void>;
  /** R1: rotate to `from+1` with one wrapping per remaining member. */
  rotateMemberKeys?(vaultId: string, from: number, wrappings: Array<{ member: string; blob: Uint8Array }>): Promise<{ keyEpoch: number }>;
  headBlob(vaultId: string, blobId: string): Promise<boolean>;
  /** The container and the epoch header (§3.1); absent on write-only fakes. */
  getBlob?(vaultId: string, blobId: string): Promise<{ container: Uint8Array; epoch: number }>;
  getBlobStream?(vaultId: string, blobId: string): Promise<{ stream: Readable; epoch: number }>;
  putBlob(vaultId: string, blobId: string, epoch: number, container: Uint8Array): Promise<void>;
  putBlobStream?(vaultId: string, blobId: string, epoch: number, body: Readable, contentLength: number): Promise<void>;
  postCommit(vaultId: string, input: CommitUpload): Promise<{ seq: number }>;
  listCommits(vaultId: string, after: number, limit: number): Promise<{ commits: Array<{ seq: number; frame: string }>; head: number }>;
  putSnapshot(vaultId: string, seq: number, epoch: number, liveBlobs: string[], container: Uint8Array): Promise<void>;
  latestSnapshot(vaultId: string): Promise<{ seq: number; epoch: number; container: string } | null>;
}

const b64 = (bytes: Uint8Array) => bytesToBase64(bytes);

export function createHttpRemote(deps: SyncApiDeps): Remote {
  const doFetch = deps.fetch ?? fetch;
  const base = () => deps.baseUrl().replace(/\/+$/, "");

  const request = async (path: string, options: { method?: string; body?: unknown; raw?: Uint8Array; rawStream?: Readable; headers?: Record<string, string> } = {}, retried = false): Promise<Response> => {
    const token = await deps.getAccessToken();
    if (!token) throw new SyncApiError(401, "not_signed_in");
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      "x-gumply-device-session": await deps.getDeviceSession(false),
      ...options.headers,
    };
    let body: BodyInit | undefined;
    if (options.rawStream) {
      body = options.rawStream as unknown as BodyInit;
    } else if (options.raw) {
      body = options.raw as unknown as BodyInit;
    } else if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    const response = await doFetch(`${base()}${path}`, {
      method: options.method ?? "GET",
      headers,
      body,
      ...(options.rawStream ? { duplex: "half" } : {}),
    } as RequestInit);
    // Only a 403 is read here: reading a clone of any other body would hold all of it,
    // a whole blob download included, before the caller streams it (#xid7fkwr).
    if (response.status === 403 && !retried && (await response.clone().json().catch(() => null) as { error?: string } | null)?.error === "device_session_required") {
      await deps.getDeviceSession(true);
      return request(path, options, true);
    }
    return response;
  };

  return {
    async createVault() {
      const response = await request("/api/vaults", { method: "POST" });
      const body = (await response.json().catch(() => null)) as { id?: string; error?: string } | null;
      if (!response.ok || typeof body?.id !== "string") throw new SyncApiError(response.status, body?.error ?? "request_failed");
      return body.id;
    },

    async listVaults() {
      const response = await request("/api/vaults");
      const body = (await response.json().catch(() => null)) as { vaults?: Array<{ id?: unknown }>; error?: string } | null;
      if (!response.ok) throw new SyncApiError(response.status, body?.error ?? "request_failed");
      return (body?.vaults ?? []).map((vault) => vault.id).filter((id): id is string => typeof id === "string");
    },

    async getVaultInfo(vaultId) {
      const response = await request(`/api/vaults/${vaultId}`);
      if (response.status === 404) return null;
      const body = (await response.json().catch(() => null)) as { id?: unknown; keyEpoch?: unknown; role?: unknown; error?: string } | null;
      if (!response.ok || typeof body?.id !== "string" || typeof body.keyEpoch !== "number") {
        throw new SyncApiError(response.status, body?.error ?? "request_failed");
      }
      return {
        id: body.id,
        keyEpoch: body.keyEpoch,
        ...(body.role === "owner" || body.role === "edit" || body.role === "read" ? { role: body.role } : {}),
      };
    },

    async putWrapping(vaultId, epoch, blob) {
      const response = await request(`/api/vaults/${vaultId}/wrappings/${epoch}`, {
        method: "PUT",
        body: { blob: b64(blob) },
      });
      if (!response.ok) throw new SyncApiError(response.status, (await response.json().catch(() => null) as { error?: string } | null)?.error ?? "request_failed");
    },

    async getWrapping(vaultId, epoch) {
      const response = await request(`/api/vaults/${vaultId}/wrappings/${epoch}`);
      if (response.status === 404) return null;
      if (!response.ok) throw new SyncApiError(response.status, (await response.json().catch(() => null) as { error?: string } | null)?.error ?? "request_failed");
      const body = (await response.json()) as { blob: string | null };
      return body.blob === null ? null : base64ToBytes(body.blob);
    },

    async putMemberWrapping(vaultId, epoch, member, blob) {
      const response = await request(`/api/vaults/${vaultId}/wrappings/${epoch}/${encodeURIComponent(member)}`, {
        method: "PUT",
        body: { blob: b64(blob) },
      });
      if (!response.ok) throw new SyncApiError(response.status, (await response.json().catch(() => null) as { error?: string } | null)?.error ?? "request_failed");
    },

    async lookupAccount(email) {
      const response = await request(`/api/accounts/lookup?email=${encodeURIComponent(email)}`);
      const body = (await response.json().catch(() => null)) as { accountId?: unknown; publicKey?: unknown; error?: string } | null;
      if (!response.ok || typeof body?.accountId !== "string" || typeof body.publicKey !== "string") {
        throw new SyncApiError(response.status, body?.error ?? "account_not_found");
      }
      return { accountId: body.accountId, publicKey: base64ToBytes(body.publicKey) };
    },

    async createInvite(vaultId, accountId, role) {
      const response = await request(`/api/vaults/${vaultId}/invites`, { method: "POST", body: { accountId, role } });
      const body = (await response.json().catch(() => null)) as { inviteId?: unknown; error?: string } | null;
      if (!response.ok || typeof body?.inviteId !== "string") throw new SyncApiError(response.status, body?.error ?? "request_failed");
      return { inviteId: body.inviteId };
    },

    async listInvites() {
      const response = await request("/api/invites");
      const body = (await response.json().catch(() => null)) as { invites?: Array<Record<string, unknown>>; error?: string } | null;
      if (!response.ok) throw new SyncApiError(response.status, body?.error ?? "request_failed");
      return (body?.invites ?? []).map((row) => ({
        id: String(row.id),
        vaultId: String(row.vaultId),
        role: row.role === "read" ? "read" as const : "edit" as const,
        invitedBy: String(row.invitedBy),
        inviterEmail: typeof row.inviterEmail === "string" ? row.inviterEmail : null,
        inviterPublicKey: typeof row.inviterPublicKey === "string" ? base64ToBytes(row.inviterPublicKey) : null,
        createdAt: String(row.createdAt),
      }));
    },

    async acceptInvite(inviteId) {
      const response = await request(`/api/invites/${encodeURIComponent(inviteId)}/accept`, { method: "POST" });
      const body = (await response.json().catch(() => null)) as { vaultId?: unknown; role?: unknown; error?: string } | null;
      if (!response.ok || typeof body?.vaultId !== "string") throw new SyncApiError(response.status, body?.error ?? "request_failed");
      return { vaultId: body.vaultId, role: body.role === "read" ? "read" : "edit" };
    },

    async declineInvite(inviteId) {
      const response = await request(`/api/invites/${encodeURIComponent(inviteId)}/decline`, { method: "POST" });
      if (!response.ok) throw new SyncApiError(response.status, (await response.json().catch(() => null) as { error?: string } | null)?.error ?? "request_failed");
    },

    async revokeInvite(vaultId, inviteId) {
      const response = await request(`/api/vaults/${vaultId}/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" });
      if (!response.ok) throw new SyncApiError(response.status, (await response.json().catch(() => null) as { error?: string } | null)?.error ?? "request_failed");
    },

    async listMembers(vaultId) {
      const response = await request(`/api/vaults/${vaultId}/members`);
      const body = (await response.json().catch(() => null)) as { members?: Array<Record<string, unknown>>; error?: string } | null;
      if (!response.ok) throw new SyncApiError(response.status, body?.error ?? "request_failed");
      return (body?.members ?? []).map((row) => ({
        accountId: String(row.accountId),
        role: row.role === "owner" ? "owner" as const : row.role === "read" ? "read" as const : "edit" as const,
        state: row.state === "pending" ? "pending" as const : "active" as const,
        email: typeof row.email === "string" ? row.email : null,
        ...(typeof row.inviteId === "string" ? { inviteId: row.inviteId } : {}),
      }));
    },

    async setMemberRole(vaultId, accountId, role) {
      const response = await request(`/api/vaults/${vaultId}/members/${encodeURIComponent(accountId)}`, { method: "PATCH", body: { role } });
      if (!response.ok) throw new SyncApiError(response.status, (await response.json().catch(() => null) as { error?: string } | null)?.error ?? "request_failed");
    },

    async removeMember(vaultId, accountId) {
      const response = await request(`/api/vaults/${vaultId}/members/${encodeURIComponent(accountId)}`, { method: "DELETE" });
      if (!response.ok) throw new SyncApiError(response.status, (await response.json().catch(() => null) as { error?: string } | null)?.error ?? "request_failed");
    },

    async rotateMemberKeys(vaultId, from, wrappings) {
      const response = await request(`/api/vaults/${vaultId}/rotate`, {
        method: "POST",
        body: { from, wrappings: wrappings.map((row) => ({ member: row.member, blob: b64(row.blob) })) },
      });
      const body = (await response.json().catch(() => null)) as { keyEpoch?: unknown; error?: string } | null;
      if (!response.ok || typeof body?.keyEpoch !== "number") throw new SyncApiError(response.status, body?.error ?? "request_failed");
      return { keyEpoch: body.keyEpoch };
    },

    async headBlob(vaultId, blobId) {
      const response = await request(`/api/vaults/${vaultId}/blobs/${blobId}`, { method: "HEAD" });
      if (response.status === 404) return false;
      if (!response.ok) throw new SyncApiError(response.status, "request_failed");
      return true;
    },

    async getBlob(vaultId, blobId) {
      const response = await request(`/api/vaults/${vaultId}/blobs/${blobId}`, { method: "GET" });
      if (!response.ok) throw new SyncApiError(response.status, (await response.json().catch(() => null) as { error?: string } | null)?.error ?? "request_failed");
      const epoch = Number(response.headers.get("x-gumply-epoch"));
      if (!Number.isSafeInteger(epoch) || epoch < 1) throw new SyncApiError(500, "bad_response");
      return { container: new Uint8Array(await response.arrayBuffer()), epoch };
    },

    async getBlobStream(vaultId, blobId) {
      const response = await request(`/api/vaults/${vaultId}/blobs/${blobId}`, { method: "GET" });
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new SyncApiError(response.status, "request_failed");
      }
      const epoch = Number(response.headers.get("x-gumply-epoch"));
      if (!Number.isSafeInteger(epoch) || epoch < 1) throw new SyncApiError(500, "bad_response");
      return { stream: Readable.fromWeb(response.body as never), epoch };
    },

    async putBlob(vaultId, blobId, epoch, container) {
      const response = await request(`/api/vaults/${vaultId}/blobs/${blobId}`, {
        method: "PUT",
        raw: container,
        headers: { "content-type": "application/octet-stream", "x-gumply-epoch": String(epoch) },
      });
      if (response.status === 201 || response.status === 200) return;
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      if (response.status === 409 && body?.error === "blob_exists") return;
      throw new SyncApiError(response.status, body?.error ?? "request_failed");
    },

    async putBlobStream(vaultId, blobId, epoch, body, contentLength) {
      const response = await request(`/api/vaults/${vaultId}/blobs/${blobId}`, {
        method: "PUT",
        rawStream: body,
        headers: {
          "content-type": "application/octet-stream",
          "x-gumply-epoch": String(epoch),
          "content-length": String(contentLength),
        },
      });
      if (response.status === 201 || response.status === 200) return;
      const error = (await response.json().catch(() => null)) as { error?: string } | null;
      if (response.status === 409 && error?.error === "blob_exists") return;
      throw new SyncApiError(response.status, error?.error ?? "request_failed");
    },

    async postCommit(vaultId, input) {
      const response = await request(`/api/vaults/${vaultId}/commits`, {
        method: "POST",
        body: {
          seq: input.seq,
          epoch: input.epoch,
          clientCommitId: input.clientCommitId,
          addsBlobs: input.addsBlobs,
          frame: b64(input.frame),
        },
      });
      const body = (await response.json().catch(() => null)) as { seq?: number; error?: string; head?: number } | null;
      if (response.status === 200 || response.status === 201) {
        if (typeof body?.seq !== "number") throw new SyncApiError(500, "bad_response");
        return { seq: body.seq };
      }
      throw new SyncApiError(response.status, body?.error ?? "request_failed");
    },

    async listCommits(vaultId, after, limit) {
      const response = await request(`/api/vaults/${vaultId}/commits?after=${after}&limit=${limit}`);
      if (!response.ok) throw new SyncApiError(response.status, (await response.json().catch(() => null) as { error?: string } | null)?.error ?? "request_failed");
      return (await response.json()) as { commits: Array<{ seq: number; frame: string }>; head: number };
    },

    async putSnapshot(vaultId, seq, epoch, liveBlobs, container) {
      const response = await request(`/api/vaults/${vaultId}/snapshots/${seq}`, {
        method: "PUT",
        body: { epoch, liveBlobs, container: b64(container) },
      });
      if (response.status === 200 || response.status === 201) return;
      throw new SyncApiError(response.status, (await response.json().catch(() => null) as { error?: string } | null)?.error ?? "request_failed");
    },

    async latestSnapshot(vaultId) {
      const response = await request(`/api/vaults/${vaultId}/snapshots/latest`);
      if (response.status === 404) return null;
      if (!response.ok) throw new SyncApiError(response.status, "request_failed");
      return (await response.json()) as { seq: number; epoch: number; container: string };
    },
  };
}
