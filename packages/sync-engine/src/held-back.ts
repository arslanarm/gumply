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
  /** The synced file it belongs to. Without one, only its path and bytes identify it. */
  id?: string;
  /** Another person's version, put next to a held page. It stays here and nobody is asked: they have it. */
  copy?: true;
  /** For a copy: the id of the held page it belongs to. */
  of?: string;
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

/** The hash of no bytes. Every new empty file has it, so it says nothing about where one comes from. */
const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** What Gumply writes for itself goes with the person's files; nobody is asked about it. */
const isAppFile = (path: string): boolean => (path.startsWith(".gumply/") && !path.startsWith(".gumply/ink/")) || /^\.trash\/[^/]+\/meta\.json$/.test(path);

/** The held files a person can be asked about. */
export const ownHeldFiles = (files: readonly HeldFile[]): HeldFile[] => files.filter((file) => !file.gone && !file.copy && !isAppFile(file.path));

/**
 * Which of this round's changes stay here. `all` is the first round after the
 * role changed: everything local dates from before it. Later only those files
 * are held, and a change made since to any other file goes out as usual.
 * `present` is what is in the folder now: path → hash, "" for an empty folder.
 */
export function holdBack(previous: readonly HeldFile[], candidates: readonly HoldCandidate[], present: ReadonlyMap<string, string>, all: boolean): HoldResult {
  const byPath = new Map(previous.map((file) => [file.path, file]));
  const byId = new Map(previous.flatMap((file) => (file.id ? [[file.id, file] as const] : [])));
  /** The held bytes are no longer at their path, whether or not something else is. */
  const left = (file: HeldFile): boolean => present.get(file.path) !== file.hash;
  const moved = new Set<HeldFile>();
  const held = new Map<string, HeldFile>();
  const rest: HoldCandidate[] = [];
  /** `same`: the entry this is, unchanged since the person was asked, so its answer stands. */
  const hold = (item: HoldCandidate, same?: HeldFile): void => {
    held.set(item.id, { path: item.path, hash: item.hash, action: item.action, ask: same?.ask ?? true, ...(item.fresh ? {} : { id: item.id }), ...(same?.copy ? { copy: true as const, ...(same.of ? { of: same.of } : {}) } : {}) });
  };
  for (const item of candidates) {
    const known = (item.fresh ? undefined : byId.get(item.id)) ?? byPath.get(item.path);
    // Only someone else can change the bytes of a page that is merely renamed here.
    if (known?.path === item.path && (known.hash === item.hash || (known.action === "move" && item.action === "move"))) {
      hold(item, known);
      continue;
    }
    // A new file with a held file's bytes is that file renamed, or a copy of it. Not so for another
    // person's version: the conflict copy that an upload makes has the same bytes, and it is for everyone.
    const alike = item.fresh ? previous.filter((file) => file.hash === item.hash && !file.copy) : [];
    const from = alike.find((file) => !file.gone && left(file));
    if (from) {
      moved.add(from);
      hold(item, from);
    } else if (known || all || (alike.length > 0 && item.hash !== EMPTY && item.hash !== "")) hold(item);
    else if (item.fresh) rest.push(item);
  }
  // A held file renamed and edited between two rounds looks like a new one.
  const lost = previous.some((file) => !file.gone && !file.copy && file.hash && !present.has(file.path) && !moved.has(file) && !isAppFile(file.path) && !(file.id && held.get(file.id)?.hash));
  const trashed = new Set([...held.values()].map((file) => trashDir(file.path)).filter((dir) => dir !== null));
  for (const item of rest) if (lost || trashed.has(trashDir(item.path)!)) hold(item);
  if (ownHeldFiles([...held.values()]).length === 0) {
    const copies = new Set([...held.values()].filter((file) => file.copy).map((file) => trashDir(file.path)));
    for (const [id, file] of held) if (!file.copy && !(trashDir(file.path) && copies.has(trashDir(file.path)))) held.delete(id);
  }

  const files = [...held.values()];
  const listed = new Set(files.map((file) => file.path));
  for (const file of previous) {
    // Still here, or synced, and nothing to send: it is the same as on the server now.
    if (file.id || file.copy || listed.has(file.path) || moved.has(file) || file.hash === null || present.has(file.path) || isAppFile(file.path)) continue;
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
