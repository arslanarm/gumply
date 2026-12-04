/**
 * A note page's ink sidecar (#u5biwz4b, plan/page-ink).
 *
 *   .gumply/ink/<page key>.json   the strokes over that page
 *
 * Kept out of the note (D2/D37): the `.md` file is never written for ink. The
 * page key is `history.ts`'s, so a rename changes the file name and the ink has
 * to follow the page (rename, move, trash and restore carry it).
 */
import { emptyPageInk, MAX_PAGE_INK_BYTES, PAGE_INK_VERSION, parsePageInk, serializePageInk, type PageInkDocument } from "@gumply/core";
import { lstat, mkdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { conflict, payloadTooLarge } from "./errors.js";
import { pageKey, saveInkVersion } from "./history.js";
import { writeAtomic } from "./temp-files.js";

export const INK_DIR = join(".gumply", "ink");

export const inkFile = (root: string, id: string): string => join(root, INK_DIR, `${pageKey(id)}.json`);
const trashInkFile = (trashDir: string, id: string): string => join(trashDir, INK_DIR, `${pageKey(id)}.json`);

const isMissing = (error: unknown): boolean => (error as { code?: string }).code === "ENOENT";

/** The page's ink; a missing or corrupt sidecar means "no ink", never an error. */
export async function readInk(root: string, id: string): Promise<PageInkDocument> {
  try {
    return parsePageInk(JSON.parse(await readFile(inkFile(root, id), "utf8")));
  } catch {
    return emptyPageInk();
  }
}

/** Validate and write atomically (the same temp-then-rename as every Gumply write). */
export async function writeInk(root: string, id: string, ink: unknown): Promise<PageInkDocument> {
  const version = (ink as { version?: unknown } | null)?.version;
  if (typeof version === "number" && version > PAGE_INK_VERSION) {
    throw conflict("This page's ink was written by a newer Gumply; this version won't overwrite it.");
  }
  // The body alone isn't enough: a client starting from an empty document would
  // send version 1 over a newer file. Refuse when the file on disk is newer.
  if ((await readInk(root, id)).version > PAGE_INK_VERSION) {
    throw conflict("This page's ink was written by a newer Gumply; this version won't overwrite it.");
  }
  const doc = parsePageInk(ink);
  const serialized = serializePageInk(doc);
  // The budget is on the bytes on disk (one stroke per line), not compact JSON.
  if (Buffer.byteLength(serialized) > MAX_PAGE_INK_BYTES) {
    throw payloadTooLarge(`Ink is over the ${MAX_PAGE_INK_BYTES / 1024} KB limit`);
  }
  const file = inkFile(root, id);
  // #fw5rrgsd: replacing the drawings with a thinner set keeps the set it replaces,
  // so an accidental erase (or a short write) can be brought back from History.
  const before = await readFile(file).catch(() => null);
  if (before) {
    let previous: PageInkDocument | null = null;
    try {
      previous = parsePageInk(JSON.parse(before.toString("utf8")));
    } catch {
      previous = null;
    }
    if (previous && doc.strokes.length < previous.strokes.length) {
      await saveInkVersion(root, id, before, { strokes: previous.strokes.map((stroke) => stroke.id) }).catch((error) =>
        console.warn(`[gumply] ink history for ${id} not saved:`, error),
      );
    }
  }
  await mkdir(dirname(file), { recursive: true });
  await writeAtomic(file, serialized);
  return doc;
}

/** #fw5rrgsd: write a drawing version back; the current drawings are kept first (undoable). */
export async function restoreInkBytes(root: string, id: string, bytes: Buffer): Promise<PageInkDocument> {
  const doc = parsePageInk(JSON.parse(bytes.toString("utf8")));
  const file = inkFile(root, id);
  const current = await readFile(file).catch(() => null);
  if (current) {
    await saveInkVersion(root, id, current, { force: true, reason: "before-restore" }).catch((error) =>
      console.warn(`[gumply] ink history for ${id} not saved before restore:`, error),
    );
  }
  await mkdir(dirname(file), { recursive: true });
  await writeAtomic(file, bytes);
  return doc;
}

async function moveIfExists(from: string, to: string): Promise<void> {
  // Only touch the target folder when there is something to move: a page
  // without ink must not leave an empty `.gumply/ink` behind.
  try {
    await lstat(from);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  await mkdir(dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

/** The page was renamed or moved: its ink goes with it. */
export async function moveInk(root: string, from: string, to: string): Promise<void> {
  if (from === to) return;
  const target = inkFile(root, to);
  // #fw5rrgsd: stale ink at the target (an outside delete) is kept as a version before it is replaced.
  const stale = await readFile(target).catch(() => null);
  if (stale) await saveInkVersion(root, to, stale, { force: true }).catch(() => undefined);
  await moveIfExists(inkFile(root, from), target);
}

/** Delete and Empty trash: the entry folder takes its ink with it. */
export async function dropInk(root: string, id: string): Promise<void> {
  const file = inkFile(root, id);
  // #fw5rrgsd: the sidecar is about to be deleted (an outside delete's stale ink): keep it as a
  // version first. `freshHistory` calls this before `setAsideHistory`, so the version travels into
  // the old page's set-aside history instead of the new page's.
  const current = await readFile(file).catch(() => null);
  if (current) {
    await saveInkVersion(root, id, current, { force: true, reason: "trash" }).catch((error) =>
      console.warn(`[gumply] ink history for ${id} not saved before drop:`, error),
    );
  }
  await rm(file, { force: true });
}

/** A page went to the Trash: keep its ink inside that entry, so Restore brings it back. */
export async function trashInk(root: string, trashDir: string, id: string): Promise<void> {
  await moveIfExists(inkFile(root, id), trashInkFile(trashDir, id));
}

/** A page came back from the Trash (possibly at a new id): its ink comes back too. */
export async function restoreInk(trashDir: string, root: string, from: string, to: string): Promise<void> {
  const target = inkFile(root, to);
  const stale = await readFile(target).catch(() => null);
  if (stale) await saveInkVersion(root, to, stale, { force: true }).catch(() => undefined);
  await moveIfExists(trashInkFile(trashDir, from), target);
}
