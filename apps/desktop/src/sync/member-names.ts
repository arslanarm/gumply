/**
 * A1: per-vault display names for shared members (email until a name exists).
 * Cached in the binding's app data; never keys or secrets.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Remote } from "@gumply/sync-engine";

interface NamesFile {
  v: 1;
  names: Record<string, string>;
}

const file = (bindingDir: string) => join(bindingDir, "member-names.json");

export async function loadMemberNames(bindingDir: string): Promise<Map<string, string>> {
  try {
    const data = JSON.parse(await readFile(file(bindingDir), "utf8")) as Partial<NamesFile>;
    if (data.v !== 1 || !data.names || typeof data.names !== "object") return new Map();
    return new Map(Object.entries(data.names).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return new Map();
  }
}

async function save(bindingDir: string, names: Map<string, string>): Promise<void> {
  await mkdir(bindingDir, { recursive: true });
  const path = file(bindingDir);
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify({ v: 1, names: Object.fromEntries(names) } satisfies NamesFile), { mode: 0o600 });
  await rename(temp, path);
}

/** Fetch the member list and refresh the cache (email, else account id). */
export async function refreshMemberNames(bindingDir: string, remote: Remote, vaultId: string): Promise<Map<string, string>> {
  if (!remote.listMembers) return loadMemberNames(bindingDir);
  const members = await remote.listMembers(vaultId);
  const names = new Map<string, string>();
  for (const member of members) {
    const name = (member.email ?? member.accountId).trim();
    if (name) names.set(member.accountId, name);
  }
  await save(bindingDir, names);
  return names;
}
