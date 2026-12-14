/**
 * W1: the main-process sync engine host (`plan/sync` §13.2). One round at a
 * time per vault, with a run-again latch, built from the signed-in session,
 * the keys store and the open VaultStore. No UI.
 */
import { rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { exportAccountPublicKey, unwrapVaultKey, wrapVaultKey, type AccountKeyPair } from "@gumply/sync-crypto";
import type { Binding } from "./engine/onboarding.js";
import { loadBindings, previewLink, setBindingRole, startFirstDevice, updateBindings, type FirstDeviceParams, type FirstDeviceResult, type LinkParams } from "./engine/onboarding.js";
import { findBindingFor, type FoundBinding } from "./binding-match.js";
import { detectFolderSync } from "./engine/folder-sync.js";
import { FOLDER_REPLACED } from "./engine/folder-id.js";
import { readLocalVaultName, writeVaultName } from "./engine/vault-name.js";
import { clearTurnedOff, markTurnedOff, turnedOffVault } from "./turned-off.js";
import { clearPendingForVault, recordPendingSelfWrap } from "./share.js";
import { answerHeldBack, isHeldBack, VaultSync, type LoopParams, type RoundOutcome } from "./engine/loop.js";
import { loadIndex } from "./engine/local-index.js";
import { createHttpRemote, type Remote } from "./engine/remote.js";
import { ignoreRefusedUpload, linkReadOnly, linkSharing, withoutUploads, type LinkReadOnly, type LinkSharing } from "./link-sharing.js";
import { listVaultFacts, ownerEmailOf, vaultOwnerOf, type VaultListItem } from "./vault-list.js";
import { appendNotes, listNotes, type StoredSyncNote } from "./notes-store.js";
import type { CommitPlaintext } from "./engine/types.js";
import type { SyncKeysStore } from "./keys-store.js";
import { loadMembers } from "./members-store.js";
import { loadMemberNames, namesOf, writeMemberNames } from "./member-names.js";
import type { VaultStore } from "../../../server/src/vault-store.js";

export type HostStateName = "off" | "pending" | "syncing" | "idle" | "paused" | "brake" | "offline" | "error" | "removed" | "left";

export interface HeldBack {
  /** The owner's email, or null when the server doesn't tell. */
  owner: string | null;
  files: Array<{ path: string; action: "upload" | "move" | "delete"; ask: boolean }>;
}

export interface HostState {
  bindingId: string;
  vaultId: string;
  state: HostStateName;
  lastSyncedAt?: string;
  error?: string;
  notes?: Array<{ kind: string; key?: string; fileId: string; path: string; device: string }>;
  conflictCopies?: string[];
  backups?: string[];
  tooLarge?: string[];
  /** H2: local paths a read-only member could not upload. */
  notSynced?: string[];
  /** #v6nns3e8: what stayed here while the person could only read; `ask` until they answer. */
  heldBack?: HeldBack;
  /** H2: the vault's role, for the read-only badge. */
  role?: "owner" | "edit" | "read";
  /** The vault's name once a round is over; null when it has none. Not set while nothing new is known about it. */
  vaultName?: string | null;
  progress?: { done: number; total: number };
  brake?: Array<{ fileId: string; path: string; action: string; device: string }>;
}

export interface EngineHostDeps {
  syncDir: string;
  keys: Pick<SyncKeysStore, "vaultKeysFor" | "setVaultKey" | "deleteVaultKeys">;
  remote: () => Remote;
  storeFor: (root: string) => Promise<VaultStore> | VaultStore;
  author: CommitPlaintext["author"];
  accountId: string;
  /** Needed to unwrap a missing epoch from the server (W1/M2). */
  account?: AccountKeyPair;
  /** Only vaults open in a window run. */
  isOpen?: (root: string) => boolean;
  now?: () => Date;
  onState?: (state: HostState) => void;
  log?: (code: string) => void;
  /** Test seam; defaults to VaultSync. */
  runRound?: (params: LoopParams) => Promise<RoundOutcome>;
  /** Test seam; defaults to startFirstDevice. */
  onboard?: (params: FirstDeviceParams) => Promise<FirstDeviceResult>;
  /** Test seam for Continue/Stop/Resume; defaults to VaultSync. */
  syncFor?: (params: LoopParams) => Pick<VaultSync, "run" | "continuePending" | "stop" | "resume">;
}

interface Lock {
  running: Promise<{ retryAt?: string }> | null;
  again: boolean;
  stopped?: "closed" | "signed_out" | "refused";
}

export class SyncEngineHost {
  private readonly locks = new Map<string, Lock>();
  private readonly states = new Map<string, HostState>();
  /** Last known role per vault (H2 removal only applies to non-owners). */
  private readonly roles = new Map<string, "owner" | "edit" | "read">();
  private readonly memberNames = new Map<string, Map<string, string>>();
  private readonly namesLoaded = new Set<string>();
  private readonly namesRefreshing = new Set<string>();
  /** §8.1 rule 4: one retry timer per binding, for any round that waits. */
  private readonly waits = new Map<string, ReturnType<typeof setTimeout>>();
  /** L-W1-6: the page a live session holds per vault; rounds leave it alone. */
  private readonly livePages = new Map<string, Set<string>>();
  /** #2cfkvgw7: per vault, the rooms its live pages were left in (from the vault's live wiring). */
  private readonly liveRooms = new Map<string, NonNullable<LoopParams["liveRooms"]>>();
  private readonly liveMoves = new Map<string, NonNullable<LoopParams["liveMove"]>>();

  constructor(private readonly deps: EngineHostDeps) {}

  private clearWait(binding: Binding): void {
    const timer = this.waits.get(binding.vaultId);
    if (timer !== undefined) clearTimeout(timer);
    this.waits.delete(binding.vaultId);
  }

  private scheduleWait(binding: Binding, retryAt?: string): void {
    this.clearWait(binding);
    if (retryAt === undefined) return;
    const delay = Math.max(0, Date.parse(retryAt) - Date.now());
    const timer = setTimeout(() => {
      this.waits.delete(binding.vaultId);
      void this.run(binding).catch(() => undefined);
    }, delay);
    timer.unref?.();
    this.waits.set(binding.vaultId, timer);
  }

  /** H2: the last known role for a vault (undefined if not fetched yet). */
  roleFor(vaultId: string): "owner" | "edit" | "read" | undefined {
    return this.roles.get(vaultId);
  }

  /** L-W1-6: mark a page a live session holds for a vault (several pages per vault are allowed). */
  addLivePage(vaultId: string, path: string): void {
    let set = this.livePages.get(vaultId);
    if (!set) {
      set = new Set();
      this.livePages.set(vaultId, set);
    }
    set.add(path);
  }

  /** #2cfkvgw7: where rounds of this vault find the rooms its live pages were left in. */
  setLiveRooms(vaultId: string, rooms: NonNullable<LoopParams["liveRooms"]>): void {
    this.liveRooms.set(vaultId, rooms);
  }

  /** #kzkvfbg7: how a vault's live sessions follow a held page that another device moved. */
  setLiveMove(vaultId: string, move: NonNullable<LoopParams["liveMove"]>): void {
    this.liveMoves.set(vaultId, move);
  }

  /** L-W1-6: release one page; other live pages in the vault stay excluded. */
  removeLivePage(vaultId: string, path: string): void {
    const set = this.livePages.get(vaultId);
    if (!set) return;
    set.delete(path);
    if (set.size === 0) this.livePages.delete(vaultId);
  }

  state(vaultId: string): HostState | undefined {
    return this.states.get(vaultId);
  }

  private publish(state: HostState): void {
    this.states.set(state.vaultId, state);
    this.deps.onState?.(state);
  }

  private lock(vaultId: string): Lock {
    let lock = this.locks.get(vaultId);
    if (!lock) {
      lock = { running: null, again: false };
      this.locks.set(vaultId, lock);
    }
    return lock;
  }

  /** Start one round; a trigger while a round runs asks for exactly one more.
   * Resolves with the last round's wait deadline (§8.1) so the host's triggers
   * can retry without a socket event. */
  run(binding: Binding): Promise<{ retryAt?: string }> {
    const lock = this.lock(binding.vaultId);
    if (lock.stopped) return Promise.resolve({});
    if (this.deps.isOpen && !this.deps.isOpen(binding.localFolder)) return Promise.resolve({});
    if (lock.running) {
      lock.again = true;
      return lock.running;
    }
    const running = this.roundLoop(binding, lock).finally(() => {
      if (lock.running === running) lock.running = null;
    });
    lock.running = running;
    return running;
  }

  private async roundLoop(binding: Binding, lock: Lock): Promise<{ retryAt?: string }> {
    let retryAt: string | undefined;
    do {
      lock.again = false;
      retryAt = (await this.round(binding))?.retryAt;
    } while (lock.again && !lock.stopped);
    return retryAt ? { retryAt } : {};
  }

  private ensureNames(vaultId: string): void {
    if (this.namesLoaded.has(vaultId)) return;
    this.namesLoaded.add(vaultId);
    void loadMemberNames(this.deps.syncDir, vaultId)
      .then((names) => {
        if (names.size > 0) { this.memberNames.set(vaultId, names); return; }
        // A1: an empty cache for an already-shared vault gets one refresh on
        // start, off the round; later changes arrive on vault.members.
        if (this.namesRefreshing.has(vaultId)) return;
        this.namesRefreshing.add(vaultId);
        void this.refreshMemberNames(vaultId).finally(() => this.namesRefreshing.delete(vaultId));
      })
      .catch(() => undefined);
  }

  /** A1 / #8f59xcxa: a member's display name from the cache (live sessions name their peers). */
  personNameFor(vaultId: string, account: string): string | undefined {
    this.ensureNames(vaultId);
    return this.memberNames.get(vaultId)?.get(account);
  }

  /** A1: re-read the names cache another path (Share) just wrote. */
  async reloadMemberNames(vaultId: string): Promise<void> {
    this.memberNames.set(vaultId, await loadMemberNames(this.deps.syncDir, vaultId));
    this.namesLoaded.add(vaultId);
  }

  /** A1: refresh display names from the members endpoint (event or fetch). */
  async refreshMemberNames(vaultId?: string): Promise<void> {
    const { bindings } = await loadBindings(this.deps.syncDir).catch(() => ({ v: 1 as const, bindings: [] }));
    await Promise.all(bindings.filter((binding) => !vaultId || binding.vaultId === vaultId).map(async (binding) => {
      try {
        const remote = this.deps.remote();
        if (!remote.listMembers) {
          this.memberNames.set(binding.vaultId, await loadMemberNames(this.deps.syncDir, binding.vaultId));
          this.namesLoaded.add(binding.vaultId);
          return;
        }
        // The names are used as soon as they arrive; the cache write (atomic,
        // with flushes) only keeps them for the next start, so a slow or failed
        // write never holds them back.
        const names = namesOf(await remote.listMembers(binding.vaultId));
        this.memberNames.set(binding.vaultId, names);
        this.namesLoaded.add(binding.vaultId);
        await writeMemberNames(this.deps.syncDir, binding.vaultId, names).catch(() => this.deps.log?.("member_names_cache_failed"));
      } catch {
        this.ensureNames(binding.vaultId);
      }
    }));
  }

  private async paramsFor(binding: Binding): Promise<LoopParams> {
    if (binding.accountId !== this.deps.accountId) throw new Error("account_mismatch");
    const remote = this.deps.remote();
    const keysByEpoch = await this.deps.keys.vaultKeysFor(binding.vaultId);
    const info = remote.getVaultInfo ? await remote.getVaultInfo(binding.vaultId) : null;
    const epoch = info?.keyEpoch ?? (keysByEpoch.size > 0 ? Math.max(...keysByEpoch.keys()) : 0);
    if (!epoch) throw new Error("no_vault_key");
    // R1: load every epoch up to the current one that this device lacks. A
    // rotation wrapping from the owner (a verified member) is accepted; any
    // other sender is refused and this device keeps its old epoch.
    if (!keysByEpoch.has(epoch)) {
      if (!this.deps.account || !remote.getWrapping) throw new Error("no_vault_key");
      const ownPublic = await exportAccountPublicKey(this.deps.account);
      const verified = await loadMembers(this.deps.syncDir);
      for (let e = 1; e <= epoch; e += 1) {
        if (keysByEpoch.has(e)) continue;
        const wrapped = await remote.getWrapping(binding.vaultId, e);
        if (!wrapped) throw new Error("no_vault_key");
        const sender = wrapped.slice(1, 33);
        let trusted: Uint8Array | null = Buffer.from(sender).equals(Buffer.from(ownPublic)) ? ownPublic : null;
        if (!trusted) {
          // Verified member keys are per person, not per vault (Q5): the same
          // key may legitimately sign rotations for several vaults.
          const row = verified.find((member) => Buffer.from(member.publicKey, "base64").equals(Buffer.from(sender)));
          if (row) trusted = Buffer.from(row.publicKey, "base64");
        }
        if (!trusted) {
          this.deps.log?.(`untrusted_member_key:${binding.vaultId}`);
          throw Object.assign(new Error("untrusted_member_key"), { code: "untrusted_member_key" });
        }
        let key: Uint8Array;
        try {
          key = await unwrapVaultKey({ wrapped, recipient: this.deps.account, trustedSenderPublicKey: trusted, vaultId: binding.vaultId, epoch: e });
        } catch {
          throw Object.assign(new Error("untrusted_wrapping"), { code: "untrusted_wrapping" });
        }
        await this.deps.keys.setVaultKey(binding.vaultId, e, key);
        keysByEpoch.set(e, key);
        // Self-wrap a new epoch so this account's other devices don't need the
        // owner's wrapping again.
        if (remote.putWrapping && !Buffer.from(sender).equals(Buffer.from(ownPublic))) {
          const self = await wrapVaultKey({ vaultKey: key, sender: this.deps.account, recipientPublicKey: ownPublic, vaultId: binding.vaultId, epoch: e });
          await remote.putWrapping(binding.vaultId, e, self).catch(() => {
            // R1: remember it, so repairPending rewrites the self-wrap later.
            void recordPendingSelfWrap(this.deps.syncDir, binding.vaultId, e).catch(() => undefined);
          });
        }
      }
    }
    const root = binding.localFolder;
    const bindingDir = join(this.deps.syncDir, binding.bindingId);
    // A1: names come from the in-memory cache (loaded once, refreshed on
    // vault.members and on a members fetch); no I/O in the round.
    this.ensureNames(binding.vaultId);
    const memberNames = this.memberNames.get(binding.vaultId) ?? new Map<string, string>();
    // H2: never derive a role from a null 404; persist a real one so a
    // restart still knows an owner from a member.
    if (info?.role) {
      // Before anything acts on the new role, and not optional: it also records
      // that a reader became an editor (#v6nns3e8). `binding` can be an older copy.
      await setBindingRole(this.deps.syncDir, binding.bindingId, info.role);
      this.roles.set(binding.vaultId, info.role);
    }
    const knownRole = info?.role ?? this.roles.get(binding.vaultId) ?? binding.role;
    return {
      root,
      bindingDir,
      role: knownRole ?? "read",
      personNameFor: (account: string) => memberNames.get(account),
      syncDir: this.deps.syncDir,
      bindingId: binding.bindingId,
      vaultId: binding.vaultId,
      remote,
      store: await this.deps.storeFor(root),
      vaultKey: keysByEpoch.get(epoch)!,
      keysByEpoch,
      epoch,
      author: this.deps.author,
      shouldStop: () => this.locks.get(binding.vaultId)?.stopped === "closed",
      excludePaths: () => this.livePages.get(binding.vaultId) ?? new Set<string>(),
      liveRooms: {
        get: (path: string) => this.liveRooms.get(binding.vaultId)?.get(path),
        take: (path: string) => this.liveRooms.get(binding.vaultId)?.take(path),
      },
      liveMove: async (move, apply) => {
        const follow = this.liveMoves.get(binding.vaultId);
        if (!follow) throw Object.assign(new Error("no_session"), { code: "no_session" });
        await follow(move, apply);
      },
      onProgress: (done, total) => this.publish({ bindingId: binding.bindingId, vaultId: binding.vaultId, state: "syncing", progress: { done, total } }),
      // #952e56mm: the round's codes (failed downloads, merges, copies kept once) go to the app's log.
      log: (code: string) => this.deps.log?.(code),
      ...(this.deps.now ? { now: this.deps.now } : {}),
    };
  }

  private async round(binding: Binding): Promise<RoundOutcome | undefined> {
    this.clearWait(binding);
    const base: HostState = {
      bindingId: binding.bindingId,
      vaultId: binding.vaultId,
      state: binding.pending ? "pending" : "syncing",
    };
    this.publish(base);
    try {
      const params = await this.paramsFor(binding);
      const outcome: RoundOutcome = this.deps.runRound ? await this.deps.runRound(params) : await new VaultSync(params).run();
      const role = this.roles.get(binding.vaultId) ?? binding.role;
      const freshNotes = outcome.notes?.length ? await appendNotes(this.deps.syncDir, binding.bindingId, outcome.seq, outcome.notes) : [];
      this.publish({
        bindingId: binding.bindingId,
        vaultId: binding.vaultId,
        state: outcome.pending ? "brake" : outcome.paused ? "paused" : outcome.waiting ? "syncing" : "idle",
        lastSyncedAt: (this.deps.now?.() ?? new Date()).toISOString(),
        ...(freshNotes.length ? { notes: freshNotes.map((note) => ({ kind: "came-back" as const, key: note.key, fileId: note.fileId, path: note.path, device: note.device })) } : {}),
        ...(outcome.conflictCopies ? { conflictCopies: outcome.conflictCopies } : {}),
        ...(outcome.backups ? { backups: outcome.backups } : {}),
        ...(outcome.tooLarge ? { tooLarge: outcome.tooLarge } : {}),
        ...(outcome.notSynced ? { notSynced: outcome.notSynced } : {}),
        ...(outcome.heldBack ? { heldBack: { owner: await ownerEmailOf(this.deps.remote(), binding.vaultId), files: outcome.heldBack } } : {}),
        ...(role ? { role } : {}),
        vaultName: await readLocalVaultName(binding.localFolder),
        ...(outcome.pending ? { brake: (outcome.pending as { items: Array<{ fileId: string; path: string; action: string; device: string }> }).items } : {}),
      });
      this.scheduleWait(binding, outcome.retryAt);
      return outcome;
    } catch (error) {
      const status = error instanceof Error && "status" in error ? ((error as { status?: number }).status ?? 0) : 0;
      const rawCode = error instanceof Error && "code" in error ? String((error as { code?: unknown }).code) : "";
      const message0 = error instanceof Error ? error.message : "";
      const code = /^[a-z0-9_]+$/i.test(rawCode) ? rawCode : /^[a-z0-9_]+$/i.test(message0) ? message0 : "internal";
      const causeCode = String((error as { cause?: { code?: unknown } }).cause?.code ?? "");
      const network =
        status === 0 &&
        (message0 === "fetch failed" ||
          (error as Error)?.name === "AbortError" || (error as Error)?.name === "TimeoutError" ||
          ["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT"].includes(causeCode) ||
          /timeout/i.test(message0) && status === 0);
      const deviceRemoved = status === 403 && code === "device_session_required";
      const vaultName = code === FOLDER_REPLACED ? null : await readLocalVaultName(binding.localFolder);
      const state: HostStateName = status === 401 || status === 403 ? "error" : status >= 500 || network ? "offline" : "error";
      this.publish({
        bindingId: binding.bindingId,
        vaultId: binding.vaultId,
        state,
        error: status === 401 ? "signed_out" : deviceRemoved ? "device_removed" : status === 403 ? code : status >= 500 || network ? "offline" : code,
        vaultName,
      });
      if (status === 401) this.lock(binding.vaultId).stopped = "signed_out";
      else if (deviceRemoved) this.lock(binding.vaultId).stopped = "closed";
      else if (status === 403) this.lock(binding.vaultId).stopped = "refused";
      else if (status === 404 && code === "vault_not_found") await this.confirmRemoved(binding);
      return undefined;
    }
  }

  private async lockedAction(binding: Binding, action: () => Promise<RoundOutcome | undefined>): Promise<void> {
    const lock = this.lock(binding.vaultId);
    if (lock.stopped === "closed") return;
    this.clearWait(binding);
    const previous = lock.running ?? Promise.resolve<{ retryAt?: string }>({});
    let outcome: RoundOutcome | undefined;
    const run = previous.then(async () => {
      outcome = await action();
      return {};
    });
    lock.running = run;
    try {
      await run;
    } finally {
      if (lock.running === run) lock.running = null;
    }
    this.scheduleWait(binding, outcome?.retryAt);
    const again = lock.again;
    lock.again = false;
    if (again && !lock.stopped) await this.run(binding);
  }

  private async syncFor(binding: Binding): Promise<Pick<VaultSync, "run" | "continuePending" | "stop" | "resume">> {
    const params = await this.paramsFor(binding);
    return this.deps.syncFor?.(params) ?? new VaultSync(params);
  }

  continueBrake(binding: Binding): Promise<void> {
    return this.lockedAction(binding, async () => (await this.syncFor(binding)).continuePending());
  }

  /** #v6nns3e8: send the held files the person was shown, or leave them here. */
  async answerHeldBack(binding: Binding, answer: { upload: boolean; files: string[] }): Promise<void> {
    await this.lockedAction(binding, async () => {
      await answerHeldBack(join(this.deps.syncDir, binding.bindingId), answer);
      return undefined;
    });
    await this.run(binding);
  }

  /** A live session would send the page's local text: not while it is held back. Unknown counts as held. A reader's session sends nothing. */
  async isHeldBack(binding: Binding, path: string): Promise<boolean> {
    if ((this.roles.get(binding.vaultId) ?? binding.role) === "read") return false;
    return isHeldBack(join(this.deps.syncDir, binding.bindingId), path).catch(() => true);
  }

  stop(binding: Binding): Promise<void> {
    return this.lockedAction(binding, async () => {
      await (await this.syncFor(binding)).stop();
      this.publish({ bindingId: binding.bindingId, vaultId: binding.vaultId, state: "paused" });
      return undefined;
    });
  }

  async resume(binding: Binding): Promise<void> {
    await this.lockedAction(binding, async () => {
      await (await this.syncFor(binding)).resume();
      return undefined;
    });
    this.lock(binding.vaultId).stopped = undefined;
    await this.run(binding);
  }

  /** Remove the local binding only; the vault and the server copy stay. */
  async turnOff(binding: Binding): Promise<void> {
    this.clearWait(binding);
    this.lock(binding.vaultId).stopped = "closed";
    await this.locks.get(binding.vaultId)?.running?.catch(() => undefined);
    await updateBindings(this.deps.syncDir, (bindings) => bindings.filter((item) => item.bindingId !== binding.bindingId));
    await rm(join(this.deps.syncDir, binding.bindingId), { recursive: true, force: true });
    await markTurnedOff(this.deps.syncDir, binding.localFolder, binding.vaultId);
    this.publish({ bindingId: binding.bindingId, vaultId: binding.vaultId, state: "off" });
  }

  /** H2: a 404 is only suspicious; a fresh getVaultInfo 404 confirms removal. */
  private async confirmRemoved(binding: Binding): Promise<boolean> {
    // H2: only a known edit/read role can be removed; an owner or an unknown
    // role (no persisted value, e.g. after a restart) stays an error.
    const knownRole = this.roles.get(binding.vaultId) ?? binding.role;
    if (knownRole !== "edit" && knownRole !== "read") return false;
    const remote = this.deps.remote();
    if (!remote.getVaultInfo) return false;
    let info: { id: string } | null | undefined;
    try {
      info = await remote.getVaultInfo(binding.vaultId);
    } catch (error) {
      // A network error, timeout, 5xx, 401/403 or expired session never confirms.
      void error;
      return false;
    }
    if (info !== null) return false;
    await this.deps.keys.deleteVaultKeys(binding.vaultId).catch(() => this.deps.log?.("removed_cleanup_failed"));
    await clearPendingForVault(this.deps.syncDir, binding.vaultId).catch(() => this.deps.log?.("removed_cleanup_failed"));
    await markTurnedOff(this.deps.syncDir, binding.localFolder, binding.vaultId).catch(() => this.deps.log?.("removed_cleanup_failed"));
    this.lock(binding.vaultId).stopped = "closed";
    this.publish({ bindingId: binding.bindingId, vaultId: binding.vaultId, state: "removed", error: "removed" });
    return true;
  }

  /** H2: this device leaves a shared vault (the server's 2xx is the confirmation). */
  async left(binding: Binding): Promise<void> {
    this.clearWait(binding);
    await this.deps.keys.deleteVaultKeys(binding.vaultId).catch(() => this.deps.log?.("left_cleanup_failed"));
    await clearPendingForVault(this.deps.syncDir, binding.vaultId).catch(() => this.deps.log?.("left_cleanup_failed"));
    await markTurnedOff(this.deps.syncDir, binding.localFolder, binding.vaultId).catch(() => this.deps.log?.("left_cleanup_failed"));
    this.lock(binding.vaultId).stopped = "closed";
    this.publish({ bindingId: binding.bindingId, vaultId: binding.vaultId, state: "left", error: "left" });
  }

  /**
   * H2: one re-check per non-owner binding. Called at start (a retried key
   * cleanup) and on a 4403 socket close. Unknown roles are skipped.
   */
  async recheckShared(): Promise<void> {
    const { bindings } = await loadBindings(this.deps.syncDir).catch(() => ({ v: 1 as const, bindings: [] }));
    for (const binding of bindings) {
      if (binding.accountId !== this.deps.accountId) continue;
      const known = this.roles.get(binding.vaultId) ?? binding.role;
      if (known !== "edit" && known !== "read") continue;
      await this.confirmRemoved(binding);
    }
  }

  /** Stop the host for a vault; waits for the running round (outbox stays). */
  async close(binding: Binding): Promise<void> {
    this.clearWait(binding);
    const lock = this.lock(binding.vaultId);
    lock.stopped = "closed";
    await lock.running?.catch(() => undefined);
  }

  /** Reopen a vault after close, sign-in or Resume. */
  open(binding: Binding): void {
    const lock = this.lock(binding.vaultId);
    if (lock.stopped === "closed") lock.stopped = undefined;
  }

  /** W3c: folder-sync detection for the current vault. */
  async detect(root: string) {
    return detectFolderSync(root, process.env);
  }

  /** W3c: first-device turn-on for a folder. */
  async turnOnFolder(root: string, confirmNotSynced = false): Promise<FirstDeviceResult> {
    const account = this.deps.account;
    if (!account) throw Object.assign(new Error("not_ready"), { code: "not_ready" });
    const remote = this.deps.remote();
    const turnedOff = await turnedOffVault(this.deps.syncDir, root);
    if (turnedOff) {
      // A vault this account can't see any more can't be reconnected, so the folder starts a new one
      // (#c9v8wfkg). Only the server's "not found" says so: offline, the record stays.
      const lost = remote.getVaultInfo ? (await remote.getVaultInfo(turnedOff)) === null : false;
      if (!lost) throw Object.assign(new Error("needs_linking"), { code: "needs_linking", vaultId: turnedOff });
      await clearTurnedOff(this.deps.syncDir, root);
    }
    return this.turnOn({
      syncDir: this.deps.syncDir,
      root,
      remote,
      store: await this.deps.storeFor(root),
      accountId: this.deps.accountId,
      account,
      author: this.deps.author,
      confirmNotSynced,
      name: basename(resolve(root)),
      env: process.env,
    });
  }

  /** Rename the vault for every device (#qbasczih); the folder keeps its name. */
  async renameVault(binding: FoundBinding<Binding>, name: string): Promise<void> {
    const refuse = (code: string) => Object.assign(new Error(code), { code });
    if (binding.folderReplaced) throw refuse(FOLDER_REPLACED);
    if (binding.role === "read") throw refuse("read_only");
    if (!(await writeVaultName(binding.localFolder, name, this.deps.now?.() ?? new Date()))) return;
    await this.run(binding);
    // Signed out, no round runs to report it.
    const current = this.state(binding.vaultId);
    if (this.lock(binding.vaultId).stopped && current) this.publish({ ...current, vaultName: await readLocalVaultName(binding.localFolder) });
  }

  /** W3c: read-only link preview for a chosen server vault. */
  async previewLinkFolder(input: { root: string; vaultId: string; bindingId: string; confirmNotSynced?: boolean }): Promise<{ summary: string; files: string[]; sharing?: LinkSharing; readOnly?: LinkReadOnly; execute(): Promise<void> }> {
    const remote = this.deps.remote();
    const keys = await this.deps.keys.vaultKeysFor(input.vaultId);
    const info = remote.getVaultInfo ? await remote.getVaultInfo(input.vaultId) : null;
    const epoch = info?.keyEpoch ?? (keys.size ? Math.max(...keys.keys()) : undefined);
    if (!epoch) throw Object.assign(new Error("no_vault_key"), { code: "no_vault_key" });
    let vaultKey = keys.get(epoch);
    if (!vaultKey) {
      if (!this.deps.account || !remote.getWrapping) throw Object.assign(new Error("no_vault_key"), { code: "no_vault_key" });
      const wrapped = await remote.getWrapping(input.vaultId, epoch);
      if (!wrapped) throw Object.assign(new Error("no_vault_key"), { code: "no_vault_key" });
      vaultKey = await unwrapVaultKey({ wrapped, recipient: this.deps.account, trustedSenderPublicKey: await exportAccountPublicKey(this.deps.account), vaultId: input.vaultId, epoch });
      keys.set(epoch, vaultKey);
    }
    const params: LinkParams = {
      syncDir: this.deps.syncDir,
      root: input.root,
      bindingId: input.bindingId,
      remote: info?.role === "read" ? withoutUploads(remote) : remote,
      store: await this.deps.storeFor(input.root),
      vaultId: input.vaultId,
      accountId: this.deps.accountId,
      vaultKey,
      keysByEpoch: keys,
      epoch,
      author: this.deps.author,
      ...(info?.role ? { role: info.role } : {}),
      ...(this.deps.now ? { now: this.deps.now } : {}),
      ...(input.confirmNotSynced ? { confirmNotSynced: true } : {}),
      env: process.env,
    };
    const preview = await previewLink(params);
    const sharing = await linkSharing(info?.role, preview.preview.plan.actions, async () => (await remote.listMembers?.(input.vaultId)) ?? []);
    const readOnly = linkReadOnly(info?.role, preview.preview.plan.actions);
    return {
      ...(sharing ? { sharing } : {}),
      ...(readOnly ? { readOnly } : {}),
      summary: preview.preview.summary,
      files: preview.preview.plan.actions
        .filter((action) => action.action === "download" || action.action === "upload" || action.action === "conflict-copy")
        .map((action) => action.path)
        .sort(),
      execute: async () => {
        await preview.execute().catch(ignoreRefusedUpload);
        await this.deps.keys.setVaultKey(input.vaultId, epoch, vaultKey);
        await clearTurnedOff(this.deps.syncDir, input.root);
      },
    };
  }

  /** First device: save the returned vault key before reporting success. */
  async turnOn(params: FirstDeviceParams): Promise<FirstDeviceResult> {
    const result = await (this.deps.onboard ?? startFirstDevice)(params);
    await this.deps.keys.setVaultKey(result.binding.vaultId, result.epoch, result.vaultKey);
    return result;
  }

  /** U4: came-back notes for this binding (app data, capped at 50). */
  listNotes(binding: Binding): Promise<StoredSyncNote[]> {
    return listNotes(this.deps.syncDir, binding.bindingId);
  }

  /** W2b: the binding's applied head seq, for filtering vault.updated. */
  async appliedSeq(binding: Binding): Promise<number> {
    const index = await loadIndex(join(this.deps.syncDir, binding.bindingId, "index.json")).catch(() => null);
    return index?.head?.seq ?? 0;
  }

  /** W2b: surface a socket auth stop in the vault state. */
  stopForAuth(binding: Binding, error: "signed_out" | "not_allowlisted" | "device_removed"): void {
    this.clearWait(binding);
    this.lock(binding.vaultId).stopped = error === "signed_out" ? "signed_out" : error === "device_removed" ? "closed" : "refused";
    this.publish({ bindingId: binding.bindingId, vaultId: binding.vaultId, state: "error", error });
  }

  /** #e38iyzkh: whose vault this is, before it is downloaded. Throws when the account can't see it. */
  async vaultOwner(vaultId: string): Promise<{ vaultId: string; ownerEmail: string | null; own: boolean }> {
    const remote = this.deps.remote();
    const info = remote.getVaultInfo ? await remote.getVaultInfo(vaultId) : null;
    if (!info) throw Object.assign(new Error("vault_not_found"), { code: "vault_not_found" });
    const { own, ownerEmail } = await vaultOwnerOf(remote, vaultId, info.role ?? "");
    return { vaultId, ownerEmail: ownerEmail ?? null, own };
  }

  /** W-11: the account's server vaults with decrypted facts (or unreadable). */
  async listVaults(): Promise<VaultListItem[]> {
    return listVaultFacts({
      remote: this.deps.remote(),
      keys: this.deps.keys,
      ...(this.deps.account ? { account: this.deps.account } : {}),
    });
  }

  /** Read the binding for a folder, if any. With `folderReplaced`, every round refuses to run. */
  async bindingFor(root: string): Promise<FoundBinding<Binding> | undefined> {
    const binding = await findBindingFor((await loadBindings(this.deps.syncDir)).bindings, root);
    // Found by another spelling of the path (a symlink): work in the folder as it is open now,
    // or the open-vault checks, which compare paths, would skip every round.
    return binding && binding.localFolder !== root ? { ...binding, localFolder: root } : binding;
  }
}

/** W1/M4: bind the host to the app's real session, remote, keys store and vaults. */
export function createEngineHost(options: {
  setup: { linkConnection(): { baseUrl: () => string; getAccessToken: () => Promise<string | null>; getDeviceSession: (force?: boolean) => Promise<string> } };
  keys: SyncKeysStore;
  storeFor: (root: string) => Promise<VaultStore> | VaultStore;
  author: CommitPlaintext["author"];
  accountId: string;
  account?: AccountKeyPair;
  syncDir: string;
  isOpen?: (root: string) => boolean;
  now?: () => Date;
  onState?: (state: HostState) => void;
  log?: (code: string) => void;
}): SyncEngineHost {
  return new SyncEngineHost({
    syncDir: options.syncDir,
    keys: options.keys,
    remote: () => createHttpRemote(options.setup.linkConnection()),
    storeFor: options.storeFor,
    author: options.author,
    accountId: options.accountId,
    ...(options.account ? { account: options.account } : {}),
    ...(options.isOpen ? { isOpen: options.isOpen } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.onState ? { onState: options.onState } : {}),
  });
}
