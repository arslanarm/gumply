/**
 * The member keys this device has verified by comparing the member code
 * (plan/sync-sharing §14.3). Kept in app data, never in the vault.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface VerifiedMember {
  accountId: string;
  /** Base64 raw 32-byte X25519 account public key. */
  publicKey: string;
  verifiedAt: string;
  how: "member-code" | "device-link";
}

interface MembersFile {
  v: 1;
  members: VerifiedMember[];
}

const file = (syncDir: string) => join(syncDir, "members.json");

export async function loadMembers(syncDir: string): Promise<VerifiedMember[]> {
  try {
    const parsed = JSON.parse(await readFile(file(syncDir), "utf8")) as Partial<MembersFile>;
    if (parsed.v !== 1 || !Array.isArray(parsed.members)) return [];
    return parsed.members.filter((row): row is VerifiedMember =>
      !!row && typeof row.accountId === "string" && typeof row.publicKey === "string" &&
      typeof row.verifiedAt === "string" && (row.how === "member-code" || row.how === "device-link"));
  } catch {
    return [];
  }
}

/** Add or replace one account's verified key. */
export async function recordMember(syncDir: string, member: VerifiedMember): Promise<void> {
  const members = (await loadMembers(syncDir)).filter((row) => row.accountId !== member.accountId);
  members.push(member);
  const path = file(syncDir);
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify({ v: 1, members } satisfies MembersFile), { mode: 0o600 });
  await rename(temp, path);
}
