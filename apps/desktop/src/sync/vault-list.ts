/** W3b/W-11: decrypt what the link chooser shows, with the existing server routes only. */
import { decryptCommit, decryptSnapshot, exportAccountPublicKey, frameEpoch, unwrapVaultKey, type AccountKeyPair } from "@gumply/sync-crypto";
import type { Remote } from "./engine/remote.js";
import { decodeSnapshot } from "./engine/manifest.js";
import type { CommitPlaintext } from "./engine/types.js";

export interface VaultListItem {
  vaultId: string;
  readable: boolean;
  deviceName?: string;
  createdAt?: string;
  fileCount?: number;
}

export async function listVaultFacts(deps: {
  remote: Remote;
  keys: { vaultKeysFor(vaultId: string): Promise<Map<number, Uint8Array>>; setVaultKey?(vaultId: string, epoch: number, key: Uint8Array): Promise<unknown> };
  account?: AccountKeyPair;
}): Promise<VaultListItem[]> {
  const ids = (await deps.remote.listVaults?.()) ?? [];
  const items: VaultListItem[] = [];
  for (const vaultId of ids) {
    try {
      const keys = await deps.keys.vaultKeysFor(vaultId);
      const info = deps.remote.getVaultInfo ? await deps.remote.getVaultInfo(vaultId) : null;
      const epoch = info?.keyEpoch ?? Math.max(...keys.keys());
      if (!keys.has(epoch)) {
        if (!deps.account || !deps.remote.getWrapping) throw new Error("unreadable");
        const wrapped = await deps.remote.getWrapping(vaultId, epoch);
        if (!wrapped) throw new Error("unreadable");
        const key = await unwrapVaultKey({
          wrapped,
          recipient: deps.account,
          trustedSenderPublicKey: await exportAccountPublicKey(deps.account),
          vaultId,
          epoch,
        });
        keys.set(epoch, key);
        await deps.keys.setVaultKey?.(vaultId, epoch, key);
      }
      const vaultKey = keys.get(epoch)!;
      const first = await deps.remote.listCommits(vaultId, 0, 1);
      const frame = first.commits[0];
      let deviceName: string | undefined;
      let createdAt: string | undefined;
      if (frame) {
        const frameBytes = new Uint8Array(Buffer.from(frame.frame, "base64"));
        const frameKey = keys.get(frameEpoch(frameBytes));
        if (!frameKey) throw new Error("unreadable");
        const plain = await decryptCommit({ vaultKey: frameKey, vaultId, epoch: frameEpoch(frameBytes), seq: frame.seq, frame: frameBytes, plaintext: new Uint8Array() });
        const commit = JSON.parse(Buffer.from(plain).toString("utf8")) as CommitPlaintext;
        deviceName = commit.author?.deviceName;
        createdAt = commit.at;
      }
      const latest = await deps.remote.latestSnapshot(vaultId);
      let fileCount = 0;
      if (latest) {
        const key = keys.get(latest.epoch) ?? (latest.epoch === epoch ? vaultKey : undefined);
        if (!key) throw new Error("unreadable");
        const plain = await decryptSnapshot({ vaultKey: key, vaultId, epoch: latest.epoch, seq: latest.seq, container: new Uint8Array(Buffer.from(latest.container, "base64")) });
        fileCount = decodeSnapshot(plain).files.length;
      }
      items.push({ vaultId, readable: true, ...(deviceName ? { deviceName } : {}), ...(createdAt ? { createdAt } : {}), fileCount });
    } catch {
      items.push({ vaultId, readable: false });
    }
  }
  return items;
}
