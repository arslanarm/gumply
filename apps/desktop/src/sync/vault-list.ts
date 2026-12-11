/** W3b/W-11: decrypt what the link chooser shows, with the existing server routes only. */
import { decryptCommit, decryptSnapshot, exportAccountPublicKey, frameEpoch, unwrapVaultKey, type AccountKeyPair } from "@gumply/sync-crypto";
import { readVaultName } from "./engine/vault-name.js";
import type { Remote } from "./engine/remote.js";
import { decodeSnapshot } from "./engine/manifest.js";
import type { CommitPlaintext } from "./engine/types.js";

export interface VaultListItem {
  vaultId: string;
  readable: boolean;
  /** From the vault's `.gumply/vault.json`; none until it has that file. */
  name?: string;
  deviceName?: string;
  createdAt?: string;
  fileCount?: number;
  /** Whose vault it is (#e38iyzkh): `own`, or else its owner's email, if the server gives one. */
  own?: boolean;
  ownerEmail?: string;
}

const statusOf = (error: unknown) => (error as { status?: unknown } | null)?.status;

export async function listVaultFacts(deps: {
  remote: Remote;
  keys: { vaultKeysFor(vaultId: string): Promise<Map<number, Uint8Array>> };
  account?: AccountKeyPair;
}): Promise<VaultListItem[]> {
  const ids = (await deps.remote.listVaults?.()) ?? [];
  const items: VaultListItem[] = [];
  const owners = new Map<string, Pick<VaultListItem, "own" | "ownerEmail">>();
  for (const vaultId of ids) {
    const local = await deps.keys.vaultKeysFor(vaultId);
    const keyFor = async (epoch: number): Promise<Uint8Array | null> => {
      const known = local.get(epoch);
      if (known) return known;
      const wrapped = deps.remote.getWrapping ? await deps.remote.getWrapping(vaultId, epoch) : null;
      if (!wrapped || !deps.account) return null;
      const key = await unwrapVaultKey({
        wrapped,
        recipient: deps.account,
        trustedSenderPublicKey: await exportAccountPublicKey(deps.account),
        vaultId,
        epoch,
      });
      local.set(epoch, key);
      return key;
    };
    const info = deps.remote.getVaultInfo ? await deps.remote.getVaultInfo(vaultId) : null;
    if (info?.role) owners.set(vaultId, await vaultOwnerOf(deps.remote, vaultId, info.role));
    const epoch = info?.keyEpoch ?? (local.size > 0 ? Math.max(...local.keys()) : undefined);
    if (epoch === undefined) {
      items.push({ vaultId, readable: false });
      continue;
    }
    if (!local.has(epoch)) {
      const wrapped = deps.remote.getWrapping ? await deps.remote.getWrapping(vaultId, epoch) : null;
      if (!wrapped || !deps.account) {
        items.push({ vaultId, readable: false });
        continue;
      }
      try {
        const key = await unwrapVaultKey({
          wrapped,
          recipient: deps.account,
          trustedSenderPublicKey: await exportAccountPublicKey(deps.account),
          vaultId,
          epoch,
        });
        local.set(epoch, key);
      } catch {
        items.push({ vaultId, readable: false });
        continue;
      }
    }
    const vaultKey = local.get(epoch)!;

    let deviceName: string | undefined;
    let createdAt: string | undefined;
    let first: Awaited<ReturnType<Remote["listCommits"]>> | null = null;
    try {
      first = await deps.remote.listCommits(vaultId, 0, 1);
    } catch (error) {
      if (statusOf(error) !== 410) throw error;
    }
    const frame = first?.commits[0];
    if (frame) {
      try {
        const frameBytes = new Uint8Array(Buffer.from(frame.frame, "base64"));
        const frameKey = local.get(frameEpoch(frameBytes));
        if (!frameKey) throw new Error("unknown_epoch");
        const plain = await decryptCommit({ vaultKey: frameKey, vaultId, epoch: frameEpoch(frameBytes), seq: frame.seq, frame: frameBytes, plaintext: new Uint8Array() });
        const commit = JSON.parse(Buffer.from(plain).toString("utf8")) as CommitPlaintext;
        deviceName = commit.author?.deviceName;
        createdAt = commit.at;
      } catch {
        items.push({ vaultId, readable: false });
        continue;
      }
    }

    let fileCount: number | undefined;
    const latest = await deps.remote.latestSnapshot(vaultId);
    if (latest) {
      const key = local.get(latest.epoch) ?? (latest.epoch === epoch ? vaultKey : undefined);
      if (!key) {
        items.push({ vaultId, readable: false });
        continue;
      }
      try {
        const plain = await decryptSnapshot({ vaultKey: key, vaultId, epoch: latest.epoch, seq: latest.seq, container: new Uint8Array(Buffer.from(latest.container, "base64")) });
        fileCount = decodeSnapshot(plain).files.length;
      } catch {
        items.push({ vaultId, readable: false });
        continue;
      }
    }
    // Only a label: without it the row shows the device and date.
    const name = await readVaultName({ remote: deps.remote, vaultId, keyFor }).catch(() => null);
    items.push({
      vaultId,
      readable: true,
      ...(name ? { name } : {}),
      ...(deviceName ? { deviceName } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(fileCount !== undefined ? { fileCount } : {}),
    });
  }
  return items.map((item) => ({ ...item, ...owners.get(item.vaultId) }));
}

/** The vault owner's email. Only a label: null when the member list can't be read or has none. */
export async function ownerEmailOf(remote: Remote, vaultId: string): Promise<string | null> {
  const members = (await remote.listMembers?.(vaultId).catch(() => [])) ?? [];
  return members.find((row) => row.role === "owner")?.email ?? null;
}

export async function vaultOwnerOf(remote: Remote, vaultId: string, role: string): Promise<{ own: boolean; ownerEmail?: string }> {
  if (role === "owner") return { own: true };
  const email = await ownerEmailOf(remote, vaultId);
  return { own: false, ...(email ? { ownerEmail: email } : {}) };
}
