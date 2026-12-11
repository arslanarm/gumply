/**
 * §8 (#v6nns3e8): what a person changed while they could only read a shared
 * vault stays on this device. Once they may edit, none of it is sent before
 * they say so. Pure: the round (`loop.ts`) reads and writes state.json.
 */
import { isTrashPath } from "./decide.js";

export type HeldAction = "upload" | "move" | "delete";

export interface HeldFile {
  /** Vault-relative path of the local file; an empty folder ends with "/". */
  path: string;
  /** The local bytes; null for a file deleted here, "" for a folder. */
  hash: string | null;
  action: HeldAction;
  /** The person hasn't answered for this version yet. */
  ask: boolean;
  /** Not in the folder now. Kept, so that the file isn't taken for a new one when it comes back. */
  gone?: true;
}

/** A local change this round would send. */
export interface HoldCandidate {
  id: string;
  path: string;
  hash: string | null;
  action: HeldAction;
  /** Never synced, so only its path and bytes can tell that it was held back. */
  fresh: boolean;
}

export interface HoldResult {
  ids: Set<string>;
  files: HeldFile[];
}

const trashDir = (path: string): string | null => (isTrashPath(path) ? path.split("/").slice(0, 2).join("/") : null);

/** What Gumply writes for itself goes with the person's files; nobody is asked about it. */
const isAppFile = (path: string): boolean => (path.startsWith(".gumply/") && !path.startsWith(".gumply/ink/")) || /^\.trash\/[^/]+\/meta\.json$/.test(path);

/** The held files a person can be asked about. */
export const ownHeldFiles = (files: readonly HeldFile[]): HeldFile[] => files.filter((file) => !file.gone && !isAppFile(file.path));

/**
 * Which of this round's changes stay here. `all` is the first round after the
 * role changed: everything local dates from before it. Later only those files
 * are held, and a change made since to any other file goes out as usual.
 */
export function holdBack(previous: readonly HeldFile[], candidates: readonly HoldCandidate[], present: ReadonlySet<string>, all: boolean): HoldResult {
  const byPath = new Map(previous.map((file) => [file.path, file]));
  const vanished = previous.filter((file) => !file.gone && file.hash !== null && !present.has(file.path));
  const moved = new Set<HeldFile>();
  const held = new Map<string, HeldFile>();
  const rest: HoldCandidate[] = [];
  for (const item of candidates) {
    const known = byPath.get(item.path);
    const from = item.fresh && !known ? vanished.find((file) => file.hash === item.hash) : undefined;
    if (from) moved.add(from);
    if (known || from || all) {
      const before = known ?? from;
      held.set(item.id, { path: item.path, hash: item.hash, action: item.action, ask: before?.hash === item.hash ? before.ask : true });
    } else if (item.fresh) rest.push(item);
  }
  // A held file renamed and edited between two rounds looks like a new one.
  const lost = vanished.some((file) => !moved.has(file) && file.hash !== "" && !isAppFile(file.path));
  const trashed = new Set([...held.values()].map((file) => trashDir(file.path)).filter((dir) => dir !== null));
  for (const item of rest) {
    if (lost || trashed.has(trashDir(item.path)!)) held.set(item.id, { path: item.path, hash: item.hash, action: item.action, ask: true });
  }
  if (ownHeldFiles([...held.values()]).length === 0) held.clear();

  const files = [...held.values()];
  const listed = new Set(files.map((file) => file.path));
  for (const file of previous) {
    // Still here and nothing to send: it is the same as on the server now.
    if (listed.has(file.path) || moved.has(file) || file.hash === null || present.has(file.path) || isAppFile(file.path)) continue;
    files.push({ ...file, gone: true });
  }
  return { ids: new Set(held.keys()), files: files.sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

/** The person's answer for the files they were shown: send them, or leave them here. */
export function answerHeld(files: readonly HeldFile[], answer: { upload: boolean; files: readonly string[] }): HeldFile[] {
  const shown = new Set(answer.files);
  if (!answer.upload) return files.map((file) => (shown.has(file.path) ? { ...file, ask: false } : file));
  const dirs = new Set(answer.files.map(trashDir).filter((dir) => dir !== null));
  return files.filter((file) => !shown.has(file.path) && !dirs.has(trashDir(file.path)!));
}
