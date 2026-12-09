/** U4: came-back notes per binding in app data, newest first, capped at 50. */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface StoredSyncNote { key: string; fileId: string; path: string; device: string; seq: number }

const file = (syncDir: string, bindingId: string) => join(syncDir, bindingId, "notes.json");

export async function appendNotes(syncDir: string, bindingId: string, seq: number, notes: Array<{ fileId: string; path: string; device: string }>): Promise<StoredSyncNote[]> {
  let previous: StoredSyncNote[] = [];
  try { previous = JSON.parse(await readFile(file(syncDir, bindingId), "utf8")) as StoredSyncNote[]; } catch { previous = []; }
  const known = new Set(previous.map((note) => note.key));
  const fresh = notes.map((note) => ({ ...note, key: `${seq}\u0000${note.fileId}`, seq })).filter((note) => !known.has(note.key));
  const all = [...fresh, ...previous].slice(0, 50);
  if (fresh.length) {
    const path = file(syncDir, bindingId);
    await mkdir(join(syncDir, bindingId), { recursive: true });
    await writeFile(`${path}.tmp`, JSON.stringify(all));
    await rename(`${path}.tmp`, path);
  }
  return fresh;
}

export async function listNotes(syncDir: string, bindingId: string): Promise<StoredSyncNote[]> {
  try {
    const value: unknown = JSON.parse(await readFile(file(syncDir, bindingId), "utf8"));
    return Array.isArray(value) ? value as StoredSyncNote[] : [];
  } catch {
    return [];
  }
}
