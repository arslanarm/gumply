/** W-9: a folder turned off remembers its vault so turn-on goes to linking. */
import { atomicWrite } from "@gumply/sync-engine/fs-retry";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

const file = (syncDir: string) => join(syncDir, "turned-off.json");
const keyOf = async (root: string) => realpath(root).catch(() => resolve(root));

export async function markTurnedOff(syncDir: string, root: string, vaultId: string): Promise<void> {
  let map: Record<string, string> = {};
  try {
    map = JSON.parse(await readFile(file(syncDir), "utf8")) as Record<string, string>;
  } catch {
    map = {};
  }
  map[await keyOf(root)] = vaultId;
  await atomicWrite(file(syncDir), JSON.stringify(map));
}

export async function turnedOffVault(syncDir: string, root: string): Promise<string | undefined> {
  try {
    const map = JSON.parse(await readFile(file(syncDir), "utf8")) as Record<string, string>;
    return map[await keyOf(root)];
  } catch {
    return undefined;
  }
}

export async function clearTurnedOff(syncDir: string, root: string): Promise<void> {
  try {
    const map = JSON.parse(await readFile(file(syncDir), "utf8")) as Record<string, string>;
    delete map[await keyOf(root)];
    await atomicWrite(file(syncDir), JSON.stringify(map));
  } catch {
    // no record: nothing to clear
  }
}
