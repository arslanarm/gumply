/**
 * H1: sharing a vault from the desktop main process (plan/sync-sharing §14.3).
 * Owner: look up an account, show the member code, wrap every epoch to it and
 * invite. Invitee: confirm the code, unwrap with the inviter's verified key,
 * re-wrap every epoch to itself, then accept. No UI here; U8 is later.
 */
import { generateVaultKeyBytes, memberFingerprint, wrapVaultKey, type AccountKeyPair } from "@gumply/sync-crypto";
import type { InviteView, MemberView, Remote, VaultRole } from "@gumply/sync-engine";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SyncKeysStore } from "./keys-store.js";
import { loadMembers, recordMember, type VerifiedMember } from "./members-store.js";
import { cacheMemberNames } from "./member-names.js";

export interface ShareDeps {
  keys: SyncKeysStore;
  account: AccountKeyPair;
  accountId: string;
  remote: () => Remote;
  syncDir: string;
  now?: () => Date;
  log?: (code: string) => void;
  /** A1: the cache was rewritten; let the host re-read it (no round I/O). */
  onMemberNames?: (vaultId: string) => void;
}

export interface MemberCode {
  words: string[];
  qr: string;
}

export interface InviteListItem {
  id: string;
  vaultId: string;
  role: "edit" | "read";
  inviterEmail: string | null;
  code: MemberCode;
}

function requireMethod<T>(value: T | undefined, name: string): T {
  if (!value) throw Object.assign(new Error("sharing_unavailable"), { code: "sharing_unavailable", detail: name });
  return value;
}

export class ShareController {
  /** The email and confirmed code from the last lookup, per account. */
  private readonly lookedUp = new Map<string, { email: string; qr: string }>();
  private ownPublic: Uint8Array | null = null;

  constructor(private readonly deps: ShareDeps) {}

  private remote(): Remote {
    return this.deps.remote();
  }

  private async ownPublicKey(): Promise<Uint8Array> {
    if (!this.ownPublic) {
      const { exportAccountPublicKey } = await import("@gumply/sync-crypto");
      this.ownPublic = await exportAccountPublicKey(this.deps.account);
    }
    return this.ownPublic;
  }

  /** Owner: email → account and the code both people compare. */
  async lookup(email: string): Promise<{ accountId: string; code: MemberCode }> {
    if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw Object.assign(new Error("bad_email"), { code: "bad_email" });
    const found = await requireMethod(this.remote().lookupAccount, "lookupAccount").call(this.remote(), email);
    const code = await memberFingerprint(await this.ownPublicKey(), found.publicKey);
    this.lookedUp.set(found.accountId, { email, qr: code.qr });
    return { accountId: found.accountId, code };
  }

  /** Owner: wrap every epoch we hold to the invitee, then create the invite. */
  async invite(input: { vaultId: string; accountId: string; role: "edit" | "read"; codeConfirmed: boolean; qr: string }): Promise<{ inviteId: string }> {
    if (!input.codeConfirmed) throw Object.assign(new Error("member_code_required"), { code: "member_code_required" });
    const seen = this.lookedUp.get(input.accountId);
    if (!seen) throw Object.assign(new Error("member_not_found"), { code: "member_not_found" });
    // Re-read the key at invite time and require the confirmed code to match it.
    const fresh = await requireMethod(this.remote().lookupAccount, "lookupAccount").call(this.remote(), seen.email);
    if (fresh.accountId !== input.accountId) throw Object.assign(new Error("member_key_mismatch"), { code: "member_key_mismatch" });
    const confirmed = await memberFingerprint(await this.ownPublicKey(), fresh.publicKey);
    if (confirmed.qr !== input.qr) throw Object.assign(new Error("member_key_mismatch"), { code: "member_key_mismatch" });
    const recipientPublicKey = fresh.publicKey;
    const epochs = await this.deps.keys.vaultKeysFor(input.vaultId);
    if (epochs.size === 0) throw Object.assign(new Error("no_vault_key"), { code: "no_vault_key" });
    const remote = this.remote();
    // The invitee must be a pending member before the owner can write their
    // wrapping, so create the invite first; a wrapping failure revokes it.
    const created = await requireMethod(remote.createInvite, "createInvite").call(remote, input.vaultId, input.accountId, input.role);
    try {
      const putMemberWrapping = requireMethod(remote.putMemberWrapping, "putMemberWrapping");
      for (const [epoch, vaultKey] of [...epochs].sort(([a], [b]) => a - b)) {
        const wrapped = await wrapVaultKey({
          vaultKey,
          sender: this.deps.account,
          recipientPublicKey,
          vaultId: input.vaultId,
          epoch,
        });
        await putMemberWrapping.call(remote, input.vaultId, epoch, input.accountId, wrapped);
      }
    } catch (error) {
      await remote.revokeInvite?.(input.vaultId, created.inviteId).catch(() => undefined);
      throw error;
    }
    // The confirmed QR binds this key: record it so R1 rotations wrap only
    // to verified keys, never to a server answer at rotation time.
    await recordMember(this.deps.syncDir, {
      accountId: input.accountId,
      publicKey: Buffer.from(recipientPublicKey).toString("base64"),
      verifiedAt: (this.deps.now?.() ?? new Date()).toISOString(),
      how: "member-code",
    });
    return created;
  }

  /** Invitee: pending invites, each with the words to compare with the inviter. */
  async list(): Promise<InviteListItem[]> {
    await this.retryPendingRotations().catch(() => undefined);
    await this.repairPending(this.remote());
    const invites = await requireMethod(this.remote().listInvites, "listInvites").call(this.remote());
    const own = await this.ownPublicKey();
    const out: InviteListItem[] = [];
    for (const invite of invites) {
      if (!invite.inviterPublicKey) continue;
      const code = await memberFingerprint(own, invite.inviterPublicKey);
      out.push({ id: invite.id, vaultId: invite.vaultId, role: invite.role, inviterEmail: invite.inviterEmail ?? null, code });
    }
    return out;
  }

  /** Invitee: confirms the code, unwraps with the verified inviter key, re-wraps, accepts. */
  async accept(inviteId: string, options: { codeConfirmed: boolean; qr: string }): Promise<{ vaultId: string; role: "edit" | "read" }> {
    if (options.codeConfirmed !== true) throw Object.assign(new Error("member_code_required"), { code: "member_code_required" });
    const remote = this.remote();
    await this.repairPending(remote);
    const invites = await requireMethod(remote.listInvites, "listInvites").call(remote);
    const invite = invites.find((row) => row.id === inviteId);
    if (!invite || !invite.inviterPublicKey) throw Object.assign(new Error("invite_not_found"), { code: "invite_not_found" });
    // Bind the confirmation to this key: its words must be the confirmed QR.
    const current = await memberFingerprint(await this.ownPublicKey(), invite.inviterPublicKey);
    if (current.qr !== options.qr) throw Object.assign(new Error("member_key_mismatch"), { code: "member_key_mismatch" });
    const trustedSender = invite.inviterPublicKey;

    const { unwrapVaultKey } = await import("@gumply/sync-crypto");
    const { getWrapping } = remote;
    const readWrapping = requireMethod(getWrapping, "getWrapping");
    const unwrapped = new Map<number, Uint8Array>();
    for (let epoch = 1; epoch <= 1000; epoch += 1) {
      let wrapped: Uint8Array | null;
      try {
        wrapped = await readWrapping.call(remote, invite.vaultId, epoch);
      } catch (error) {
        throw Object.assign(new Error("member_key_mismatch"), { code: "member_key_mismatch", cause: error });
      }
      if (!wrapped) break;
      try {
        const key = await unwrapVaultKey({ wrapped, recipient: this.deps.account, trustedSenderPublicKey: trustedSender, vaultId: invite.vaultId, epoch });
        unwrapped.set(epoch, key);
      } catch {
        throw Object.assign(new Error("member_key_mismatch"), { code: "member_key_mismatch" });
      }
    }
    if (unwrapped.size === 0) throw Object.assign(new Error("member_key_mismatch"), { code: "member_key_mismatch" });

    // Write-ahead: store every key and record the epochs as pending BEFORE
    // accepting, so a crash anywhere after this point is repairable.
    const epochs = [...unwrapped.keys()].sort((a, b) => a - b);
    for (const epoch of epochs) await this.deps.keys.setVaultKey(invite.vaultId, epoch, unwrapped.get(epoch)!);
    await this.recordPending(invite.vaultId, epochs);

    // The key is verified once the words matched and the unwraps succeeded. Kept before
    // accepting: a lost answer must not leave us a member who can't trust the owner's key.
    const member: VerifiedMember = {
      accountId: invite.invitedBy,
      publicKey: Buffer.from(trustedSender).toString("base64"),
      verifiedAt: (this.deps.now?.() ?? new Date()).toISOString(),
      how: "member-code",
    };
    await recordMember(this.deps.syncDir, member);

    const acceptInvite = requireMethod(remote.acceptInvite, "acceptInvite");
    let accepted: { vaultId: string; role: "edit" | "read" };
    try {
      accepted = await acceptInvite.call(remote, inviteId);
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      if (typeof status === "number" && status < 500) throw error;
      // No answer, or a gateway's: the server may well have accepted.
      throw Object.assign(new Error("accept_unconfirmed"), { code: "accept_unconfirmed", vaultId: invite.vaultId, cause: error });
    }

    // Active now: write our own wrapping for every epoch, sender = us.
    const own = await this.ownPublicKey();
    const putWrapping = requireMethod(remote.putWrapping, "putWrapping");
    for (const epoch of epochs) {
      try {
        const self = await wrapVaultKey({ vaultKey: unwrapped.get(epoch)!, sender: this.deps.account, recipientPublicKey: own, vaultId: invite.vaultId, epoch });
        await putWrapping.call(remote, invite.vaultId, epoch, self);
      } catch {
        throw Object.assign(new Error("wrapping_incomplete"), { code: "wrapping_incomplete", vaultId: invite.vaultId });
      }
    }
    await this.clearPending(invite.vaultId);
    return accepted;
  }

  async decline(inviteId: string): Promise<void> {
    await requireMethod(this.remote().declineInvite, "declineInvite").call(this.remote(), inviteId);
  }

  async members(vaultId: string): Promise<MemberView[]> {
    const members = await this.fetchMembers(vaultId);
    // A1: cache display names for History and notes; names only, never keys.
    if (await cacheMemberNames(this.deps.syncDir, vaultId, members).then(() => true).catch(() => false)) {
      this.deps.onMemberNames?.(vaultId);
    }
    return members;
  }

  private async fetchMembers(vaultId: string): Promise<MemberView[]> {
    await this.retryPendingRotations().catch(() => undefined);
    const rows = await requireMethod(this.remote().listMembers, "listMembers").call(this.remote(), vaultId);
    const pending = (await this.readRotations()).some((row) => row.vaultId === vaultId);
    return pending ? rows.map((row) => ({ ...row, rotationPending: true })) : rows;
  }

  async revoke(vaultId: string, inviteId: string): Promise<void> {
    await requireMethod(this.remote().revokeInvite, "revokeInvite").call(this.remote(), vaultId, inviteId);
  }

  async setRole(vaultId: string, accountId: string, role: "edit" | "read"): Promise<void> {
    await requireMethod(this.remote().setMemberRole, "setMemberRole").call(this.remote(), vaultId, accountId, role);
  }

  async remove(vaultId: string, accountId: string): Promise<void> {
    await this.retryPendingRotations().catch(() => undefined);
    const before = await this.members(vaultId);
    const row = before.find((member) => member.accountId === accountId);
    // H2: a pending row is revoked, not removed.
    if (row?.state === "pending") throw Object.assign(new Error("use_revoke"), { code: "use_revoke" });
    const own = before.find((member) => member.accountId === this.deps.accountId);
    const remote = this.remote();
    const getInfo = remote.getVaultInfo;
    let rotateFrom: number | undefined;
    if (own?.role === "owner") {
      // Never remove without a rotation base: a network error here would leave
      // the member removed and the vault unrotated.
      const info = getInfo ? await getInfo.call(remote, vaultId).catch(() => null) : null;
      if (!info) throw Object.assign(new Error("vault_info_unavailable"), { code: "vault_info_unavailable" });
      rotateFrom = info.keyEpoch;
      // Write ahead: a rotation lost after the removal must be retried.
      await this.recordRotation(vaultId, rotateFrom);
    }
    try {
      await requireMethod(remote.removeMember, "removeMember").call(remote, vaultId, accountId);
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      // A definite 4xx means the member wasn't removed: drop the row.
      if (rotateFrom !== undefined && typeof status === "number" && status >= 400 && status < 500) {
        await this.clearRotation(vaultId).catch(() => undefined);
      }
      throw error;
    }
    // The removal stands even if the rotation is still pending; a later
    // list/members/remove call or the next start retries it.
    if (rotateFrom !== undefined) {
      await this.attemptRotation(vaultId, rotateFrom).catch((error) => {
        this.deps.log?.(`rotation_failed:${(error as { code?: string }).code ?? "internal"}`);
      });
    }
  }

  private rotationFile(): string {
    return join(this.deps.syncDir, "pending-rotation.json");
  }

  private async readRotations(): Promise<Array<{ vaultId: string; rotateFrom: number }>> {
    try {
      const data = JSON.parse(await readFile(this.rotationFile(), "utf8")) as Array<{ vaultId?: unknown; rotateFrom?: unknown }>;
      if (!Array.isArray(data)) return [];
      return data.filter((row) => typeof row.vaultId === "string" && typeof row.rotateFrom === "number")
        .map((row) => ({ vaultId: String(row.vaultId), rotateFrom: Number(row.rotateFrom) }));
    } catch {
      return [];
    }
  }

  private async writeRotations(rows: Array<{ vaultId: string; rotateFrom: number }>): Promise<void> {
    await mkdir(this.deps.syncDir, { recursive: true });
    const path = this.rotationFile();
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(rows), { mode: 0o600 });
    const { rename } = await import("node:fs/promises");
    await rename(temp, path);
  }

  private async recordRotation(vaultId: string, rotateFrom: number): Promise<void> {
    const rows = (await this.readRotations()).filter((row) => row.vaultId !== vaultId);
    rows.push({ vaultId, rotateFrom });
    await this.writeRotations(rows);
  }

  private async clearRotation(vaultId: string): Promise<void> {
    await this.writeRotations((await this.readRotations()).filter((row) => row.vaultId !== vaultId));
  }

  /** R1: retry rotations left pending by a failure after the removal. */
  async retryPendingRotations(): Promise<void> {
    for (const row of await this.readRotations()) {
      await this.attemptRotation(row.vaultId, row.rotateFrom).catch((error) => {
        this.deps.log?.(`rotation_failed:${(error as { code?: string }).code ?? "internal"}`);
      });
    }
  }

  /** R1: new epoch e+1 wrapped to every remaining member's VERIFIED key. */
  private async attemptRotation(vaultId: string, from: number): Promise<void> {
    const remote = this.remote();
    const rotate = remote.rotateMemberKeys;
    const info = remote.getVaultInfo ? await remote.getVaultInfo(vaultId) : null;
    if (!rotate || !info) return;
    if (info.keyEpoch > from) {
      await this.clearRotation(vaultId);
      return;
    }
    const vaultKey = (await this.deps.keys.vaultKeysFor(vaultId)).get(from);
    if (!vaultKey) throw Object.assign(new Error("no_vault_key"), { code: "no_vault_key" });
    const members = await requireMethod(remote.listMembers, "listMembers").call(remote, vaultId);
    const verified = new Map((await loadMembers(this.deps.syncDir)).map((row) => [row.accountId, Buffer.from(row.publicKey, "base64")]));
    const own = await this.ownPublicKey();
    const newKey = generateVaultKeyBytes();
    const wrappings: Array<{ member: string; blob: Uint8Array }> = [];
    for (const member of members) {
      let recipient = own;
      if (member.accountId !== this.deps.accountId) {
        // §14.3: a server answer at rotation time is not trusted.
        const key = verified.get(member.accountId);
        if (!key) throw Object.assign(new Error("member_key_unverified"), { code: "member_key_unverified" });
        recipient = key;
      }
      wrappings.push({
        member: member.accountId,
        blob: await wrapVaultKey({ vaultKey: newKey, sender: this.deps.account, recipientPublicKey: recipient, vaultId, epoch: from + 1 }),
      });
    }
    try {
      await rotate.call(remote, vaultId, from, wrappings);
    } catch (error) {
      // Another owner device may have rotated first; if so it is done.
      const after = remote.getVaultInfo ? await remote.getVaultInfo(vaultId).catch(() => null) : null;
      if (after && after.keyEpoch > from) {
        await this.clearRotation(vaultId);
        return;
      }
      throw error;
    }
    await this.deps.keys.setVaultKey(vaultId, from + 1, newKey);
    await this.clearRotation(vaultId);
  }

  /** A member removes itself; the owner can't leave in phase 5. */
  async leave(vaultId: string): Promise<void> {
    const own = (await this.members(vaultId)).find((member) => member.accountId === this.deps.accountId);
    if (own?.role === "owner") throw Object.assign(new Error("owner_cannot_leave"), { code: "owner_cannot_leave" });
    await requireMethod(this.remote().removeMember, "removeMember").call(this.remote(), vaultId, this.deps.accountId);
  }

  private pendingFile(): string {
    return join(this.deps.syncDir, "pending-share.json");
  }

  private async readPending(): Promise<Array<{ vaultId: string; epochs: number[] }>> {
    try {
      const parsed = JSON.parse(await readFile(this.pendingFile(), "utf8")) as Array<{ vaultId?: unknown; epochs?: unknown }>;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((row) => typeof row.vaultId === "string" && Array.isArray(row.epochs))
        .map((row) => ({ vaultId: String(row.vaultId), epochs: (row.epochs as unknown[]).filter((e): e is number => typeof e === "number") }));
    } catch {
      return [];
    }
  }

  private async writePending(rows: Array<{ vaultId: string; epochs: number[] }>): Promise<void> {
    await mkdir(this.deps.syncDir, { recursive: true });
    await writeFile(this.pendingFile(), JSON.stringify(rows), { mode: 0o600 });
  }

  private async recordPending(vaultId: string, epochs: number[]): Promise<void> {
    const rows = (await this.readPending()).filter((row) => row.vaultId !== vaultId);
    rows.push({ vaultId, epochs });
    await this.writePending(rows);
  }

  private async clearPending(vaultId: string): Promise<void> {
    const rows = await this.readPending();
    await this.writePending(rows.filter((row) => row.vaultId !== vaultId));
  }

  /** Re-wrap epochs whose server wrapping is not self-sent (a failed accept). */
  async repairPending(remote: Remote = this.remote()): Promise<void> {
    const rows = await this.readPending();
    if (rows.length === 0) return;
    const own = await this.ownPublicKey();
    const put = remote.putWrapping;
    const get = remote.getWrapping;
    if (!put || !get) return;
    const kept: Array<{ vaultId: string; epochs: number[] }> = [];
    for (const row of rows) {
      const keys = await this.deps.keys.vaultKeysFor(row.vaultId);
      const remaining: number[] = [];
      let dropped = false;
      for (const epoch of row.epochs) {
        const vaultKey = keys.get(epoch);
        if (!vaultKey) continue;
        let wrapped: Uint8Array | null;
        try {
          wrapped = await get.call(remote, row.vaultId, epoch);
        } catch {
          remaining.push(epoch);
          continue;
        }
        // Wrapping layout (spec/sync-manifest §3.1): [version:1][sender:32]…
        const sender = wrapped && wrapped.length >= 33 ? wrapped.slice(1, 33) : null;
        if (sender && Buffer.from(sender).equals(Buffer.from(own))) continue;
        try {
          const self = await wrapVaultKey({ vaultKey, sender: this.deps.account, recipientPublicKey: own, vaultId: row.vaultId, epoch });
          await put.call(remote, row.vaultId, epoch, self);
        } catch (error) {
          // 404 on the PUT means the vault is not ours (revoked/never accepted):
          // drop the row. 403 is kept (a transient/role problem, not a drop).
          const status = (error as { status?: unknown }).status;
          if (status === 404) {
            remaining.length = 0;
            dropped = true;
            break;
          }
          remaining.push(epoch);
        }
      }
      if (!dropped && remaining.length > 0) kept.push({ vaultId: row.vaultId, epochs: remaining });
    }
    await this.writePending(kept);
  }

  /** The verified member keys kept on this device (plan/sync-sharing §14.3). */
  async verified(): Promise<VerifiedMember[]> {
    return loadMembers(this.deps.syncDir);
  }
}

/** Record an epoch whose self-wrapping PUT failed, so repairPending retries it. */
export async function recordPendingSelfWrap(syncDir: string, vaultId: string, epoch: number): Promise<void> {
  const path = join(syncDir, "pending-share.json");
  let rows: Array<{ vaultId: string; epochs: number[] }> = [];
  try {
    const data = JSON.parse(await readFile(path, "utf8")) as Array<{ vaultId?: unknown; epochs?: unknown }>;
    if (Array.isArray(data)) {
      rows = data.filter((row) => typeof row.vaultId === "string" && Array.isArray(row.epochs))
        .map((row) => ({ vaultId: String(row.vaultId), epochs: (row.epochs as unknown[]).filter((value): value is number => typeof value === "number") }));
    }
  } catch {
    rows = [];
  }
  const existing = rows.find((row) => row.vaultId === vaultId);
  if (existing) {
    if (!existing.epochs.includes(epoch)) existing.epochs.push(epoch);
  } else {
    rows.push({ vaultId, epochs: [epoch] });
  }
  await mkdir(syncDir, { recursive: true });
  await writeFile(path, JSON.stringify(rows), { mode: 0o600 });
}

/** H2: drop a vault's pending self-wrapping row (after removal/leave). */
export async function clearPendingForVault(syncDir: string, vaultId: string): Promise<void> {
  const path = join(syncDir, "pending-share.json");
  try {
    const data = JSON.parse(await readFile(path, "utf8")) as Array<{ vaultId?: unknown }>;
    if (!Array.isArray(data)) return;
    await writeFile(path, JSON.stringify(data.filter((row) => row?.vaultId !== vaultId)), { mode: 0o600 });
  } catch {
    // No pending file: nothing to clear.
  }
}

export type { VaultRole };
