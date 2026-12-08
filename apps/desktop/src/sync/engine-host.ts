/**
 * W1: the main-process sync engine host (`plan/sync` §13.2). One round at a
 * time per vault, with a run-again latch, built from the signed-in session,
 * the keys store and the open VaultStore. No UI.
 */
import type { Binding } from "./engine/onboarding.js";
import { loadBindings, startFirstDevice, type FirstDeviceParams, type FirstDeviceResult } from "./engine/onboarding.js";
import { VaultSync, type LoopParams, type RoundOutcome } from "./engine/loop.js";
import type { Remote } from "./engine/remote.js";
import type { CommitPlaintext } from "./engine/types.js";
import type { SyncKeysStore } from "./keys-store.js";
import type { VaultStore } from "../../../server/src/vault-store.js";

export type HostStateName = "off" | "pending" | "syncing" | "idle" | "paused" | "brake" | "offline" | "error";

export interface HostState {
  bindingId: string;
  vaultId: string;
  state: HostStateName;
  lastSyncedAt?: string;
  error?: string;
  notes?: RoundOutcome["notes"];
  conflictCopies?: string[];
  backups?: string[];
  tooLarge?: string[];
}

export interface EngineHostDeps {
  syncDir: string;
  keys: Pick<SyncKeysStore, "vaultKeysFor" | "setVaultKey">;
  remote: () => Remote;
  storeFor: (root: string) => Promise<VaultStore> | VaultStore;
  author: CommitPlaintext["author"];
  accountId: string;
  /** Only vaults open in a window run. */
  isOpen?: (root: string) => boolean;
  now?: () => Date;
  onState?: (state: HostState) => void;
  /** Test seam; defaults to VaultSync. */
  runRound?: (params: LoopParams) => Promise<RoundOutcome>;
  /** Test seam; defaults to startFirstDevice. */
  onboard?: (params: FirstDeviceParams) => Promise<FirstDeviceResult>;
}

interface Lock {
  running: Promise<void> | null;
  again: boolean;
  closed: boolean;
}

export class SyncEngineHost {
  private readonly locks = new Map<string, Lock>();
  private readonly states = new Map<string, HostState>();

  constructor(private readonly deps: EngineHostDeps) {}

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
      lock = { running: null, again: false, closed: false };
      this.locks.set(vaultId, lock);
    }
    return lock;
  }

  /** Start one round; a trigger while a round runs asks for exactly one more. */
  run(binding: Binding): Promise<void> {
    const lock = this.lock(binding.vaultId);
    if (this.deps.isOpen && !this.deps.isOpen(binding.localFolder)) return Promise.resolve();
    if (lock.running) {
      lock.again = true;
      return lock.running;
    }
    const running = this.roundLoop(binding, lock).finally(() => {
      lock.running = null;
    });
    lock.running = running;
    return running;
  }

  private async roundLoop(binding: Binding, lock: Lock): Promise<void> {
    do {
      lock.again = false;
      await this.round(binding);
    } while (lock.again && !lock.closed);
  }

  private async round(binding: Binding): Promise<void> {
    const base: HostState = { bindingId: binding.bindingId, vaultId: binding.vaultId, state: "syncing" };
    this.publish(base);
    try {
      const keysByEpoch = await this.deps.keys.vaultKeysFor(binding.vaultId);
      if (keysByEpoch.size === 0) throw new Error("no_vault_key");
      const epoch = Math.max(...keysByEpoch.keys());
      const root = binding.localFolder;
      const store = await this.deps.storeFor(root);
      const params: LoopParams = {
        root,
        bindingDir: `${this.deps.syncDir}/${binding.bindingId}`,
        syncDir: this.deps.syncDir,
        bindingId: binding.bindingId,
        vaultId: binding.vaultId,
        remote: this.deps.remote(),
        store,
        vaultKey: keysByEpoch.get(epoch)!,
        keysByEpoch,
        epoch,
        author: this.deps.author,
        ...(this.deps.now ? { now: this.deps.now } : {}),
      };
      const outcome = this.deps.runRound ? await this.deps.runRound(params) : await new VaultSync(params).run();
      this.publish({
        bindingId: binding.bindingId,
        vaultId: binding.vaultId,
        state: outcome.pending ? "brake" : outcome.paused ? "paused" : "idle",
        lastSyncedAt: (this.deps.now?.() ?? new Date()).toISOString(),
        ...(outcome.notes ? { notes: outcome.notes } : {}),
        ...(outcome.conflictCopies ? { conflictCopies: outcome.conflictCopies } : {}),
        ...(outcome.backups ? { backups: outcome.backups } : {}),
        ...(outcome.tooLarge ? { tooLarge: outcome.tooLarge } : {}),
      });
    } catch (error) {
      const status = error instanceof Error && "status" in error ? ((error as { status?: number }).status ?? 0) : 0;
      const code = error instanceof Error && "code" in error ? String((error as { code?: unknown }).code) : "";
      const state: HostStateName = status === 401 || status === 403 ? "error" : status >= 500 || status === 0 ? "offline" : "error";
      const message = status === 401 ? "signed_out" : status === 403 ? code || "forbidden" : code || (error as Error).message;
      this.publish({ bindingId: binding.bindingId, vaultId: binding.vaultId, state, error: message });
      if (status === 401 || status === 403) lockStop(this.lock(binding.vaultId));
    }
  }

  /** Stop the host for a vault; waits for the running round (outbox stays). */
  async close(binding: Binding): Promise<void> {
    const lock = this.lock(binding.vaultId);
    lock.closed = true;
    await lock.running?.catch(() => undefined);
  }

  /** Reopen a vault after close. */
  open(binding: Binding): void {
    this.lock(binding.vaultId).closed = false;
  }

  /** First device: save the returned vault key before reporting success. */
  async turnOn(params: FirstDeviceParams): Promise<FirstDeviceResult> {
    const result = await (this.deps.onboard ?? startFirstDevice)(params);
    await this.deps.keys.setVaultKey(result.binding.vaultId, result.epoch, result.vaultKey);
    return result;
  }

  /** Read the binding for a folder, if any. */
  async bindingFor(root: string): Promise<Binding | undefined> {
    return (await loadBindings(this.deps.syncDir)).bindings.find((binding) => binding.localFolder === root);
  }
}

function lockStop(lock: Lock): void {
  lock.again = false;
}
