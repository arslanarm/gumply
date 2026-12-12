/**
 * A1: per-vault display names for shared members (email until a name exists).
 * Cached under the sync app data; never keys or secrets.
 */
import { atomicWrite } from "@gumply/sync-engine/fs-retry";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { MemberView, Remote } from "@gumply/sync-engine";

interface NamesFile {
  v: 1;
  names: Record<string, string>;
}

const file = (syncDir: string, vaultId: string) =>
  join(syncDir, "member-names", `${encodeURIComponent(vaultId)}.json`);

export async function loadMemberNames(syncDir: string, vaultId: string): Promise<Map<string, string>> {
  try {
    const data = JSON.parse(await readFile(file(syncDir, vaultId), "utf8")) as Partial<NamesFile>;
    if (data.v !== 1 || !data.names || typeof data.names !== "object") return new Map();
    return new Map(Object.entries(data.names).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return new Map();
  }
}

/**
 * The account's own email, from any vault's member list seen so far (the sign-in has none).
 * A list without emails stores account ids instead; those are not shown as one.
 */
export async function accountEmail(syncDir: string, accountId: string): Promise<string | undefined> {
  const files = await readdir(join(syncDir, "member-names")).catch(() => [] as string[]);
  for (const name of files.filter((entry) => entry.endsWith(".json"))) {
    const own = (await loadMemberNames(syncDir, decodeURIComponent(name.slice(0, -".json".length)))).get(accountId);
    if (own?.includes("@")) return own;
  }
  return undefined;
}

/** The member list's display names (email, else account id), without touching disk. */
export function namesOf(members: readonly MemberView[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const member of members) {
    const name = (member.email ?? member.accountId).trim();
    if (name) names.set(member.accountId, name);
  }
  return names;
}

/** Store names in the vault's cache file. */
export async function writeMemberNames(syncDir: string, vaultId: string, names: ReadonlyMap<string, string>): Promise<void> {
  await atomicWrite(file(syncDir, vaultId), JSON.stringify({ v: 1, names: Object.fromEntries(names) } satisfies NamesFile));
}

/** Store the member list's names (email, else account id). */
export async function cacheMemberNames(syncDir: string, vaultId: string, members: readonly MemberView[]): Promise<Map<string, string>> {
  const names = namesOf(members);
  await writeMemberNames(syncDir, vaultId, names);
  return names;
}

/** Fetch the member list and refresh the cache. */
export async function refreshMemberNames(syncDir: string, vaultId: string, remote: Remote): Promise<Map<string, string>> {
  if (!remote.listMembers) return loadMemberNames(syncDir, vaultId);
  return cacheMemberNames(syncDir, vaultId, await remote.listMembers(vaultId));
}
