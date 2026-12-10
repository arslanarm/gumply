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
  importVaultKeyBase,
  unwrapVaultKeyWithKey,
  type VaultKey,
} from "@gumply/sync-crypto";
import { decodeSnapshot } from "@gumply/sync-engine/manifest";
import { createHttpRemote, type Remote } from "@gumply/sync-engine/remote";
import {
  loadBindings,
  previewLink,
  type Binding,
} from "@gumply/sync-engine/onboarding";
import { VaultSync, type LoopParams } from "@gumply/sync-engine/loop";
import type { EngineVaultStore } from "@gumply/sync-engine/vault-port";
import type { CommitPlaintext } from "@gumply/sync-engine/types";
import type { BrowserKeyMaterial } from "../../lib/browser-keys.js";
import { WorkerAuth, type WorkerAuthConfig } from "./worker-auth.js";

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
  deviceName?: string;
  createdAt?: string;
  fileCount?: number;
}

export interface BrowserSyncState {
  kind: "vault";
  bindingId: string;
  vaultId: string;
  state: "off" | "pending" | "syncing" | "idle" | "paused" | "offline" | "error";
  lastSyncedAt?: string;
  error?: string;
  progress?: { done: number; total: number };
}

export interface BrowserAccountState {
  kind?: undefined;
  phase: "signed-out" | "needs-setup" | "needs-recovery" | "ready";
  accountId?: string;
  deviceId?: string;
  deviceName?: string;
  vaultId?: string;
  state?: BrowserSyncState["state"];
}

export interface BrowserSyncDeps {
  store: EngineVaultStore;
  post: (message: unknown) => void;
  now?: () => Date;
}

export class BrowserSyncService {
  private readonly auth: WorkerAuth;
  private remote: Remote | null = null;
  private binding: Binding | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private closed = false;
  private visible = true;

  constructor(
    private readonly deps: BrowserSyncDeps,
    private readonly config: BrowserSyncConfig,
  ) {
    this.auth = new WorkerAuth(config);
  }

  async start(): Promise<void> {
    this.closed = false;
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
      this.publishAccount(await this.accountState());
      if (this.config.openVaultId) {
        await this.download(this.config.openVaultId, material);
        this.deps.post({ type: "sync-open-done", vaultId: this.config.openVaultId });
      }
      this.binding = await this.currentBinding();
      if (this.binding) {
        await this.runRound();
        // Interim trigger (ruling on #b9rqk2uh): poll every 30 s while the tab
        // is visible, plus focus/visibility changes and local edits.
        this.timer ??= setInterval(() => {
          if (this.visible) void this.runRound();
        }, 30_000);
      }
    } catch (error) {
      this.publishAccount({ phase: "ready", state: "error", ...(messageCode(error) ? { error: messageCode(error)! } : {}) } as unknown as BrowserAccountState);
    }
  }

  stop(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.timer = null;
    this.debounce = null;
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
    if (visible) void this.runRound();
  }

  private remoteFor(): Remote {
    return createHttpRemote({
      baseUrl: () => this.config.apiUrl,
      getAccessToken: () => this.auth.getAccessToken(),
      getDeviceSession: (force) => this.auth.deviceSession(force),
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
      ...(this.binding ? { vaultId: this.binding.vaultId } : {}),
    };
  }

  private publishAccount(state: BrowserAccountState): void {
    this.deps.post({ type: "sync-state", state });
  }

  private publishVault(patch: Partial<BrowserSyncState> & Pick<BrowserSyncState, "state">): void {
    if (!this.binding) return;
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
    const { bindings } = await loadBindings(SYNC_DIR);
    return bindings.find((binding) => binding.localFolder === ROOT) ?? null;
  }

  private async author(material: BrowserKeyMaterial): Promise<CommitPlaintext["author"]> {
    return { account: material.accountId, device: material.deviceId, deviceName: material.deviceName };
  }

  private async keysFor(material: BrowserKeyMaterial, vaultId: string, epoch: number): Promise<Map<number, VaultKey>> {
    const keys = new Map<number, VaultKey>();
    for (const [keyEpoch, key] of material.vaultKeys) keys.set(keyEpoch, key);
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
    const next = await this.auth.updateMaterial((latest) => ({ ...latest, vaultKeys: keys as Map<number, CryptoKey> }));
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
    return {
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
      onProgress: (done, total) => this.publishVault({ state: "syncing", progress: { done, total } }),
    };
  }

  private async runRound(): Promise<void> {
    if (this.running || this.closed || !this.binding) return;
    this.running = true;
    this.publishVault({ state: "syncing" });
    try {
      const outcome = await new VaultSync(await this.params(this.binding)).run();
      this.publishVault({
        state: outcome.pending ? "paused" : outcome.waiting ? "syncing" : "idle",
        lastSyncedAt: (this.deps.now?.() ?? new Date()).toISOString(),
      });
    } catch (error) {
      this.publishVault({ state: "error", error: messageCode(error) ?? "internal" });
    } finally {
      this.running = false;
    }
  }

  /** B10a open: download a server vault into the current (fresh) browser vault. */
  private async download(vaultId: string, material: BrowserKeyMaterial): Promise<void> {
    if (!this.remote?.getVaultInfo || !this.remote.getWrapping) throw new Error("not_ready");
    const info = await this.remote.getVaultInfo(vaultId);
    if (!info) throw new Error("vault_not_found");
    const keysByEpoch = await this.keysFor(material, vaultId, info.keyEpoch);
    const vaultKey = keysByEpoch.get(info.keyEpoch);
    if (!vaultKey) throw new Error("no_vault_key");
    const bindingId = base64Url(crypto.getRandomValues(new Uint8Array(16)));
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
      author: await this.author(material),
      env: {},
      ...(this.deps.now ? { now: this.deps.now } : {}),
    } as const;
    this.publishAccount({ ...(await this.accountState()), state: "pending" });
    const { execute } = await previewLink(params as unknown as Parameters<typeof previewLink>[0]);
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
        facts.push({
          vaultId,
          readable: true,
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

  async command(name: string, args: unknown): Promise<unknown> {
    switch (name) {
      case "sync.state":
        return { ...(await this.accountState()), ...(this.binding ? { vaultId: this.binding.vaultId } : {}) };
      case "sync.vault.list":
        return this.listVaults();
      case "sync.retry":
        await this.runRound();
        return this.accountState();
      case "sync.authChanged": {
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
      case "sync.visibility":
        this.setVisible((args as { visible?: unknown } | null)?.visible !== false);
        return this.accountState();
      case "sync.vault.turnOff":
        this.stop();
        return { ok: true };
      case "sync.notes.list":
        return [];
      default:
        throw Object.assign(new Error("unsupported_command"), { code: "unsupported_command" });
    }
  }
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
