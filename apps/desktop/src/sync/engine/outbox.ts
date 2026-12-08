/** One pending commit persisted before its POST (`spec/sync-manifest` §9). */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface OutboxEntry {
  seq: number;
  epoch: number;
  clientCommitId: string;
  /** base64 of the commit plaintext. */
  plaintext: string;
  /** base64 of the encrypted frame; a retry must resend the same bytes. */
  frame: string;
  blobIds: string[];
}

/** 16 random bytes, base64url, as the server expects. */
export function newClientCommitId(): string {
  return randomBytes(16).toString("base64url");
}

export async function loadOutbox(file: string): Promise<OutboxEntry | null> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as Partial<OutboxEntry>;
    if (
      !raw ||
      !Number.isSafeInteger(raw.seq) ||
      !Number.isSafeInteger(raw.epoch) ||
      typeof raw.clientCommitId !== "string" ||
      typeof raw.plaintext !== "string" ||
      typeof raw.frame !== "string" ||
      !Array.isArray(raw.blobIds)
    ) {
      return null;
    }
    return {
      seq: raw.seq as number,
      epoch: raw.epoch as number,
      clientCommitId: raw.clientCommitId,
      plaintext: raw.plaintext,
      frame: raw.frame,
      blobIds: raw.blobIds.filter((id): id is string => typeof id === "string"),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
  }
}

export async function saveOutbox(file: string, entry: OutboxEntry): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(entry), { mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

export async function clearOutbox(file: string): Promise<void> {
  await unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}
