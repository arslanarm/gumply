/**
 * The vault's display name (`spec/sync-manifest` §6.1, #qbasczih):
 * `.gumply/vault.json`, synced encrypted like other settings. Two names never
 * make a copy file: the newer rename wins and the other one goes to
 * `.gumply/conflicts/`.
 */
import { decryptCommit, decryptSnapshot, frameEpoch, openBlob, type VaultKey } from "@gumply/sync-crypto";
import { readFile } from "./platform-fs.js";
import { join } from "./platform-path.js";
import { base64ToBytes, utf8Decode } from "./encoding.js";
import { writeGumplyFile } from "./gumply-file.js";
import { decodeSnapshot, foldCommits, manifestFromSnapshot } from "./manifest.js";
import type { Remote } from "./remote.js";
import type { CommitPlaintext, Manifest } from "./types.js";

export const VAULT_NAME_PATH = ".gumply/vault.json";
const MAX_NAME = 200;
/** No clock is this wrong. A later time is taken as none, so that it can't win for good or run past the largest date. */
const LATEST = Date.UTC(3000, 0, 1);

/** One line, trimmed and bounded, without invisible characters that reverse the text around them; null when nothing is left. */
export function cleanVaultName(name: string): string | null {
  const clean = [...name.replace(/\p{Bidi_Control}/gu, "").replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim()].slice(0, MAX_NAME).join("").trim();
  return clean || null;
}

interface NameFile {
  name: string;
  /** When it was renamed, in ms; 0 when the file doesn't say. */
  at: number;
  raw: Record<string, unknown>;
}

function parse(bytes: Uint8Array): NameFile | null {
  try {
    const raw = JSON.parse(utf8Decode(bytes)) as Record<string, unknown> | null;
    const name = typeof raw?.name === "string" ? cleanVaultName(raw.name) : null;
    if (!raw || !name) return null;
    const at = typeof raw.renamedAt === "string" ? Date.parse(raw.renamedAt) : NaN;
    return { name, at: at < LATEST ? at : 0, raw };
  } catch {
    return null;
  }
}

/** The name in a `vault.json`, or null when it holds none. */
export function parseVaultName(bytes: Uint8Array): string | null {
  return parse(bytes)?.name ?? null;
}

/** The name in a vault's own folder, without the network. Null when it has none or it can't be read. */
export async function readLocalVaultName(root: string): Promise<string | null> {
  return readFile(join(root, ".gumply", "vault.json")).then((bytes) => parseVaultName(new Uint8Array(bytes)), () => null);
}

/** Two devices renamed the vault: whose file stays. The newer rename; the committed one when that can't be told. */
export function newerVaultName(local: Uint8Array, remote: Uint8Array): "local" | "remote" {
  const l = parse(local);
  const r = parse(remote);
  if (!l) return "remote";
  if (!r) return "local";
  return l.at > r.at ? "local" : "remote";
}

/** Write the name; false when it is empty or already that. The next round uploads it. */
export async function writeVaultName(root: string, name: string, now: Date): Promise<boolean> {
  const clean = cleanVaultName(name);
  if (!clean) return false;
  const before = await readFile(join(root, ".gumply", "vault.json")).then(
    (bytes) => parse(new Uint8Array(bytes)),
    (error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === "ENOENT") return null;
      throw error;
    },
  );
  if (before?.name === clean) return false;
  // Always newer than the name it replaces, also when that one came from a clock running ahead.
  const at = new Date(Math.max(now.getTime(), (before?.at ?? 0) + 1));
  await writeGumplyFile(root, "vault.json", JSON.stringify({ ...before?.raw, v: 1, name: clean, renamedAt: at.toISOString() }, null, 2) + "\n");
  return true;
}

/**
 * A server vault's name, for the list of vaults: the newest snapshot, the
 * commits after it, and one blob. Null when the vault has none.
 */
export async function readVaultName(params: {
  remote: Pick<Remote, "listCommits" | "latestSnapshot" | "getBlob">;
  vaultId: string;
  /** Null when this account can't read that epoch. */
  keyFor: (epoch: number) => Promise<VaultKey | null>;
}): Promise<string | null> {
  const { remote, vaultId } = params;
  const keyOf = async (epoch: number): Promise<VaultKey> => {
    const key = await params.keyFor(epoch);
    if (!key) throw new Error("unknown_epoch");
    return key;
  };
  let manifest: Manifest = { files: new Map(), folders: new Set() };
  let cursor = 0;
  const latest = await remote.latestSnapshot(vaultId);
  if (latest) {
    const plain = await decryptSnapshot({ vaultKey: await keyOf(latest.epoch), vaultId, epoch: latest.epoch, seq: latest.seq, container: base64ToBytes(latest.container) });
    manifest = manifestFromSnapshot(decodeSnapshot(plain));
    cursor = latest.seq;
  }
  for (;;) {
    const listed = await remote.listCommits(vaultId, cursor, 500);
    const commits: CommitPlaintext[] = [];
    for (const item of listed.commits) {
      const frame = base64ToBytes(item.frame);
      const epoch = frameEpoch(frame);
      const plain = await decryptCommit({ vaultKey: await keyOf(epoch), vaultId, epoch, seq: item.seq, frame, plaintext: new Uint8Array() });
      commits.push(JSON.parse(utf8Decode(plain)) as CommitPlaintext);
      cursor = item.seq;
    }
    manifest = foldCommits(manifest, commits);
    if (cursor >= listed.head || listed.commits.length === 0) break;
  }
  const entry = [...manifest.files.values()].find((file) => file.path === VAULT_NAME_PATH);
  if (!entry || !remote.getBlob) return null;
  const blob = await remote.getBlob(vaultId, entry.blobId);
  const bytes = await openBlob({ keysByEpoch: new Map([[blob.epoch, await keyOf(blob.epoch)]]), epoch: blob.epoch, vaultId, blobId: entry.blobId, container: blob.container });
  return parseVaultName(bytes);
}
