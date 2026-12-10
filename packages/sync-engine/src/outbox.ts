/** One pending commit persisted before its POST (`spec/sync-manifest` §9). */
import { randomBytes } from "./platform-crypto.js";
import { mkdir, open, readFile, rename, unlink } from "./platform-fs.js";
import { dirname } from "./platform-path.js";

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

/** Unpadded base64url, so this works on a plain Uint8Array (not only Node's Buffer). */
function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 16 random bytes, base64url, as the server expects. */
export function newClientCommitId(): string {
  return toBase64Url(randomBytes(16));
}

export async function loadOutbox(file: string, log?: (event: string) => void): Promise<OutboxEntry | null> {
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
    log?.("outbox_unreadable");
    return null;
  }
}

export async function saveOutbox(file: string, entry: OutboxEntry): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(entry));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
    const directory = await open(dirname(file), "r").catch(() => undefined);
    if (directory) await directory.sync().catch(() => undefined).finally(() => directory.close().catch(() => undefined));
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
