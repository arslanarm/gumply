/**
 * One sync round of the engine using only the browser platform ports
 * (plan/web-app §8 B9-2). Used by the Worker (and by the Node check that runs
 * the same code path first). The caller installs the platform and seeds the
 * vault filesystem; this builds the loop params and runs `VaultSync.run()`.
 */
import type { EngineFs } from "@gumply/sync-engine/platform-fs";
import { createHttpRemote } from "@gumply/sync-engine/remote";
import { VaultSync } from "@gumply/sync-engine/loop";
import { platform } from "@gumply/sync-engine/core";
import type { EngineVaultStore } from "@gumply/sync-engine/vault-port";

const join = (root: string, path: string) => platform().path.join(root, path);

/** A minimal vault store over the platform filesystem, for a browser round. */
export function createPlatformVaultStore(root: string): EngineVaultStore {
  const fs = platform().fs;
  const dirname = (path: string) => platform().path.dirname(path);
  const absolute = (path: string) => join(root, path);
  const exists = async (path: string): Promise<boolean> => {
    try {
      await fs.stat(absolute(path));
      return true;
    } catch {
      return false;
    }
  };
  const write = async (path: string, bytes: Uint8Array): Promise<void> => {
    await fs.mkdir(dirname(absolute(path)), { recursive: true });
    await fs.writeFile(absolute(path), bytes);
  };
  const remove = async (path: string): Promise<void> => {
    try {
      await fs.rm(absolute(path), { force: true });
    } catch {
      // Missing is fine.
    }
  };
  const move = async (from: string, to: string): Promise<void> => {
    await fs.mkdir(dirname(absolute(to)), { recursive: true });
    await fs.rename(absolute(from), absolute(to));
  };

  return {
    contentHash: (bytes) => platform().crypto.createHash("sha256").update(bytes).digest("hex"),
    isGumplysBytes: () => false,
    syncExists: exists,
    async syncWrite(request) {
      await write(request.path, request.bytes);
    },
    async syncWriteFromFile(request) {
      const bytes = await fs.readFile(request.sourcePath);
      await write(request.path, bytes);
    },
    async syncMove(from, to) {
      await move(from, to);
    },
    async syncRewrite(path, _kind, next) {
      const bytes = next(new Uint8Array(await fs.readFile(absolute(path))));
      if (bytes) await write(path, bytes);
    },
    async syncTrash(request) {
      await move(request.from, request.to);
    },
    async syncTrashWrite(request) {
      await write(request.to, request.bytes);
    },
    async syncRemoveTrash(path) {
      await remove(path);
    },
    async syncRemove(path) {
      await remove(path);
    },
    async syncMkdir(path) {
      await fs.mkdir(absolute(path), { recursive: true });
    },
    async syncRmdir(path) {
      await fs.rm(absolute(path), { recursive: true, force: true });
    },
    async syncWriteConflictCopy(path, bytes) {
      await write(path, bytes);
    },
    async syncWriteConflictBackup(path, _kind, bytes) {
      const target = `.gumply/conflicts/${path}`;
      await write(target, bytes);
      return target;
    },
  };
}

export interface BrowserRoundInput {
  baseUrl: string;
  vaultId: string;
  account: string;
  device: string;
  deviceName: string;
  token: string;
  deviceSession: string;
  /** Vault root path in the platform filesystem (defaults to `/vault`). */
  root?: string;
  /** App-data binding directory (defaults to `/sync`). */
  bindingDir?: string;
  /** Vault key (tests decrypt the uploaded commits with it). */
  vaultKey?: Uint8Array;
}

export interface BrowserRoundResult {
  uploaded: number;
  seq: number;
  paused: boolean;
}

/** Run one full round through the engine on the installed platform. */
export async function runBrowserRound(input: BrowserRoundInput): Promise<BrowserRoundResult> {
  const root = input.root ?? "/vault";
  const bindingDir = input.bindingDir ?? "/sync";
  const vaultKey = input.vaultKey ?? new Uint8Array(32).map((_, index) => (index * 5 + 9) & 0xff);
  const remote = createHttpRemote({
    baseUrl: () => input.baseUrl,
    getAccessToken: async () => input.token,
    getDeviceSession: async () => input.deviceSession,
  });
  const sync = new VaultSync({
    root,
    bindingDir,
    vaultId: input.vaultId,
    remote,
    store: createPlatformVaultStore(root),
    vaultKey,
    keysByEpoch: new Map([[1, vaultKey]]),
    epoch: 1,
    author: { account: input.account, device: input.device, deviceName: input.deviceName },
  });
  const outcome = await sync.run();
  return { uploaded: outcome.uploaded, seq: outcome.seq, paused: outcome.paused };
}
