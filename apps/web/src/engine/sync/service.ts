/**
 * B10a: the sync service inside the Engine Worker. One writer over the live
 * vault; keys never leave the Worker (it reads the B8 IndexedDB stores), and
 * the binding data lives under `/vault/.gumply/sync` (persisted, never synced).
 */
import {
  decryptCommit,
  decryptSnapshot,
  frameEpoch,
  fromBase64,
  importAccountPublicKey,
  importVaultKeyBase,
  unwrapVaultKeyWithKey,
  type VaultKey,
} from "@gumply/sync-crypto";
import { decodeSnapshot } from "@gumply/sync-engine/manifest";
import { createHttpRemote, type Remote } from "@gumply/sync-engine/remote";
import {
  loadBindings,
  previewLink,
  updateBindings,
  setBindingRole,
  startFirstDevice,
  type Binding,
} from "@gumply/sync-engine/onboarding";
import { answerHeldBack, VaultSync, type LoopParams, type RoundOutcome } from "@gumply/sync-engine/loop";
import { readLocalVaultName, readVaultName, writeVaultName } from "@gumply/sync-engine/vault-name";
import type { EngineVaultStore } from "@gumply/sync-engine/vault-port";
import type { CommitPlaintext } from "@gumply/sync-engine/types";
import { vaultKeysFor, type BrowserKeyMaterial } from "../../lib/browser-keys.js";
import { WorkerAuth, type WorkerAuthConfig } from "./worker-auth.js";
import { SyncSocketTrigger } from "./trigger.js";
import { WakeWatch } from "./wake-watch.js";
import { BrowserLive, liveEditingBuilt, type LiveLocks } from "./live.js";
import { createLiveBridgeGate } from "@gumply/sync-engine/live/live-ready";
import type { LiveVaultStore } from "@gumply/sync-engine/live/vault-live";

export const ROOT = "/vault";
export const SYNC_DIR = "/vault/.gumply/sync";

export interface BrowserSyncConfig extends WorkerAuthConfig {
  sharedComputer?: boolean;
  /** Page-created target: download this server vault into the fresh current vault. */
  openVaultId?: string;
}

export interface VaultFact {
  vaultId: string;
  readable: boolean;
  /** From the vault's `.gumply/vault.json`; none until it has that file. */
  name?: string;
  deviceName?: string;
  createdAt?: string;
  fileCount?: number;
}

export interface BrowserHeldBack {
  owner: string | null;
  files: NonNullable<RoundOutcome["heldBack"]>;
}

export interface BrowserSyncState {
  kind: "vault";
  bindingId: string;
  vaultId: string;
  state: "off" | "pending" | "syncing" | "idle" | "paused" | "offline" | "error";
  lastSyncedAt?: string;
  error?: string;
  /** The vault's name when a round is over; null when it has none. */
  vaultName?: string | null;
  /** #v6nns3e8: what stayed here while the person could only read. */
  heldBack?: BrowserHeldBack;
  progress?: { done: number; total: number };
}

export interface BrowserAccountState {
  kind?: undefined;
  phase: "signed-out" | "needs-setup" | "needs-recovery" | "ready";
  accountId?: string;
  deviceId?: string;
  deviceName?: string;
  vaultId?: string;
  /** This account's role on the bound vault (#sy2rben6). */
  role?: Binding["role"];
  vaultName?: string;
  heldBack?: BrowserHeldBack;
  state?: BrowserSyncState["state"];
}

export interface SyncAuth {
  material(): Promise<BrowserKeyMaterial | null>;
  updateMaterial(change: (latest: BrowserKeyMaterial) => BrowserKeyMaterial): Promise<BrowserKeyMaterial>;
  getAccessToken(): Promise<string | null>;
  deviceSession(force?: boolean): Promise<string>;
  wsTicket?(): Promise<string>;
  refreshDeviceSession?(): Promise<void>;
}

export interface BrowserSyncDeps {
  store: EngineVaultStore;
  post: (message: unknown) => void;
  now?: () => Date;
  /** Test seams; production builds the real Worker auth/remote/round. */
  auth?: SyncAuth;
  remote?: Remote;
  currentBinding?: () => Promise<Binding | null>;
  download?: (vaultId: string, material: BrowserKeyMaterial) => Promise<boolean>;
  previewLink?: typeof previewLink;
  runRound?: (params: LoopParams) => Promise<RoundOutcome>;
  /** Test seam for the first-device path. */
  firstDevice?: typeof startFirstDevice;
  /** Test seam for the socket trigger's connection state. */
  trigger?: { connected: boolean; start(): void; stop(): void };
  /** #rhvuk939: the store live editing reads and writes (the Worker's `VaultStore`); none, no live editing. */
  liveStore?: LiveVaultStore;
  /** Web Locks (tabs); defaults to `navigator.locks`. */
  locks?: LiveLocks | null;
  /** The kill switch; defaults to the build flag. */
  liveEnabled?: () => boolean;
}

export class BrowserSyncService {
  private readonly auth: SyncAuth;
  private remote: Remote | null = null;
  private binding: Binding | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private startRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private rerun = false;
  private closed = false;
  private visible = true;
  private heldBack: BrowserHeldBack | undefined;
  /** Answers waiting for the next round, which alone may write the sync state. */
  private heldAnswers: Array<{ upload: boolean; files: string[] }> = [];
  private lastState: BrowserSyncState["state"] | undefined;
  private socketTrigger: { connected: boolean; start(): void; stop(): void; wake?(): void; offline?(): void } | null = null;
  /** #acbkcdbh: sleep, network and visibility signs that the socket may be dead. */
  private readonly wakeWatch = new WakeWatch({
    wake: () => this.socketTrigger?.wake?.(),
    offline: () => this.socketTrigger?.offline?.(),
  });
  private live: BrowserLive | null = null;
  /** Who `start()` last bound and connected as, while that still runs. */
  private startedAs: string | null = null;
  /** The pages rounds leave alone, other tabs' included, as of the round's start. */
  private excluded: ReadonlySet<string> = new Set();
  /** The vault's role as the server last said. */
  private role: Binding["role"] | undefined;
  /** The round in progress, to wait for. */
  private current: Promise<void> | null = null;
  /** #rwxt36fx: the startup gate, so a live open waits for the bridge instead of failing as not_live. */
  private readonly liveGate = createLiveBridgeGate<BrowserLive>();
  private started = false;

  constructor(
    private readonly deps: BrowserSyncDeps,
    private readonly config: BrowserSyncConfig,
  ) {
    this.auth = deps.auth ?? new WorkerAuth(config);
  }

  start(): Promise<void> {
    this.started = true;
    const finish = this.liveGate.begin();
    const run = this.startInner();
    void run.then(() => { finish(this.live ?? null); }, () => { finish(null); });
    return run;
  }

  private async startInner(): Promise<void> {
    this.startedAs = null;
    this.socketTrigger?.stop();
    this.socketTrigger = null;
    this.closed = false;
    let phase: BrowserAccountState["phase"] = "needs-setup";
    if (this.config.sharedComputer) {
      this.publishAccount({ phase: "signed-out" });
      return;
    }
    try {
      const material = await this.auth.material();
      if (!material?.accountPrivateKey || !material.setupConfirmed) {
        this.publishAccount({ phase: material ? "needs-recovery" : "needs-setup" });
        return;
      }
      this.remote = this.remoteFor();
      phase = "ready";
      this.publishAccount(await this.accountState());
      if (this.config.openVaultId) {
        const openVaultId = this.config.openVaultId;
        // A binding already there means the download happened (or the marker
        // was lost); never download twice or add a second binding.
        const exists = await this.currentBinding();
        const downloaded = exists
          ? true
          : this.deps.download
            ? await this.deps.download(openVaultId, material)
            : await this.download(openVaultId, material);
        if (!downloaded) {
          // Another tab holds the download lock; re-check when it finishes.
          this.startRetryTimer ??= setTimeout(() => {
            this.startRetryTimer = null;
            void this.start();
          }, 1_000);
          return;
        }
        if (downloaded) {
          this.config.openVaultId = undefined;
          this.deps.post({ type: "sync-open-done", vaultId: openVaultId });
        }
      }
      this.binding = await this.currentBinding();
      if (this.binding) {
        await this.activateBinding();
        this.startedAs = startedKey(material);
      }
    } catch (error) {
      this.publishAccount(
        phase === "ready"
          ? ({ phase, state: "error", ...(messageCode(error) ? { error: messageCode(error)! } : {}) } as unknown as BrowserAccountState)
          : { phase },
      );
    }
  }

  /** Still bound and connected as the same device of the same account to the same vault. */
  private async unchangedSinceStart(): Promise<boolean> {
    const startedAs = this.startedAs;
    const binding = this.binding;
    // stop() and start() clear `startedAs`, so it is only set while bound and connected.
    if (!startedAs || !binding) return false;
    const material = await this.auth.material();
    if (!material?.accountPrivateKey || !material.setupConfirmed || startedKey(material) !== startedAs) return false;
    return (await this.currentBinding())?.bindingId === binding.bindingId;
  }

  stop(): void {
    this.startedAs = null;
    this.closed = true;
    void this.live?.close();
    this.live = null;
    this.socketTrigger?.stop();
    this.socketTrigger = null;
    this.wakeWatch.stop();
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.startRetryTimer) clearTimeout(this.startRetryTimer);
    this.timer = null;
    this.debounce = null;
    this.retryTimer = null;
    this.startRetryTimer = null;
  }

  /** A local write just landed; run soon (coalesced). */
  noteLocalChange(): void {
    if (this.closed) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.runRound();
    }, 750);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.wakeWatch.visibility(visible);
    if (visible) void this.runRound();
  }

  private remoteFor(): Remote {
    if (this.deps.remote) return this.deps.remote;
    return createHttpRemote({
      baseUrl: () => this.config.apiUrl,
      getAccessToken: () => this.auth.getAccessToken(),
      getDeviceSession: (force) => this.auth.deviceSession(force),
    });
  }

  private async activateBinding(): Promise<void> {
    if (!this.binding) return;
    await this.runRound();
    // Socket triggers rounds; the 30 s poll is fallback only while it is down.
    this.socketTrigger?.stop();
    this.socketTrigger = this.deps.trigger ?? this.createSocketTrigger();
    this.socketTrigger.start();
    this.wakeWatch.start();
    this.timer ??= setInterval(() => {
      if (this.visible && !this.socketTrigger?.connected) void this.runRound();
    }, 30_000);
    await this.startLive().catch(() => undefined);
  }

  private liveEnabled(): boolean {
    return this.deps.liveEnabled ? this.deps.liveEnabled() : liveEditingBuilt();
  }

  private locks(): LiveLocks | null {
    if (this.deps.locks !== undefined) return this.deps.locks;
    const locks = typeof navigator === "undefined" ? undefined : (navigator as unknown as { locks?: LiveLocks }).locks;
    return locks ?? null;
  }

  /** #rhvuk939: the live bridge for the bound vault, on the trigger's socket. */
  private async startLive(): Promise<void> {
    await this.live?.close();
    this.live = null;
    const socket = this.socketTrigger;
    const binding = this.binding;
    if (!this.liveEnabled() || !this.deps.liveStore || !binding || !(socket instanceof SyncSocketTrigger)) return;
    const material = await this.auth.material();
    if (!material?.accountPrivateKey) return;
    const params = await this.params(binding);
    if (this.closed || this.binding !== binding || this.socketTrigger !== socket) return;
    this.live = new BrowserLive({
      socket,
      identity: { account: material.accountId, device: material.deviceId, deviceName: material.deviceName },
      vaultId: binding.vaultId,
      bindingDir: `${SYNC_DIR}/${binding.bindingId}`,
      root: ROOT,
      liveDir: `${SYNC_DIR}/live/${binding.vaultId}`,
      vaultKeys: params.keysByEpoch,
      epoch: params.epoch,
      readOnly: () => {
        const role = this.role ?? this.binding?.role;
        return role !== "owner" && role !== "edit";
      },
      store: this.deps.liveStore,
      runRound: () => this.roundNow(),
      post: (message) => this.deps.post(message),
      locks: this.locks(),
      // #ew4nn2je, #n44wbb6y: the live codes (lags, refusals, failures) in the browser console, so a
      // report from a real browser names what happened.
      log: (code) => console.info(`[gumply live] ${code}`),
    });
  }

  /** A round that starts now and is waited for, also when another tab holds the sync lock. */
  private async roundNow(): Promise<void> {
    while (this.current) await this.current.catch(() => undefined);
    await this.runRound(true);
  }

  private createSocketTrigger(): SyncSocketTrigger {
    return new SyncSocketTrigger({
      apiUrl: this.config.apiUrl,
      vaultId: this.binding?.vaultId ?? "",
      getTicket: async () => {
        if (!this.auth.wsTicket) throw new Error("tickets_unavailable");
        return this.auth.wsTicket();
      },
      onReauth: async () => {
        // 4401: the device session is gone; refresh it (and the sign-in) first.
        await this.auth.refreshDeviceSession?.();
      },
      onEvent: (event) => this.socketEvent(event),
      onConnection: (connected) => {
        if (connected) void this.runRound();
      },
    });
  }

  private async accountState(): Promise<BrowserAccountState> {
    const material = await this.auth.material();
    if (!material) return { phase: "needs-setup" };
    if (!material.accountPrivateKey || !material.setupConfirmed) return { phase: "needs-recovery" };
    return {
      phase: "ready",
      accountId: material.accountId,
      deviceId: material.deviceId,
      deviceName: material.deviceName,
      ...(this.binding ? { vaultId: this.binding.vaultId, ...(this.lastState ? { state: this.lastState } : {}) } : {}),
    };
  }

  private async state(): Promise<BrowserAccountState> {
    // Signed out the binding isn't loaded, but the vault is still bound and named.
    const bound = this.binding ?? (await this.currentBinding().catch(() => null));
    const account = await this.accountState();
    const vaultName = bound ? await readLocalVaultName(ROOT) : null;
    const vaultId = bound && (this.binding || account.phase === "ready") ? { vaultId: bound.vaultId } : {};
    const role = this.role ?? bound?.role;
    return {
      ...account,
      ...vaultId,
      ...(role === "owner" || role === "edit" || role === "read" ? { role } : {}),
      ...(vaultName ? { vaultName } : {}),
      ...(this.binding && this.heldBack ? { heldBack: this.heldBack } : {}),
    };
  }

  private socketEvent(event: unknown): void {
    const name = (event as { event?: unknown }).event;
    const vault = (event as { vault?: unknown }).vault;
    if ((name === "vault.updated" || name === "vault.members") && vault === this.binding?.vaultId) {
      void this.runRound();
    }
  }

  private publishAccount(state: BrowserAccountState): void {
    this.deps.post({ type: "sync-state", state });
  }

  private publishVault(patch: Partial<BrowserSyncState> & Pick<BrowserSyncState, "state">): void {
    if (!this.binding) return;
    this.lastState = patch.state;
    this.deps.post({
      type: "sync-state",
      state: {
        kind: "vault",
        bindingId: this.binding.bindingId,
        vaultId: this.binding.vaultId,
        ...patch,
      },
    });
  }

  private async currentBinding(): Promise<Binding | null> {
    if (this.deps.currentBinding) return this.deps.currentBinding();
    const { bindings } = await loadBindings(SYNC_DIR);
    return bindings.find((binding) => binding.localFolder === ROOT) ?? null;
  }

  private async author(material: BrowserKeyMaterial): Promise<CommitPlaintext["author"]> {
    return { account: material.accountId, device: material.deviceId, deviceName: material.deviceName };
  }

  private async keysFor(material: BrowserKeyMaterial, vaultId: string, epoch: number): Promise<Map<number, VaultKey>> {
    const owned = vaultKeysFor(material, vaultId);
    const keys = new Map<number, VaultKey>();
    for (const [keyEpoch, key] of owned) keys.set(keyEpoch, key);
    if (keys.has(epoch)) return keys;
    if (!this.remote?.getWrapping || !material.accountPrivateKey) throw new Error("no_vault_key");
    for (let e = 1; e <= epoch; e += 1) {
      if (keys.has(e)) continue;
      const wrapped = await this.remote.getWrapping(vaultId, e);
      if (!wrapped) throw new Error("no_vault_key");
      const raw = await unwrapVaultKeyWithKey({
        wrapped,
        recipientPrivateKey: material.accountPrivateKey,
        recipientPublicKey: material.accountPublicKey,
        trustedSenderPublicKey: material.accountPublicKey,
        vaultId,
        epoch: e,
      });
      // Transient raw bytes: import as a non-extractable base key and zero them.
      keys.set(e, await importVaultKeyBase(raw));
      raw.fill(0);
    }
    for (const [keyEpoch, key] of keys) owned.set(keyEpoch, key as CryptoKey);
    const next = await this.auth.updateMaterial((latest) => {
      const merged = new Map(latest.vaultKeys);
      const target = new Map(merged.get(vaultId) ?? []);
      for (const [keyEpoch, key] of keys) target.set(keyEpoch, key as CryptoKey);
      merged.set(vaultId, target);
      return { ...latest, vaultKeys: merged };
    });
    Object.assign(material, next);
    return keys;
  }

  private async params(binding: Binding): Promise<LoopParams> {
    if (!this.remote) throw new Error("not_ready");
    const material = await this.auth.material();
    if (!material?.accountPrivateKey) throw new Error("needs_recovery");
    const info = this.remote.getVaultInfo ? await this.remote.getVaultInfo(binding.vaultId) : null;
    const epoch = info?.keyEpoch ?? 1;
    const keysByEpoch = await this.keysFor(material, binding.vaultId, epoch);
    const vaultKey = keysByEpoch.get(epoch);
    if (!vaultKey) throw new Error("no_vault_key");
    // Records a reader who became an editor, so it must not fail quietly (#v6nns3e8).
    if (info?.role) await setBindingRole(SYNC_DIR, binding.bindingId, info.role);
    const role = info?.role ?? binding.role;
    this.role = role;
    const live = this.live;
    const excluded = this.excluded;
    return {
      ...(role ? { role } : {}),
      root: ROOT,
      bindingDir: `${SYNC_DIR}/${binding.bindingId}`,
      vaultId: binding.vaultId,
      remote: this.remote,
      store: this.deps.store,
      vaultKey,
      keysByEpoch,
      epoch,
      author: await this.author(material),
      ...(this.deps.now ? { now: this.deps.now } : {}),
      shouldStop: () => this.closed,
      // Live pages (here or in another tab) belong to their session until it lets them go.
      excludePaths: () => new Set([...excluded, ...(live?.heldPaths() ?? [])]),
      liveRooms: { get: (path: string) => live?.liveRooms.get(path), take: (path: string) => live?.liveRooms.take(path) },
      // #kzkvfbg7: a held page another device moved follows at once.
      liveMove: async (move, apply) => {
        if (!live) throw Object.assign(new Error("no_session"), { code: "no_session" });
        await live.liveMove(move, apply);
      },
      onProgress: (done, total) => this.publishVault({ state: "syncing", progress: { done, total } }),
      // #952e56mm: the round's codes, never a path (§1.3).
      log: (code: string) => console.info(`[gumply sync] ${code}`),
    };
  }

  /** Cross-tab writer lock. Returns `false` when another tab holds it. */
  private async withBindingLock(run: () => Promise<void>, wait = false): Promise<boolean> {
    const bindingId = this.binding?.bindingId;
    const locks = typeof navigator === "undefined" ? undefined : (navigator as unknown as { locks?: LockManager }).locks;
    if (!bindingId || !locks?.request) {
      await run();
      return true;
    }
    if (wait) {
      await locks.request(`gumply:sync:${bindingId}`, async () => run());
      return true;
    }
    return (await locks.request(`gumply:sync:${bindingId}`, { ifAvailable: true }, async (lock) => {
      if (!lock) return false;
      await run();
      return true;
    })) as boolean;
  }

  private scheduleRetry(): void {
    if (this.closed) return;
    // The other tab's round may have scanned before a local edit; retry soon.
    this.retryTimer ??= setTimeout(() => {
      this.retryTimer = null;
      void this.runRound();
    }, 1_000);
  }

  private async runRound(wait = false): Promise<void> {
    if (this.running && wait) {
      // Only a round that starts after the call counts for the caller.
      while (this.current) await this.current.catch(() => undefined);
      return this.runRound(true);
    }
    if (this.running) {
      // A local edit during a round must not wait for the next poll.
      this.rerun = true;
      return;
    }
    if (this.closed || !this.binding) return;
    this.running = true;
    let done: () => void = () => undefined;
    this.current = new Promise<void>((resolve) => { done = resolve; });
    try {
      this.excluded = (await this.live?.excludedPaths().catch(() => null)) ?? new Set();
      const ran = await this.withBindingLock(async () => {
        if (this.closed || !this.binding) return;
        // Another tab may have turned this vault off (or off and on again,
        // which creates a new binding) while we held the old one in memory.
        const current = await this.currentBinding();
        if (!current || current.bindingId !== this.binding.bindingId) {
          this.binding = null;
          this.lastState = "off";
          this.publishAccount({ phase: "ready", state: "off" });
          this.stop();
          return;
        }
        this.publishVault({ state: "syncing" });
        try {
          while (this.heldAnswers.length > 0) {
            await answerHeldBack(`${SYNC_DIR}/${this.binding.bindingId}`, this.heldAnswers[0]!);
            this.heldAnswers.shift();
          }
          const params = await this.params(this.binding);
          const outcome = this.deps.runRound ? await this.deps.runRound(params) : await new VaultSync(params).run();
          this.heldBack = outcome.heldBack ? { owner: await this.ownerOf(this.binding.vaultId), files: outcome.heldBack } : undefined;
          this.publishVault({
            ...(this.heldBack ? { heldBack: this.heldBack } : {}),
            state: outcome.pending ? "paused" : outcome.waiting ? "syncing" : "idle",
            lastSyncedAt: (this.deps.now?.() ?? new Date()).toISOString(),
            vaultName: await readLocalVaultName(ROOT),
          });
        } catch (error) {
          this.publishVault({ state: "error", error: messageCode(error) ?? "internal", vaultName: await readLocalVaultName(ROOT) });
        }
      }, wait);
      if (!ran) this.scheduleRetry();
    } finally {
      this.running = false;
      this.current = null;
      done();
      if (this.rerun) {
        this.rerun = false;
        void this.runRound();
      }
    }
  }

  private async ownerOf(vaultId: string): Promise<string | null> {
    const rows = (await this.remote?.listMembers?.(vaultId).catch(() => [])) ?? [];
    return rows.find((row) => row.role === "owner")?.email ?? null;
  }

  /** B10a open: download a server vault into the current (fresh) browser vault. */
  private async download(vaultId: string, material: BrowserKeyMaterial): Promise<boolean> {
    if (!this.remote?.getVaultInfo || !this.remote.getWrapping) throw new Error("not_ready");
    const info = await this.remote.getVaultInfo(vaultId);
    if (!info) throw new Error("vault_not_found");
    const keysByEpoch = await this.keysFor(material, vaultId, info.keyEpoch);
    if (!keysByEpoch.get(info.keyEpoch)) throw new Error("no_vault_key");
    const locks = typeof navigator === "undefined" ? undefined : (navigator as unknown as { locks?: LockManager }).locks;
    // Shared name: two tabs opening the same server vault contend here, and the
    // binding is re-checked *inside* the lock (no check-then-act).
    const lockName = `gumply:sync-open:${vaultId}`;
    const run = async (): Promise<boolean> => {
      if (await this.currentBinding()) return true;
      const bindingId = base64Url(crypto.getRandomValues(new Uint8Array(16)));
      await this.downloadWith(vaultId, material, bindingId, keysByEpoch, info.keyEpoch, info.role);
      return true;
    };
    if (locks?.request) {
      return (await locks.request(lockName, { ifAvailable: true }, async (lock) => (lock ? run() : false))) as boolean;
    }
    return run();
  }

  private async downloadWith(
    vaultId: string,
    material: BrowserKeyMaterial,
    bindingId: string,
    keysByEpoch: Map<number, VaultKey>,
    epoch: number,
    role: Binding["role"],
  ): Promise<void> {
    const vaultKey = keysByEpoch.get(epoch);
    if (!vaultKey) throw new Error("no_vault_key");
    const info = { keyEpoch: epoch };
    const params = {
      syncDir: SYNC_DIR,
      root: ROOT,
      bindingId,
      remote: this.remote,
      store: this.deps.store,
      vaultId,
      accountId: material.accountId,
      vaultKey,
      keysByEpoch,
      epoch: info.keyEpoch,
      ...(role ? { role } : {}),
      author: await this.author(material),
      env: {},
      ...(this.deps.now ? { now: this.deps.now } : {}),
    } as const;
    this.publishAccount({ ...(await this.accountState()), state: "pending" });
    const preview = this.deps.previewLink ?? previewLink;
    const { execute } = await preview(params as unknown as Parameters<typeof previewLink>[0]);
    await execute();
  }

  async listVaults(): Promise<VaultFact[]> {
    if (!this.remote?.listVaults) return [];
    const material = await this.auth.material();
    if (!material?.accountPrivateKey) return [];
    const facts: VaultFact[] = [];
    for (const vaultId of await this.remote.listVaults()) {
      const info = this.remote.getVaultInfo ? await this.remote.getVaultInfo(vaultId) : null;
      if (!info) {
        facts.push({ vaultId, readable: false });
        continue;
      }
      try {
        const keys = await this.keysFor(material, vaultId, info.keyEpoch);
        const epoch = info.keyEpoch;
        const key = keys.get(epoch);
        if (!key) throw new Error("no_vault_key");
        let deviceName: string | undefined;
        let createdAt: string | undefined;
        let fileCount: number | undefined;
        const first = await this.remote.listCommits(vaultId, 0, 1).catch(() => null);
        const frame = first?.commits[0];
        if (frame) {
          const bytes = fromBase64(frame.frame);
          const plain = await decryptCommit({ vaultKey: key, vaultId, epoch: frameEpoch(bytes), seq: frame.seq, frame: bytes, plaintext: new Uint8Array() });
          const commit = JSON.parse(new TextDecoder().decode(plain)) as CommitPlaintext;
          deviceName = commit.author?.deviceName;
          createdAt = commit.at;
        }
        const latest = await this.remote.latestSnapshot(vaultId);
        if (latest) {
          const snapshotKey = keys.get(latest.epoch);
          if (snapshotKey) {
            const plain = await decryptSnapshot({ vaultKey: snapshotKey, vaultId, epoch: latest.epoch, seq: latest.seq, container: fromBase64(latest.container) });
            fileCount = decodeSnapshot(plain).files.length;
          }
        }
        // Only a label: without it the row shows the device and date.
        const name = await readVaultName({ remote: this.remote, vaultId, keyFor: async (epoch) => keys.get(epoch) ?? null }).catch(() => null);
        facts.push({
          vaultId,
          readable: true,
          ...(name ? { name } : {}),
          ...(deviceName ? { deviceName } : {}),
          ...(createdAt ? { createdAt } : {}),
          ...(fileCount !== undefined ? { fileCount } : {}),
        });
      } catch {
        facts.push({ vaultId, readable: false });
      }
    }
    return facts;
  }

  /** B10b: first device — upload this local browser vault as a new server vault. */
  async turnOn(name?: string): Promise<{ binding: Binding; vaultId: string }> {
    if (!this.remote) throw new Error("not_ready");
    if (this.binding) return { binding: this.binding, vaultId: this.binding.vaultId };
    const locks = typeof navigator === "undefined" ? undefined : (navigator as unknown as { locks?: LockManager }).locks;
    const create = async (): Promise<{ binding: Binding; vaultId: string }> => {
      const existing = await this.currentBinding();
      if (existing) {
        this.binding = existing;
        await this.activateBinding();
        return { binding: existing, vaultId: existing.vaultId };
      }
      const material = await this.auth.material();
      if (!material?.accountPrivateKey || !material.setupConfirmed) throw new Error("needs_setup");
      const account = {
        privateKey: material.accountPrivateKey,
        publicKey: await importAccountPublicKey(material.accountPublicKey),
      };
      const runFirstDevice = this.deps.firstDevice ?? startFirstDevice;
      if (!this.deps.firstDevice) {
        if (!this.remote!.createVault) throw new Error("not_ready");
      }
      const result = await runFirstDevice({
        syncDir: SYNC_DIR,
        root: ROOT,
        remote: this.remote!,
        store: this.deps.store,
        accountId: material.accountId,
        account,
        author: await this.author(material),
        env: {},
        confirmNotSynced: true,
        ...(name ? { name } : {}),
      });
      const base = await importVaultKeyBase(result.vaultKey);
      result.vaultKey.fill(0);
      await this.auth.updateMaterial((latest) => {
        const merged = new Map(latest.vaultKeys);
        const epochs = new Map(merged.get(result.binding.vaultId) ?? []);
        epochs.set(result.epoch, base);
        merged.set(result.binding.vaultId, epochs);
        return { ...latest, vaultKeys: merged };
      });
      this.binding = result.binding;
      await this.activateBinding();
      return { binding: result.binding, vaultId: result.binding.vaultId };
    };
    if (locks?.request) return (await locks.request("gumply:sync-turnon", create)) as { binding: Binding; vaultId: string };
    return create();
  }

  /** Rename the synced vault for every device; `synced: false` when this vault isn't synced. */
  async renameVault(name: string): Promise<{ synced: boolean }> {
    const binding = this.binding ?? (await this.currentBinding());
    if (!binding) return { synced: false };
    if (binding.role === "read") throw Object.assign(new Error("read_only"), { code: "read_only" });
    if (await writeVaultName(ROOT, name, this.deps.now?.() ?? new Date())) void this.runRound();
    return { synced: true };
  }

  /** B10b: really unbind; the local files stay and no round runs after reload. */
  async turnOff(): Promise<{ ok: true }> {
    await updateBindings(SYNC_DIR, (bindings) => bindings.filter((binding) => binding.localFolder !== ROOT));
    this.stop();
    this.binding = null;
    this.lastState = "off";
    this.heldBack = undefined;
    this.heldAnswers = [];
    this.publishAccount({ phase: "ready", state: "off" });
    return { ok: true };
  }

  /** The page answered a live `live-ask` (its autosave flushed, or the editor mapped). */
  liveAnswer(id: number, result: unknown): void {
    this.live?.answer(id, result);
  }

  async command(name: string, args: unknown): Promise<unknown> {
    if (name.startsWith("sync.live.")) {
      // #rwxt36fx: a page opened while the vault's sync service is still starting waits for the
      // live bridge to be built rather than failing as not_live. Bounded so it cannot hang.
      if (name === "sync.live.open" && !this.live) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finished = await Promise.race([
          this.liveGate.wait().then(() => true),
          new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 30_000); }),
        ]).finally(() => { if (timer) clearTimeout(timer); });
        if (!finished) {
          console.info("[gumply live] live_bridge_wait_timeout");
          throw Object.assign(new Error("live_bridge_wait_timeout"), { code: "live_bridge_wait_timeout" });
        }
      }
      // Off (kill switch), not synced, or not started: the page stays a normal page.
      if (!this.live) throw Object.assign(new Error("not_live"), { code: "not_live" });
      return this.live.command(name, args);
    }
    switch (name) {
      case "sync.state":
        return this.state();
      case "sync.vault.list":
        return this.listVaults();
      case "sync.retry":
        await this.runRound();
        return this.accountState();
      case "sync.authChanged": {
        // A restart would drop the socket and with it every live session (#rhvuk939).
        if (await this.unchangedSinceStart()) return this.accountState();
        // B8 sign-in/setup can happen after this Worker booted.
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.binding = null;
        await this.start();
        return this.accountState();
      }
      case "sync.focus":
        if (this.visible) await this.runRound();
        return this.accountState();
      case "sync.network":
        this.wakeWatch.network((args as { online?: unknown } | null)?.online !== false);
        return this.accountState();
      case "sync.visibility":
        this.setVisible((args as { visible?: unknown } | null)?.visible !== false);
        return this.accountState();
      case "sync.vault.detect":
        return null;
      case "sync.vault.turnOn":
        return this.turnOn(nameArg(args));
      case "sync.vault.rename":
        return this.renameVault(nameArg(args) ?? "");
      case "sync.heldBack.answer":
        this.heldAnswers.push(args as { upload: boolean; files: string[] });
        await this.runRound();
        return { ok: true };
      case "sync.vault.turnOff":
        return this.turnOff();
      case "sync.vault.previewLink":
      case "sync.vault.confirmLink":
        throw Object.assign(new Error("needs_recovery"), { code: "needs_recovery" });
      case "sync.notes.list":
        return [];
      default:
        throw Object.assign(new Error("unsupported_command"), { code: "unsupported_command" });
    }
  }
}

function nameArg(args: unknown): string | undefined {
  const name = (args as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : undefined;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function messageCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[a-z0-9_]+$/i.test(code)) return code;
  const message = error instanceof Error ? error.message : "";
  return /^[a-z0-9_]+$/i.test(message) ? message : null;
}

export type BrowserSyncArgs = Record<string, unknown>;

function startedKey(material: { accountId: string; deviceId: string }): string {
  return `${material.accountId}/${material.deviceId}`;
}
