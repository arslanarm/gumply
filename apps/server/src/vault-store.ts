import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream, existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { access, copyFile, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  MAX_PASTE_OPTIONS,
  coercePropertyValue,
  type PageInkDocument,
  frontmatterKeys,
  HEADER_KEYS,
  inferPropertyType,
  isAliasesKey,
  isPropertyType,
  mergeRenameLinks,
  isValidPropertyKey,
  YAML_EMPTY,
  type PropertiesPatch,
  type Property,
  type PropertyInfo,
  type PropertyType,
  type PropertyValue,
  childPageId,
  collectLinkEdges,
  extractTags,
  findInlineTags,
  extractWikilinks,
  isValidPageId,
  makeSnippet,
  foldAccents,
  startsAtWord,
  markdownLinks,
  markdownPageLinks,
  relinkPageFile,
  linkSnippet,
  plainText,
  type MarkdownLink,
  frontmatterKey,
  frontmatterValue,
  isTagsKey,
  normalizeTags,
  parentOf,
  parseFrontmatter,
  parseNoteTemplate,
  serializeNoteLike,
  pathToPageId,
  resolveWikilink,
  rewriteLinksToPage,
  findMentions,
  linkMentions as linkMentionsIn,
  mentionLink,
  linkTargetFor,
  mentionableText,
  mentionSnippet,
  mentionTerms,
  mentionWords,
  type LinkMentionsInput,
  type LinkMentionsResult,
  type PageMentions,
  headingRenames,
  rewriteHeadingLinks,
  rewriteHeadingSubpath,
  type HeadingRename,
  rewriteWikilinkFolder,
  rewriteWikilinkTargets,
  renderTemplate,
  dailyNoteId,
  dateFromDay,
  type DailyNoteSettings,
  titleFromId,
  pageSegment,
  ATTACHMENTS_DIR,
  noteFolder,
  relinkAttachments,
  resolveAttachmentHref,
  relinkFolderFiles,
  type RelinkOptions,
  canvasLinks,
  canvasMeta,
  isValidTagName,
  renameInlineTag,
  renameTagList,
  canvasText,
  emptyCanvas,
  parseCanvas,
  patchCanvasFile,
  rewriteCanvas,
  type CanvasRewrite,
  serializeCanvas,
  withCanvasMeta,
  CanvasParseError,
  BaseParseError,
  LinkFileIndex,
  shortestLinkText,
  hasAttachmentExtension,
  maskCode,
  obsidianFileLinks,
  parseEmbeds,
  parseCover,
  type GallerySource,
  propertyLinks,
  type PropertyLinks,
  type WikiLink,
  newBaseSource,
  ownedRowsFolder,
  rowsShown,
  parseBase,
  updateBaseSource,
  renameKeyInConfig,
  dropKeyFromConfig,
  propertyId,
  nextOptionColor,
  selectSettings,
  selectedValues,
  withSelectSettings,
  withOwnedRows,
  type BaseConfig,
  type CanvasBoard,
  type TagCount,
  type BoardDocument,
  type PageKind,
  type Backlink,
  type DeletePageResult,
  type Frontmatter,
  type GraphData,
  type GraphNode,
  type LinkEdge,
  type Page,
  type PageId,
  type PageMeta,
  type RestoreResult,
  type SearchResult,
  type TrashedDocument,
  type TrashedPage,
  type TrashItem,
  conflictBackupOf,
  conflictCopyName,
  conflictCopyOf,
  possibleCopyOf,
  sharedRatio,
  POSSIBLE_COPY_MIN_SHARED,
  type ConflictAttachment,
  type ConflictCopy,
  type ConflictCopyName,
  type ConflictDiff,
  type ConflictResolveInput,
  type ConflictResolveResult,
  type ConflictsList,
  type PossibleCopy,
} from "@gumply/core";
import { badRequest, conflict, nameTaken, notFound, payloadTooLarge, readOnly, VaultError } from "./errors.js";
import {
  boardDiff,
  budgetFor,
  HISTORY_COALESCE_MS,
  HISTORY_DIR,
  historyDir,
  INK_HISTORY_SUBDIR,
  inkHistoryDir,
  isInkVersion,
  historyKeys,
  keyToId,
  lineDiff,
  markRecreated,
  moveHistory,
  moveHistoryDir,
  newestVersion,
  pageKey,
  pruneVault,
  readHistory,
  saveVersion,
  setAsideHistory,
  trashedItemHistory,
  setPinned,
  sha256,
  usage,
  type DiffLine,
  type HistoryEntry,
  type HistoryMove,
  type HistoryReason,
  type HistorySource,
  type HistoryUndid,
  type HistoryUsage,
} from "./history.js";
import { MovesFeed, type MovesFeedResponse } from "./moves-feed.js";
import {
  dropInk,
  readInk as readInkFile,
  restoreInk,
  restoreInkBytes,
  trashInk,
  moveInk,
  writeInk as writeInkFile,
} from "./ink.js";

/** The gallery's images (#6iqdzmnp): raster images and SVG, never PDFs or office files. */
const GALLERY_IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;

/** One version in `GET /api/history/:id` (spec/version-history §7). */
export interface HistoryItem {
  file: string;
  at: string;
  source: HistorySource;
  reason?: HistoryReason;
  client?: string;
  tool?: string;
  bytes: number;
  /** The version's sha256 (the panel marks the one equal to the current file). */
  sha256: string;
  /** The page's version (`updated`) these bytes had: an MCP audit row's `before` names it. */
  version: string;
  pinned: boolean;
  restoredFrom?: string;
  /** When the restore was an Undo of an action (spec/api v1.34): `keep-copy`. */
  undid?: HistoryUndid;
  /** The page's title when this version was made, when it differs from now. */
  title?: string;
  /** Its folder then ("" for the top level), when it differs from now. */
  folder?: string;
  /** #fw5rrgsd: on an ink version, how many strokes it holds. */
  strokes?: number;
}

export interface HistoryList {
  items: HistoryItem[];
  /** The page's drawing (ink) versions, newest first: "Restore drawings". */
  ink: HistoryItem[];
  /** Pass as `cursor` for the next (older) page of items. */
  nextCursor?: string;
  /** The file as it is now. */
  current: { version: string; sha256: string | null };
  /** Renames and moves, oldest first. */
  moves: HistoryMove[];
}

export type HistoryDiff =
  | { kind: "page"; lines: DiffLine[] }
  | { kind: "whiteboard"; added: string[]; removed: string[]; changed: string[] };

/** `GET /api/history-orphans`: the history of a page that no longer exists (§2.3). */
export interface HistoryOrphan {
  key: string;
  /** The page's id at its last version. */
  lastId: PageId;
  title: string;
  lastAt: string;
  versions: number;
  /** Its newest version's file (what "Restore" brings back by default). */
  newest: string;
}

/** The kept last-written bytes (#yikrbg7h) stay under this in total; the oldest are saved early. */
const SESSION_BYTES_CAP = 64 * 1024 * 1024;

/** An editing session ends 10 min after the last app save (D41). */
const HISTORY_SESSION_MS = 10 * 60_000;
import { PropertyTypesStore, readRawProperties, rewritePropertyLinks, typedProperties, type RawProperty } from "./properties.js";
import { readDailySettings, readTemplateSettings } from "./note-settings.js";
import { FolderSyncs, sweepTempFiles, writeAtomic } from "./temp-files.js";
import { appendDeleteLog, deleteSource } from "./delete-log.js";
import { RenameJournal, RESUME_ANY_AFTER_MS, type PendingRename } from "./rename-journal.js";
import { fixedInstanceId, type InstanceId } from "./instance-id.js";
import {
  buildDemoBoard,
  buildDemoPages,
  DEMO_LANGUAGES,
  demoCopy,
} from "./demo.js";

/** `POST /api/tags/rename` (#9bx3aznb). */
export interface TagRenameResult {
  /** Pages and boards rewritten. */
  renamed: number;
  rewrittenPages: PageId[];
  /** Left alone: changed on disk since it was read, or open with unsaved edits (`skip`). */
  skippedPages: PageId[];
}

export interface CreatePageInput {
  title: string;
  parentId?: string | null;
  content?: string;
  icon?: string;
  /** v0.7 C: a template page to start from (variables filled, properties copied). */
  template?: string;
}

/** `POST /daily`: today's (or any day's) note, opened or made. */
export interface DailyNoteResult {
  page: PageMeta;
  created: boolean;
}

export interface UpdatePageInput {
  title?: string;
  content?: string;
  icon?: string | null;
  tags?: string[];
  /** Version the client loaded; a mismatch means the file changed on disk. */
  expectedUpdated?: string;
  /** User chose "Keep mine" after a conflict. */
  force?: boolean;
  /** Opaque id of the editor sending this (see `ownWrite`). */
  writer?: string;
  /** v1.12 (D34): change frontmatter properties; only those key lines are written. */
  properties?: PropertiesPatch;
  /**
   * #5q4vaacm: a title change takes exactly this name or nothing: when another page or folder has it (case-insensitive,
   * as the file system may see it), the update is refused with a 409 before anything is written, instead of taking
   * the next free name (" 2"). A table's undo of a rename uses it.
   */
  exact?: boolean;
}

export interface CreateBoardInput {
  title: string;
  parentId?: string | null;
  icon?: string;
  /**
   * #2gyhwfjh: the board's starting content (a JSON Canvas object), written in the same single
   * write as the file. Internal (the demo seed); `POST /boards` doesn't pass it.
   */
  content?: unknown;
}

export interface UpdateBoardInput {
  board?: unknown;
  title?: string;
  icon?: string | null;
  tags?: string[];
  expectedUpdated?: string;
  force?: boolean;
  writer?: string;
  /**
   * #3c86ify2: write only what changed in the file's own layout (MCP
   * `add_to_board` appends a node). `base` is the file as the caller read it
   * (MCP keeps those exact bytes as its history snapshot); without it the
   * file is read here. Not part of the HTTP API.
   */
  minimal?: boolean | { base: string };
}

/** D34 (spec/api-bases): a new database view, optionally sourced from a folder or tag. */
export interface CreateBaseInput {
  title: string;
  parentId?: string | null;
  source?: { folder?: PageId | null; tag?: string };
  /**
   * #7prbquxu (spec/database-tables §1): a database that owns its rows folder: the
   * folder is made next to the `.base` with the same name, and the base reads that
   * folder's own pages. `source` is ignored.
   */
  rows?: boolean;
  /** The first view's name, in the interface language (@polish-dev's note); "Table" when absent. */
  viewName?: string;
}

export interface UpdateBaseInput {
  config?: unknown;
  title?: string;
  expectedUpdated?: string;
  force?: boolean;
  writer?: string;
}

/** A base file as the API returns it. `error`: the YAML couldn't be read (never written then). */
export interface BaseDocument {
  meta: PageMeta;
  config: BaseConfig;
  error?: string;
}

/** What a base view's expressions may know about one page (spec/api-bases). */
export interface BaseIndexEntry {
  meta: PageMeta;
  /** Vault-relative file path with extension. */
  path: string;
  /** Absolute path (the server reads frontmatter from it). */
  filePath: string;
  fileMtimeMs: number;
  /** Vault-relative paths of the pages and boards it links to. */
  links: string[];
  /** #bg7c9bzk: its `created:` is stored in the file (not the file's birth time). */
  createdInFile: boolean;
}

export interface GraphOptions {
  center?: PageId;
  /** BFS radius around `center`; defaults to 1 when `center` is set. */
  depth?: number;
  /** v1.19 (E1): add `attachments`, each page's links to attachment files. */
  attachments?: boolean;
}

const MAX_TITLE_LENGTH = 300;
const MAX_CONTENT_LENGTH = 5_000_000;
const MAX_GRAPH_DEPTH = 5;
const MAX_TAGS = 200;

/** Page plus the bits of on-disk state the index needs. */
/** #7prbquxu: what a database-wide property rename or delete did (`POST /api/bases/:id/rows-property`). */
export interface OwnedRowsChange {
  /** The rows written. Empty when a rename was refused or put back. */
  changed: PageId[];
  /** Rows that refused (changed on disk meanwhile, read-only): a rename then changed nothing. */
  skipped: Array<{ id: PageId; title: string }>;
  /** A rename's new name that these rows already have: nothing was written. */
  clash: Array<{ id: PageId; title: string }>;
  /** After a refused rename: rows that couldn't be put back, so they keep the new name. */
  stuck: Array<{ id: PageId; title: string }>;
  /** The base changed on disk (or couldn't be written) after the rows: a rename was put back; a delete kept the column. */
  baseRefused?: boolean;
  /** The base as it is now (its version for the caller's next save). */
  base: BaseDocument;
  /** #7prbquxu phase 4b: each file written, with its version before and after (the table's undo). */
  files: UndoFile[];
}

/** A new base's first view name from the request: one line, trimmed, at most 64 characters; else none. */
function viewNameOf(input: { viewName?: unknown }): { viewName?: string } {
  const name = typeof input.viewName === "string" ? input.viewName.replace(/[\r\n]+/g, " ").trim().slice(0, 64) : "";
  return name ? { viewName: name } : {};
}

/** #7prbquxu phase 4b: one undo (or redo) step of the table (`POST /api/bases/:id/undo`). */
export interface UndoInput {
  /** Files back to an earlier version `to`, each only while at `from`. */
  files?: Array<{ id: PageId; from: string; to: string }>;
  /** Rows a paste made, moved to the Trash while still at `from` (each its own Trash item). */
  drop?: Array<{ id: PageId; from: string }>;
  /** Rows an undo dropped, brought back from their Trash entry at their id (a redo of a paste). */
  create?: Array<{ id: PageId; trashId: string }>;
}

/** What an undo step did; `files`, `dropped` and `created` give its inverse (redo). Empty with `refused`. */
export interface UndoResult {
  refused: Array<{ id: PageId; title: string }>;
  files: UndoFile[];
  dropped: Array<{ id: PageId; before: string; trashId: string }>;
  created: Array<{ id: PageId; after: string }>;
  base?: BaseDocument;
}

/** #7prbquxu phase 4b: a file a database op wrote, with its version before and after (History keeps both). */
export interface UndoFile {
  id: PageId;
  before: string;
  after: string;
}

/** The written rows (and the base, when written) as undo files. */
function filesOf(rows: ReadonlyArray<{ id: PageId; before: string; updated: string }>, base: UndoFile | null): UndoFile[] {
  return [...rows.map((row) => ({ id: row.id, before: row.before, after: row.updated })), ...(base ? [base] : [])];
}

/** #7prbquxu phase 3: what an option rename or clear did (`POST /api/bases/:id/rows-option`). */
export interface OwnedRowsOption {
  /** Rows changed; empty when it was refused and put back. */
  changed: PageId[];
  refused: Array<{ id: PageId; title: string }>;
  stuck: Array<{ id: PageId; title: string }>;
  /** The base changed meanwhile: the rows were put back. */
  baseRefused?: boolean;
  /** The base as it is now (its options and version). */
  base: BaseDocument;
  /** #7prbquxu phase 4b: each file written, with its version before and after (the table's undo). */
  files: UndoFile[];
}

/** #7prbquxu phase 2: a paste's new columns: added to this view's order; `selects` makes some of them Selects. */
interface PasteColumns {
  view: string;
  keys: string[];
  selects?: Record<string, { kind: "select" | "multiselect"; values: string[] }>;
}

/** #7prbquxu phase 2: the most rows one paste may write (the client asks once more above 1,000). */
const MAX_PASTE_ROWS = 5_000;

/** #7prbquxu phase 2: what a paste into an owned database did (`POST /api/bases/:id/rows-paste`). */
export interface OwnedRowsPaste {
  /** Existing rows whose values were set; empty when the paste was refused and put back. */
  changed: PageId[];
  /** New rows made in the rows folder. */
  created: PageId[];
  /** Rows that refused (changed on disk meanwhile, read-only, an error): then nothing was kept. */
  refused: Array<{ id: PageId; title: string }>;
  /** Rows that couldn't be put back (they keep the pasted values, or a new row stayed). */
  stuck: Array<{ id: PageId; title: string }>;
  /** After a refusal: new rows that changed meanwhile (named; they're in the Trash with the others). */
  trashed: Array<{ id: PageId; title: string }>;
  /** After a refusal (#f4jkpja6): how many new rows went to the Trash, as one "N rows from …" item. Absent when none. */
  inTrash?: number;
  /** The new columns couldn't be added (the base changed meanwhile): the rows were put back too. */
  baseRefused?: boolean;
  /** #7prbquxu phase 4b: existing rows (and the base) written, with versions before and after. */
  files: UndoFile[];
  /** #7prbquxu phase 4b: the new rows made, with the version this paste left them at. */
  made: Array<{ id: PageId; after: string }>;
}

interface PageRecord extends Omit<Page, "childCount"> {
  filePath: string;
  /**
   * Our last write of this file (#3t6v62cb, #d5e4mawv): its version, the
   * version it replaced, and which editor sent it. That editor may still send
   * the replaced version (its save that went out while this one was in
   * flight, e.g. on page exit); nobody else may.
   */
  ownWrite?: { version: string; replaced: string; writer: string };
  /**
   * #2wjvk3br: another program rewrote or touched the file with the same bytes.
   * `from` are the versions it had before (newest last, a few), all naming the
   * very bytes on disk now, so a save sent with one of them loses nothing.
   * Valid only while the record is still at version `now`: any write moves on.
   */
  sameBytes?: { from: string[]; now: string };
  /** File mtime at the last read/write, for conditional saves. */
  fileMtimeMs: number;
  /** Frontmatter tags only; `tags` is this plus inline tags. */
  fmTags: string[];
  /** #rpugpydh: the frontmatter's `[[links]]` (core `propertyLinks`); absent when none. */
  propertyLinks?: PropertyLinks;
  /**
   * The title comes from a `title:` key. Otherwise it is derived from the file
   * name (typical Obsidian note), and the file is never renamed to "fix" it.
   */
  explicitTitle: boolean;
  /** #bg7c9bzk: the frontmatter holds `created:` (stored in the vault, unlike the file's birth time). */
  createdInFile?: boolean;
  /** D25: a Markdown page or a JSON Canvas whiteboard. */
  kind: PageKind;
  /**
   * #6iqdzmnp: the page's image cover as written (`cover:` / the Banners
   * `banner:`), resolved against the link index when the gallery asks. Kept
   * from the frontmatter the scan or a save already parsed, so the gallery
   * never re-reads every page's file for it.
   */
  coverLink?: string;
  /**
   * Whiteboards only: the parsed board. `content` then holds its searchable
   * text (`canvasText`), so search, tags and `[[link]]` edges work unchanged.
   */
  board?: CanvasBoard;
  /**
   * Whiteboards only: the file had entries `parseCanvas` drops (duplicate node
   * ids, edges to missing nodes). The first save backs up the original.
   */
  boardRepaired?: boolean;
  /**
   * Database views only (D34, spec/api-bases): the `.base` file as it is on
   * disk; it is parsed per request and written only through `updateBaseSource`.
   */
  baseSource?: string;
}

/** D33: a directory with no `<Folder>.md` beside it (a typical Obsidian folder). */
interface FolderRecord {
  id: PageId;
  /** The directory name, as on disk. */
  title: string;
  parentId: PageId | null;
  /** Files inside (any depth) that aren't pages or boards: PDFs, images, … */
  otherFiles: number;
}

/** Directories met while scanning, with the non-page files directly in each. */
type DirectoryScan = Map<PageId, number>;

/**
 * What a refresh re-reads (#g95wkd9y): everything (still served from the read
 * cache while a file's stat is unchanged), or a set of files the watcher
 * reported, which are always read again.
 */
type RefreshScope = { kind: "all" } | { kind: "paths"; paths: ReadonlySet<string> };

/** More touched paths than this in one burst: refresh "all" (the read cache still applies). */
const MAX_REFRESH_PATHS = 200;
/** A watcher rescan that failed is tried again (as a full rescan) this many times in a row. */
const RESCAN_RETRIES = 3;

/** #g95wkd9y: pages per batch when warming the mention and search caches. */
/**
 * #rz3iukrp: the background link index runs in slices of about this long, then
 * yields, so a request after a start waits at most one slice (not the ~3 s of
 * a whole 10k-page index).
 */
const INDEX_SLICE_MS = 15;

/**
 * #kguq5bc5: a page's frontmatter YAML exactly as `parseNoteTemplate(raw).yaml`
 * gives it, but reading only up to the closing `---` (the scan keeps it for
 * every page, so it must not split whole files).
 */
export function frontmatterYaml(raw: string): string | null {
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  if (!text.startsWith("---")) return null;
  for (let at = 0, first = true; at <= text.length; ) {
    const newline = text.indexOf("\n", at);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(at, lineEnd).replace(/\r$/, "");
    if (/^---\s*$/.test(line)) {
      if (!first) return parseNoteTemplate(text.slice(0, newline === -1 ? text.length : newline + 1)).yaml;
    } else if (first) {
      return null;
    }
    first = false;
    if (newline === -1) return null;
    at = newline + 1;
  }
  return null;
}

/** #g95wkd9y: files a scan stats and reads at once. */
export const SCAN_CONCURRENCY = 32;

type ScanOutcome =
  | { kind: "gone" }
  | { kind: "keep" }
  | { kind: "cached" | "read"; key: string; record: PageRecord; racy: boolean };

/** One read-cache entry: see `readCache` and `isRacy`. */
type ReadCacheEntry = { key: string; id: PageId; record: PageRecord; racy: boolean };

/**
 * #rwgtaffe: how long after a file's ctime a stat can still miss a change. The kernel stamps ctime from a
 * coarse clock (a tick, 1–10 ms), and vfat/exFAT keep it at their 2 s file-time granularity, so a same-size edit
 * that keeps the mtime can leave every stat field as it was. A cache entry stat'ed within this window of its
 * ctime is "racy" (as in git's index) and is re-read by the next scan rather than trusted.
 */
const RACY_STAT_MS = 2_500;

/**
 * #rwgtaffe, git's "racily clean" rule: an entry stat'ed too soon after its file's last change can't be trusted
 * to show a later one. `stats` were taken at `statAtMs`, within RACY_STAT_MS of the file's ctime. A ctime ahead of this
 * clock (skew, a network drive) counts too, so such a file is read on every rescan for as long as its ctime stays
 * ahead: a cost bounded to those files (one read each per rescan), never a missed edit.
 */
function isRacy(stats: { ctimeMs: number }, statAtMs: number, windowMs = RACY_STAT_MS): boolean {
  // A 0 window turns the rule off (tests that count steady-state reuse): otherwise a ctime in the stat's own
  // millisecond (ctimeMs has sub-ms precision, Date.now() doesn't) would still count, as trial-main31 saw.
  if (windowMs <= 0) return false;
  return stats.ctimeMs > statAtMs - windowMs;
}

/**
 * `fn` over `items` with at most `limit` running at once; the results come
 * back in the items' order. A rejection rejects the whole (as `Promise.all`).
 */
export async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** #35q6kt6e: a read that failed for this file only (the rest of a rescan goes on). */
const UNREADABLE = Symbol("unreadable");

/** This file can't be read right now (permissions, a lock, a folder where a file was). */
function isPerFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  // Not EMFILE/ENFILE (out of file handles): that's temporary and not about
  // this file; the scan fails and the next one retries (#35q6kt6e, @lead).
  return code === "EACCES" || code === "EPERM" || code === "EBUSY" || code === "EISDIR";
}

/** A file or folder that went away under us: removed, or a parent replaced by a file. */
function isGoneError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** A folder named like a file ("v1.2") that appeared: not watched yet, so only a stat tells. */
function isDirectorySync(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * A file's identity for the read cache. mtime and size alone miss a same-size
 * edit within the mtime granularity (2 s on FAT/exFAT, coarse on some network
 * and sync mounts); ctime moves on any write and ino on an atomic replace.
 */
function statKey(stats: { mtimeMs: number; size: number; ino: number; ctimeMs: number }): string {
  return `${stats.mtimeMs}:${stats.size}:${stats.ino}:${stats.ctimeMs}`;
}

/** Folders have no timestamps of their own (no file, no extra stat per folder). */
const FOLDER_TIME = new Date(0).toISOString();

/** spec/sync-conflicts §8 (D43): the watcher's rescan waits for a quiet gap, but never longer than this. */
const RESCAN_QUIET_MS = 120;
const RESCAN_MAX_WAIT_MS = 2000;
/** More watcher events than this within the window is a sync burst ("Syncing changes…"). */
const SYNC_BURST_EVENTS = 50;
const SYNC_WINDOW_MS = 2000;
/**
 * #xgnvipyd: a title rename rewrites the links to it in batches, each its own
 * queued task, so other saves run in between: at most this many pages visited,
 * or this long, per batch.
 */
const RENAME_BATCH_PAGES = 200;
/** N10 (#5pgmziyc): how long a rename's rewrite of a page is remembered for a later Keep mine. */
const RENAME_MERGE_WINDOW_MS = 10 * 60 * 1000;

/** N10: one rename's rewrite of a page (its body before and after) and the rename's new title. */
interface RenameMergePair {
  before: string;
  after: string;
  title: string;
}

/**
 * N10: the renames' link changes applied to `content` in order. `complete`: every line each rename
 * changed was carried over (#z9hufufn: an ordinary save is merged only then, never partly).
 */
function applyRenameMerges(pairs: readonly RenameMergePair[], content: string): { content: string; links: number; complete: boolean } {
  let merged = content;
  let links = 0;
  let complete = true;
  for (const pair of pairs) {
    const result = mergeRenameLinks(pair.before, pair.after, merged);
    merged = result.content;
    links += result.applied;
    const beforeLines = pair.before.split("\n");
    const afterLines = pair.after.split("\n");
    const changed = beforeLines.filter((line, i) => line !== afterLines[i]).length;
    if (result.applied !== changed) complete = false;
  }
  return { content: merged, links, complete };
}
const RENAME_BATCH_MS = 50;

/** #xgnvipyd: a title rename's link rewrite, pinned when the rename itself is done and run in batches. */
interface RenameRewrite {
  skip: ReadonlySet<PageId>;
  rewriteText: (markdown: string, source: PageId) => { content: string; count: number };
  /** Every page and board id at the rename, in order; each batch resolves them again (a page renamed meanwhile is followed). */
  ids: PageId[];
  /** The `renameAliases` key this rename set (the page's new id), if any. */
  aliasKey: PageId | null;
  /**
   * The same rewrite resolving links against another page list and target ids:
   * the final pass over pages that appeared mid-rename (a duplicate, a restore,
   * a new page) resolves against the list as it is then, alias included.
   */
  rewriteWith: (metas: readonly PageMeta[], targets: ReadonlySet<PageId>) => (markdown: string, source: PageId) => { content: string; count: number };
  /** Pages whose rewrite failed (a write error): logged, the rest carry on. */
  failed: PageId[];
  /** The renamed page's id before the rename. */
  oldId: PageId;
  /**
   * N9-1 (@opus-hunter's review): pages whose links were recomputed outside the
   * rename's own rewrite while it ran (a save, an AI app's write, an outside
   * edit). One may have gained `[[Old]]` after its batch ran: the final pass
   * plans them again.
   */
  touched: Set<PageId>;
  /** D47: the renamed page's title before and after (for the journal). */
  oldTitle: string;
  newTitle: string;
}

/** #im3em6tq: how long a path Gumply itself wrote or moved doesn't count toward a sync burst. */
const OWN_WRITE_MS = 5000;
/**
 * #93p4x8pk: how long a path that a sync write left must be quiet before its events are judged.
 * Another app rewriting a file in place empties it first; judged on the first event, the empty
 * file was "other bytes" and the same bytes written back counted as an edit.
 */
const ECHO_QUIET_MS = 250;
/** #93p4x8pk: the longest an event there waits for quiet, from the first event, so an app writing nonstop is still judged. */
const ECHO_MAX_WAIT_MS = 1000;
/**
 * #zsk48sie: how long a page that vanished from disk (or appeared) unpaired is
 * remembered, so a sync tool's delete + create landing in two refreshes still
 * pairs as an outside rename (Syncthing applies deletions last). Notes from
 * the review: if the new page got versions of its own before the old one's
 * delete landed, those are kept aside as `<id>~<stamp>` when the old history
 * moves in (nothing lost); and a big outside delete keeps its records for this
 * long, compared with every page that appears meanwhile: measure before
 * raising it (O(gone × fresh) per refresh).
 */
const LATE_PAIR_MS = 10_000;

/** A validated `.trash/<trashId>/` entry. */
interface TrashEntry {
  trashId: string;
  dir: string;
  /** The deleted page or board (its id before the delete). */
  id: PageId;
  /** Its file inside the entry, vault-relative as it was. */
  file: string;
  /** It and its sub-pages. */
  deleted: PageId[];
  deletedAt: string;
  /** A plain folder (D33): `file` is its directory. */
  folder: boolean;
  /** #7prbquxu phase 4: a database deleted with its rows: the rows folder's own entry, restored with it. */
  with?: string;
  /** #7prbquxu phase 4: this folder entry belongs to a database's entry (not listed on its own). */
  partOf?: string;
  /**
   * #7prbquxu phase 4 (@lead): the rows one table undo took out, as one item: `id` and `file` are their folder
   * (which stays in the vault), `deleted` the rows directly in it, each at its own path inside the entry.
   */
  rows?: boolean;
}

/** `.trash/<trashId>/meta.json` (D11). */
interface TrashManifest {
  id: PageId;
  trashId: string;
  deleted: PageId[];
  deletedAt: string;
  /** Vault-relative file of `id` (v1.7: `.md` or `.canvas`); old manifests: `${id}.md`. */
  file?: string;
  /** "folder" for a plain folder (D33); `file` is then the directory. "rows": see TrashEntry. */
  kind?: string;
  /** #7prbquxu phase 4: see TrashEntry. */
  with?: string;
  partOf?: string;
}

const BOARD_EXTENSION = ".canvas";

/** D25 (spec/api v1.7): board ids keep their `.canvas` extension. */
export function isBoardId(id: string): boolean {
  return id.toLowerCase().endsWith(BOARD_EXTENSION);
}

const BASE_EXTENSION = ".base";

/** D34 (spec/api-bases): database view ids keep their `.base` extension. */
export function isBaseId(id: string): boolean {
  return id.toLowerCase().endsWith(BASE_EXTENSION);
}

/** Boards and bases keep their extension in the id; pages don't. */
function keepsExtension(id: string): boolean {
  return isBoardId(id) || isBaseId(id);
}

/** The extension a kind's id keeps (`""` for pages). */
function idExtension(kind: PageKind): string {
  return kind === "whiteboard" ? BOARD_EXTENSION : kind === "base" ? BASE_EXTENSION : "";
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * A conflict backup's file name in `.gumply/conflicts/` (#reynggre): the page
 * id with every run of characters other than letters and digits (any script),
 * `_` and `-` as one `-`, NFC, at most 120 characters, then `-<ms>` and the
 * kind's extension. Never empty and never a Windows device name.
 */
export function conflictBackupName(id: PageId, kind: PageKind, ms: number): string {
  const extension = kind === "page" ? ".md" : idExtension(kind);
  const stem = extension && id.toLowerCase().endsWith(extension) ? id.slice(0, -extension.length) : id;
  let safe = stem.normalize("NFC").replace(/[^\p{L}\p{N}_-]+/gu, "-");
  safe = Array.from(safe).slice(0, 120).join("").replace(/^-+|-+$/g, "");
  if (!safe || WINDOWS_RESERVED.test(safe)) safe = `page-${safe}`.replace(/-+$/, "");
  return `${safe}-${ms}${extension}`;
}

/** The kind a vault file is, by its extension. */
function kindOfFile(path: string): PageKind {
  return isBoardId(path) ? "whiteboard" : isBaseId(path) ? "base" : "page";
}

/** Files that are tree items: pages, boards and bases. */
const ITEM_FILE = /\.(md|canvas|base)$/i;

/**
 * The name used for collisions across kinds (D20 + v1.7 + D34): a page "Map",
 * a board "Map.canvas" and a base "Map.base" compete for the same title.
 */
function collisionKey(id: string): string {
  const lower = id.toLowerCase();
  if (lower.endsWith(BOARD_EXTENSION)) return lower.slice(0, -BOARD_EXTENSION.length);
  return lower.endsWith(BASE_EXTENSION) ? lower.slice(0, -BASE_EXTENSION.length) : lower;
}

/** A base's file name without folder and `.base`: `Projects/Tasks.base` → `Tasks`. */
function baseStem(id: PageId): string {
  return (id.split("/").pop() ?? id).slice(0, -BASE_EXTENSION.length);
}

/** A board's file name without folder and `.canvas`: `Projects/Map.canvas` → `Map`. */
function boardStem(id: PageId): string {
  return (id.split("/").pop() ?? id).slice(0, -BOARD_EXTENSION.length);
}

/**
 * #phvu6zt9: a board's display title lives in `gumply.title` when the file
 * name can't hold it ("Roadmap: Q3?" in `Roadmap Q3.canvas`, or "Map" in
 * `Map 2.canvas`). The key is server-owned: set here on every write and
 * removed when the file name says it all.
 */
function withBoardTitle(board: CanvasBoard, title: string, stem: string): CanvasBoard {
  const data = board.gumply && typeof board.gumply === "object" ? { ...board.gumply } : {};
  if (title === stem) delete data.title;
  else data.title = title;
  const next: CanvasBoard = { ...board };
  if (Object.keys(data).length === 0) delete next.gumply;
  else next.gumply = data;
  return next;
}

/**
 * The title to show: `gumply.title` while it still belongs to this file name
 * (it sanitises to the stem, a D20 ` 2` suffix allowed), else the stem. After a
 * rename in Obsidian the old key no longer matches and the new name wins.
 */
function boardDisplayTitle(board: CanvasBoard, stem: string): string {
  const stored = board.gumply && typeof board.gumply.title === "string" ? board.gumply.title.trim() : "";
  if (stored && matchesTitleSegment(stem, pageSegment(stored))) return stored;
  return stem || "Untitled";
}

/** How many entries `parseCanvas` would drop from this file (0 when unsure). */
function droppedCanvasEntries(source: string, board: CanvasBoard): number {
  try {
    const raw = JSON.parse(source) as { nodes?: unknown; edges?: unknown };
    const nodes = Array.isArray(raw.nodes) ? raw.nodes.length : 0;
    const edges = Array.isArray(raw.edges) ? raw.edges.length : 0;
    return Math.max(0, nodes - board.nodes.length) + Math.max(0, edges - board.edges.length);
  } catch {
    return 0;
  }
}

/** `segment` is `title` or `title N` (a duplicate suffix), ignoring case. */
function matchesTitleSegment(segment: string, title: string): boolean {
  const a = segment.toLowerCase();
  const b = title.toLowerCase();
  if (a === b) return true;
  if (!a.startsWith(`${b} `)) return false;
  return /^[2-9]\d*$|^1\d+$/.test(a.slice(b.length + 1));
}

/**
 * A file's version string from its mtime (#d5e4mawv). One rule everywhere:
 * `new Date(ms)` truncates the sub-millisecond part, while Node's
 * `stats.mtime` rounds it, so mixing the two made our own write look like an
 * outside change whenever the fraction was ≥ 0.5 ms.
 */
/**
 * A note body as the index keeps it: what `parseFrontmatter` gives on read
 * (LF, no final newline or trailing blank lines), so `content` reads the same
 * whether it was just written or read from disk (#5fv7c25w). The file keeps
 * its own ending; this is only the cached body.
 */
function noteBody(content: string): string {
  return content.replace(/\r\n/g, "\n").replace(/\s+$/, "");
}

/**
 * A file's text and its stat, **from the same open file** (D22). Reading the
 * path and then stat-ing it can pair the old text with the new mtime when
 * another program atomically replaces the file in between; the conflict check
 * (disk mtime vs the record's) would then pass, and the next save would erase
 * that program's write (a lost update). An open handle keeps the inode, so
 * the text and the mtime always belong together; a replace after this is a
 * real mtime change, which the check catches.
 */
async function readConsistent(absolute: string): Promise<{ raw: string; stats: import("node:fs").Stats }> {
  const handle = await open(absolute, "r");
  try {
    const stats = await handle.stat();
    const raw = await handle.readFile("utf8");
    return { raw, stats };
  } finally {
    await handle.close();
  }
}

/**
 * The stat to keep for a file the store has just renamed into place (#a76d3php,
 * #2m8y7bwf). `temp` is the temp file's stat, taken before the rename, so it is
 * always ours; `written` is exactly the bytes we wrote.
 *
 * Prefer the path's stat after the rename when the path still holds our file:
 * on some filesystems (SMB/NFS shares, cloud-sync folders, FAT/exFAT with 2 s
 * mtimes) a rename can change the reported mtime, and keeping the temp's would
 * make every next save a false "changed on disk" 409. "Our file" is decided by
 * its bytes, read from the same open handle as its stat, never by its file ID:
 * FAT/exFAT can give a renamed file a new ID, and a same-size in-place rewrite
 * by another program keeps the ID and the size.
 *
 * - The bytes equal what we wrote: it is ours, whatever the ID says; use its stat.
 * - Anything else keeps the temp's stat, so the next conditional save sees the
 *   change instead of erasing it: other bytes (another program replaced or
 *   rewrote it), a file rewritten *while* we read it (mixed bytes never equal
 *   ours: the safe direction), or any error.
 *
 * The cost is one read of a file we just wrote (from the page cache), skipped
 * when the size already differs.
 */
async function statAfterRename(path: string, temp: import("node:fs").Stats, written: string | Buffer): Promise<import("node:fs").Stats> {
  const expected = typeof written === "string" ? Buffer.from(written, "utf8") : written;
  let handle: import("node:fs/promises").FileHandle | null = null;
  try {
    handle = await open(path, "r");
    const now = await handle.stat();
    if (now.size !== expected.length) return temp;
    const bytes = await handle.readFile();
    return bytes.equals(expected) ? now : temp;
  } catch {
    return temp;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** #2wjvk3br: a file's exact bytes, for "only the stat moved" (never the record's parsed fields). */
/** What a sync write left at a path: a file is told by its bytes when small, else by its size, time and inode. */
type DiskState = { kind: "none" } | { kind: "dir" } | { kind: "file"; size: number; mtimeMs: number; ino: number; hash?: string };
interface SyncEcho { until: number; left: "writing" | DiskState }

/** Files up to this size are compared by their bytes; pages always are. */
const ECHO_HASH_BYTES = 4 * 1024 * 1024;

async function diskState(path: string): Promise<DiskState> {
  const facts = await stat(path).catch(() => null);
  if (!facts) return { kind: "none" };
  if (facts.isDirectory()) return { kind: "dir" };
  const base = { kind: "file" as const, size: facts.size, mtimeMs: facts.mtimeMs, ino: facts.ino };
  if (facts.size > ECHO_HASH_BYTES) return base;
  const bytes = await readFile(path).catch(() => null);
  return bytes ? { ...base, hash: bytesHash(bytes) } : base;
}

/** #h6htdqkr: `diskState` read in one step, so no sync write can begin between reading and judging. */
function diskStateNow(path: string): DiskState {
  let facts;
  try {
    facts = statSync(path);
  } catch {
    return { kind: "none" };
  }
  if (facts.isDirectory()) return { kind: "dir" };
  const base = { kind: "file" as const, size: facts.size, mtimeMs: facts.mtimeMs, ino: facts.ino };
  if (facts.size > ECHO_HASH_BYTES) return base;
  try {
    return { ...base, hash: bytesHash(readFileSync(path)) };
  } catch {
    return base;
  }
}

function sameDiskState(now: DiskState, left: DiskState): boolean {
  if (now.kind !== "file" || left.kind !== "file") return now.kind === left.kind;
  // The same bytes are the same file, however they were written again.
  if (now.hash !== undefined && left.hash !== undefined) return now.hash === left.hash;
  return now.size === left.size && now.mtimeMs === left.mtimeMs && now.ino === left.ino;
}

function bytesHash(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("base64");
}

/** E9b: the same hash as `bytesHash`, streamed, so a large file is never held in memory. */
async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("base64");
}

/** D41 + N1 (#kw8th869): the kinds that have version history, and each one's file extension there. */
function hasHistory(kind: PageKind): boolean {
  return kind === "page" || kind === "whiteboard" || kind === "base";
}

function historyExt(kind: PageKind): "md" | "canvas" | "base" {
  return kind === "whiteboard" ? "canvas" : kind === "base" ? "base" : "md";
}

/**
 * #bajn9rna: a file the user or another tool made read-only is never replaced.
 * (On Unix the atomic temp + rename needs only a writable folder, so without
 * this check a save replaced it and dropped its mode.) A file that doesn't
 * exist yet is fine.
 */
async function assertWritable(file: string): Promise<void> {
  try {
    await access(file, fsConstants.W_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") throw readOnly("This file is read-only on disk. Make it writable to save; your text is kept.");
  }
}

function mtimeVersion(mtimeMs: number): string {
  return new Date(Math.floor(mtimeMs)).toISOString();
}

/**
 * #y5k39njn: a version strictly after `version` (1 ms later). A page's version
 * is the newer of its `updated:` and its file time, so an outside edit that
 * keeps the frontmatter with an older or equal file time (a sync tool keeping
 * another device's mtime, a lagging clock, FAT's 2 s times) would keep the
 * version: a save from before it would then pass the check and overwrite it.
 */
function laterVersion(version: string): string {
  const at = Date.parse(version);
  return Number.isNaN(at) ? new Date().toISOString() : new Date(at + 1).toISOString();
}

/**
 * The version of a note Gumply just wrote with an `updated:` key: the same rule
 * as reading it back (`readRecord`), the newer of that key and the file time.
 * The file time is usually a millisecond or more after the `updated:` written
 * into it, so taking the key alone gave a version that a later read (a server
 * restart, another process) didn't match: the open editor's next save was a
 * false "changed on disk" (#2xx3uae4).
 */
function writtenVersion(frontmatterUpdated: string, mtimeMs: number): string {
  const mtime = mtimeVersion(mtimeMs);
  return frontmatterUpdated > mtime ? frontmatterUpdated : mtime;
}

/**
 * Does a save's `expectedUpdated` match the file as it is? The current
 * version, or — for the editor that made our last write, while the file is
 * still exactly that write — the version that write replaced.
 */
function versionMatches(
  record: { updated: string; ownWrite?: { version: string; replaced: string; writer: string }; sameBytes?: { from: string[]; now: string } },
  expected: string | undefined,
  writer: string | undefined,
): boolean {
  if (expected === undefined || expected === record.updated) return true;
  // #2wjvk3br: a version from before a same-bytes rewrite or touch names exactly what's on disk.
  const same = record.sameBytes;
  if (same && same.now === record.updated && same.from.includes(expected)) return true;
  const own = record.ownWrite;
  return own !== undefined && writer !== undefined && own.writer === writer && own.version === record.updated && own.replaced === expected;
}

function toIso(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** #g95wkd9y: search results per page by default, and at most. */
export const SEARCH_LIMIT = 50;
export const SEARCH_LIMIT_MAX = 200;

export interface SearchOptions {
  limit?: number;
  /** From the previous page's `nextCursor`. */
  cursor?: string;
  /** Only these kinds (the MCP tool's `kind`); filtered before the page is cut. */
  kinds?: ReadonlyArray<NonNullable<PageMeta["kind"]>>;
}

/** One page of ranked search results; `nextCursor` when more follow. */
export interface SearchPage {
  items: SearchResult[];
  nextCursor?: string;
}

function metaOf(record: PageRecord, childCount: number): PageMeta {
  const meta: PageMeta = {
    id: record.id,
    kind: record.kind,
    title: record.title,
    tags: [...record.tags],
    parentId: record.parentId,
    childCount,
    created: record.created,
    updated: record.updated,
  };
  if (record.icon) meta.icon = record.icon;
  return meta;
}

/** Two files hold the same bytes (missing files never do). */
async function sameBytes(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([readFile(a).catch(() => null), readFile(b).catch(() => null)]);
  return left !== null && right !== null && left.equals(right);
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1 && count < 100) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * #bfy92cu6 (from #zy9dqwwz): move one file to `to` only if nothing is there, never replacing a file another
 * app made at that name since we checked (`rename` would). `link` fails with EEXIST atomically; then the source
 * goes. Throws an error with code EEXIST when the name is taken.
 *
 * Where hard links aren't available (FAT/exFAT USB vaults, some network or FUSE mounts; which errno Windows
 * reports there isn't documented, so any `link` error but EEXIST and ENOENT), the file is copied with
 * COPYFILE_EXCL, itself no-replace, its times kept, and then the source goes (@lead).
 *
 * #e3mwuspu (@lead): when the name is "taken" by the **same file** (same inode and device: a case-only or
 * NFC/NFD-only rename on a file system that folds them, macOS, Windows), it's a rename of that file, not a clash.
 */
export async function moveFileNoReplace(from: string, to: string): Promise<void> {
  try {
    await link(from, to);
  } catch (error) {
    const code = (error as { code?: string }).code ?? "";
    if (code === "EEXIST" && (await sameFile(from, to))) {
      await moveOntoSameFile(from, to);
      return;
    }
    if (code === "EEXIST" || code === "ENOENT") throw error;
    const info = await stat(from);
    try {
      await copyFile(from, to, fsConstants.COPYFILE_EXCL);
    } catch (copyError) {
      if (isEexist(copyError) && (await sameFile(from, to))) {
        await moveOntoSameFile(from, to);
        return;
      }
      throw copyError;
    }
    await utimes(to, info.atime, info.mtime).catch(() => undefined);
  }
  try {
    await unlink(from);
  } catch (error) {
    // The source can't go (a lock, a read-only Trash folder): the new name goes again, so the file is never in
    // two places (@opus-editor).
    await unlink(to).catch(() => undefined);
    throw error;
  }
}

/** Whether two paths name one file (same inode and device), e.g. `note.md` and `Note.md` on macOS. */
async function sameFile(a: string, b: string): Promise<boolean> {
  // 64-bit file ids (NTFS/ReFS) compared exactly; some FUSE and network mounts report 0 for every file (@opus-editor).
  const [x, y] = await Promise.all([stat(a, { bigint: true }).catch(() => null), stat(b, { bigint: true }).catch(() => null)]);
  return x !== null && y !== null && x.ino !== 0n && x.ino === y.ino && x.dev === y.dev;
}

/**
 * Whether taking a page's folder from `oldDir` to `newDir` would land on a **different** folder that already exists.
 * A rename of a dir onto an empty dir succeeds silently on Linux, so this must be checked before moving. When the two
 * paths name one directory (a case-only `Plan` → `plan` rename on a case-insensitive file system, `sameFile`), it is
 * the same folder, not a clash.
 */
export async function folderTargetTaken(oldDir: string, newDir: string): Promise<boolean> {
  return (await pathExists(newDir)) && !(await sameFile(oldDir, newDir));
}

/**
 * `from` and `to` are one file (`sameFile`). Either the file system folds the two names into one entry (a case-only
 * or NFC/NFD-only rename on APFS or NTFS): then it's a rename of that entry. Or they're two directory entries,
 * hard links to one file (a crash between `link` and `unlink` leaves that): then `rename` would do nothing, so the
 * extra name goes and the file is in one place (@opus-editor). Told apart by the directory listings: two entries
 * means each name is listed as written.
 */
async function moveOntoSameFile(from: string, to: string): Promise<void> {
  if (from === to) return;
  const listed = async (path: string) => (await readdir(dirname(path)).catch(() => [] as string[])).includes(basename(path));
  if ((await listed(from)) && (await listed(to))) {
    await unlink(from);
    return;
  }
  await rename(from, to);
}

const isEexist = (error: unknown) => (error as { code?: string } | null)?.code === "EEXIST";

/** #e3mwuspu: a page's (or board's, base's) own file to its new path on a rename or move, never over another file. */
async function movePageFile(from: string, to: string): Promise<void> {
  await moveFileNoReplace(from, to);
}

/**
 * Markdown vault with an in-memory page + link index (D2/D4).
 *
 * All mutations go through a promise queue so concurrent requests cannot
 * interleave file writes. The index is rebuilt on start (scan) and kept in
 * sync on every create/update/delete/move.
 */
/**
 * The store's page index. `generation` moves only when the set of files
 * changes (a new id, a removed one, or a record now at another path), never
 * for a content update, so what is derived from file names alone (the
 * conflict-copy map, D43) is computed once per generation (#3jkf2gf6).
 */
class PageIndex extends Map<PageId, PageRecord> {
  generation = 0;

  override set(id: PageId, record: PageRecord): this {
    const previous = super.get(id);
    if (!previous || previous.filePath !== record.filePath) this.generation = (this.generation ?? 0) + 1;
    return super.set(id, record);
  }

  override delete(id: PageId): boolean {
    const removed = super.delete(id);
    if (removed) this.generation += 1;
    return removed;
  }

  override clear(): void {
    if (this.size > 0) this.generation += 1;
    super.clear();
  }
}

export class VaultStore {
  readonly root: string;
  /** E9b test hook: old bytes read by the write-from-file path (must stay 0 for attachments). */
  syncReadOldBytes = 0;

  private readonly pages = new PageIndex();
  /** plan/sync §13.3 U6: attachment-copy count for the pages header, cached per file index. */
  private conflictAttachmentCountCache: { epoch: number; count: number } | null = null;

  /** The conflict-copy map of one `pages.generation` (D43). */
  private conflictCache: { generation: number; names: ReadonlyMap<PageId, { of: PageId | null; name: ConflictCopyName }>; copies: ReadonlySet<PageId> } | null = null;
  /**
   * #8k4ssrkb: every linkable non-page file (images, PDFs… outside dot
   * folders, root `attachments/` included), for Obsidian-style `![[x.png]]`
   * links. Rebuilt from the names each scan already reads (no stat per file).
   */
  private linkIndex = new LinkFileIndex([]);
  /**
   * Goes up whenever the set of linkable files changes: a rescan found
   * other files, or the app saved one (#jxww67d9). `GET /pages` sends it, so
   * an open page asks again about links that had no file.
   */
  private fileIndexEpoch = 0;
  /**
   * #6iqdzmnp: moves on any existing page's content, tag or cover edit (an app
   * save or a watcher change), not only when the set of files changes, so the
   * gallery's version and list follow those edits.
   */
  private pageRevision = 0;
  /** D33: plain folders (no `<Folder>.md`); never link targets or graph nodes. */
  private folders = new Map<PageId, FolderRecord>();
  private readonly edgesBySource = new Map<PageId, LinkEdge[]>();
  /**
   * #twbqsbhp: a refresh that moved link targets (a page added, removed or renamed outside, a new
   * linkable file) marks the links stale instead of rebuilding them at once; the next read of
   * them (`linkEdges`) rebuilds them all, as `reindexAll()`. A sync download of N new pages was N
   * full rebuilds (O(N²)); now it is one, when the links are next asked for.
   */
  private linksStale = false;
  private writeQueue: Promise<unknown> = Promise.resolve();
  /** Old id -> new id after a rename, for stale URLs/tabs in this session. */
  private readonly redirects = new Map<PageId, PageId>();
  /**
   * #rf6fcmj9: files this store renamed or moved since a sync round last took them (old → new
   * vault-relative path, chains joined). Memory only: lost on a restart, a round then pairs as before.
   */
  private readonly storeMoves = new Map<string, string>();
  /** #bbh3n5p7: while a store operation runs, the pages its link pass left as they were (see `collectNotRewritten`). */
  private notRewritten: PageId[] | null = null;
  /** #zsk48sie: pages that vanished from disk unpaired (with the file identity they had), by id. */
  private readonly vanished = new Map<PageId, { record: PageRecord; inode: string | undefined; at: number }>();
  /** #zsk48sie: pages that appeared on disk unpaired, by id, and when. */
  private readonly appeared = new Map<PageId, number>();
  /**
   * One non-recursive watcher per vault directory (#3ugdxhzu). Node 20/22's
   * recursive watch on Linux follows file inodes and loses a file once it is
   * replaced atomically (every app save); a directory watch sees the rename
   * into the directory on every Node version and platform.
   */
  private readonly directoryWatchers = new Map<string, FSWatcher>();
  /**
   * #zh87z4pf: the directory each watcher was made for (its inode). A watch follows the directory, not
   * its path: a folder moved away (the Trash, a sync tool, git) and made again at the same path keeps
   * the old watcher, which then watches the moved one. A path whose directory changed is watched anew.
   */
  private readonly watchedInodes = new Map<string, string>();
  private watching = false;
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * spec/sync-conflicts §8 (D43): when the first event of the pending rescan
   * came, so a long burst still refreshes at least every `RESCAN_MAX_WAIT_MS`.
   */
  private watchFirstEventAt: number | null = null;
  /** Recent watcher event times, for the "Syncing changes…" state (§8). */
  private watchEventTimes: number[] = [];
  /** The check after a burst (#35q6kt6e), armed while "Syncing" is on. */
  private burstCheckTimer: ReturnType<typeof setTimeout> | null = null;
  /** Test hook: arm the burst check even with no directory watchers. */
  private burstCheckWithoutWatchers = false;
  /** Ids the last refresh added, changed or removed (the burst check reports them). */
  private lastRefreshChanges: PageId[] = [];
  private syncingUntil = 0;
  private readonly syncBurstEvents: number;
  /**
   * #im3em6tq: paths Gumply itself just wrote or moved (absolute → until when).
   * Their watcher events still queue a re-read, but never count toward
   * "Syncing changes…": a rename's 2,000 link rewrites are ours, not a sync.
   */
  private ownPaths = new Map<string, number>();
  /**
   * #xgnvipyd: while a title rename's own queued task runs, `rewriteLinksTo`
   * captures its link rewrite here instead of running it; `renameInBatches`
   * then runs it in batches, letting other saves through.
   */
  private deferRewrites = false;
  private deferredRewrite: RenameRewrite | null = null;
  /**
   * #ber4hvce: a rename moved the page's folder (`P/` → `Q/`) while rewrites were deferred: the pass
   * over links into it (#ekp8ns58) joins the rename's batches instead of running all at once.
   */
  private deferredFolder: { from: PageId; to: PageId } | null = null;
  /** D47: this installation's id (app data, never the vault); a recent journal entry is only resumed by its own. */
  private readonly instance: InstanceId;
  private readonly renameJournal: RenameJournal;
  /** D47: renames a crash left unfinished, resumed after the start (tests await it). */
  renamesResumed: Promise<void> = Promise.resolve();
  /**
   * N10 (#5pgmziyc): what a rename's rewrite did to each page (its body before and after, and the
   * versions), for RENAME_MERGE_WINDOW_MS: a Keep mine from an editor that started before it gets
   * the rename's link changes on the lines it didn't touch.
   */
  private renameRewrites = new Map<PageId, Array<{ before: string; after: string; versionBefore: string; versionAfter: string; at: number; title: string }>>();

  /** N9-1: renames whose batches are running (their `touched` sets are filled). */
  private activeRenameJobs = new Set<RenameRewrite>();
  /** N9-1: inside a rename's own rewrite (its writes aren't "touched" by someone else). */
  private inRenameRewrite = 0;
  /** #xgnvipyd: a page being renamed (its old and new ids) → when the rename, batches included, ends. */
  private renamesRunning = new Map<PageId, Promise<void>>();
  /** Test hooks (#xgnvipyd): rename batches run so far, and a callback after each one. */
  renameBatchesRun = 0;
  afterRenameBatch: (() => Promise<void>) | null = null;
  /** #bg7c9bzk: the last `created:` time a new page got (ms), so they increase. */
  private lastCreatedMs = 0;
  /**
   * #xgnvipyd: while a rename's batches run, the linking pages still say
   * `[[Old]]`. Link resolution treats the old title and id as the renamed page
   * meanwhile (key: the new id), so backlinks, the graph and a click on
   * `[[Old]]` never see a broken link; cleared before the final reindex.
   *
   * Invariant: every `set` or `delete` here must be followed by `reindexAll()`
   * (the deferred set in `rewriteLinksTo` by its rename's own reindex).
   * `indexInSlices()` captures `linkMetas()`, which includes these aliases, once
   * per generation, and only a `reindexAll()` bumps `indexGeneration`. A change
   * without one leaves a running background index resolving against stale aliases.
   */
  private renameAliases = new Map<PageId, { fromId: PageId; fromTitle: string }>();
  /** Queued tasks that aren't rescans: a pending rescan waits for them (save priority, §8). */
  private pendingWrites = 0;
  /** Page to open once after first-run seeding (consumed by GET /pages). */
  private newVaultPage: PageId | null = null;

  /** v1.12 (D34): property types, shared with Obsidian when the vault has `.obsidian/`. */
  private readonly propertyTypes: PropertyTypesStore;
  /**
   * Version history (spec/version-history, D41): who this store writes for.
   * The app's server is "app"; the MCP process is "mcp" (its versions are
   * labelled as the AI app's, and it keeps no editing-session timer).
   */
  private readonly historySource: HistorySource;
  /** #h6pzsd34: recent renames and moves for the app's page-list poll (in memory, per server run). */
  private readonly movesFeed = new MovesFeed();
  /** B2: on-demand derived caches (browser engine); default eager warm-up. */
  private readonly lazyIndex: boolean;
  /** The reason the current queued operation's writes get in history (default "edit"). */
  private historyReason: HistoryReason | null = null;
  /** Per page: the editing session's end (10 min without an app save). */
  private readonly sessionTimers = new Map<PageId, ReturnType<typeof setTimeout>>();
  /**
   * #yikrbg7h: the last bytes Gumply wrote to each page or board since its
   * last version, byte-exact. An outside change or delete saves them first
   * (`app` / `session`), so "the version before Obsidian changed it" is the
   * user's last save, not the one before it.
   */
  private readonly sessionBytes = new Map<PageId, Buffer>();
  /** Their total size, capped: past it the oldest are saved as versions early. */
  private sessionBytesTotal = 0;
  private readonly sessionBytesCap: number;
  private pruneTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * #g95wkd9y: the record last read from each file (absolute path), reused by
   * a refresh while the file's `statKey` is unchanged: a 10,000-note rescan
   * is then a directory walk plus stats, not 10,000 reads and parses.
   */
  private readCache = new Map<string, ReadCacheEntry>();
  /**
   * #twbqsbhp: every folder the last walk listed (vault-relative, `/`), whether a plain folder or
   * a page's sub-page folder. A new page in one of them can be added without walking again
   * (`newPageId`); a folder only a later write made isn't here, so that write walks.
   */
  private scannedDirs = new Set<string>();
  /**
   * #rwgtaffe: the racy window (RACY_STAT_MS; the `racyStatMs` option). Only tests that count the cache's
   * steady-state reuse right after writing their files pass 0; the rule itself is tested in outside-edit-coarse-ctime.
   */
  private readonly racyStatMs: number;
  /** #93p4x8pk: ECHO_QUIET_MS and ECHO_MAX_WAIT_MS unless a test sets them (#agr5un7e). */
  private readonly echoQuietMs: number;
  private readonly echoMaxWaitMs: number;
  /** Files the watcher reported since the last refresh (absolute paths). */
  private readonly pendingPaths = new Set<string>();
  /** The watcher saw something a path list can't describe (a directory, an unknown name, an error). */
  private pendingFull = false;
  /** #g95wkd9y: the background index after a cold open. */
  private indexingNow = false;
  /** Set by `stopWatching` (the server closing): background warming stops. */
  private stopped = false;
  private indexDone: Promise<void> = Promise.resolve();
  /** The background cache warm-up after the index (tests await it). */
  warmed: Promise<void> = Promise.resolve();
  /** Test hook: runs (and may wait) right before the background index. */
  private beforeIndex: (() => Promise<void>) | undefined;
  /** #rz3iukrp: the background index's slice length (tests set 0: one page per slice). */
  private indexSliceMs = INDEX_SLICE_MS;
  /**
   * #rz3iukrp: bumped by every full `reindexAll()`. A full reindex is complete
   * against the page list of its moment, so a sliced index still running
   * stops when it sees a newer one (its snapshot of the page list may be stale).
   * #6pyunynv: also by a batched rename's partial update (`reindexAfterRename`),
   * which is complete too: it only runs when no sliced index is running (else
   * that rename does a full rebuild), on an index that was complete before it.
   */
  private indexGeneration = 0;
  /** Files a scan reads at once (#g95wkd9y); tests set 1 for a sequential baseline. */
  private scanConcurrency = SCAN_CONCURRENCY;
  /** Files that couldn't be read, already logged once (#35q6kt6e); cleared when one reads again. */
  private readonly unreadableLogged = new Set<string>();
  /** Watcher rescans that failed in a row (reset by one that succeeds). */
  private rescanFailures = 0;
  /** Parsed properties per file, valid while the file's mtime is unchanged. */
  /**
   * #dqdwz9qw: also keyed by the record it was read for. The file time alone can't tell an outside write
   * that keeps it, and a read that started before such a write finishes after the refresh re-read the file:
   * its late entry belongs to the old record, so the new one never takes it.
   */
  private readonly rawPropertyCache = new Map<string, { mtimeMs: number; raw: RawProperty[]; of: PageRecord }>();
  /**
   * #kguq5bc5: each page's frontmatter YAML as the scan read it (path → its
   * mtime then), so its properties are parsed without reading the file again;
   * each entry is dropped once parsed (by a request or the warm-up).
   */
  private readonly scanYaml = new Map<string, { mtimeMs: number; yaml: string | null }>();
  /** Test counter (#kguq5bc5): files read to get a page's properties. */
  propertyFileReads = 0;
  /** Test counter (N11): kept frontmatter YAML blocks parsed for properties. */
  propertyYamlParses = 0;

  constructor(
    root: string,
    options: {
      historySource?: HistorySource;
      sessionBytesCap?: number;
      instanceId?: string | InstanceId;
      racyStatMs?: number;
      syncBurstEvents?: number;
      /**
       * #agr5un7e, tests only: how long a path a sync write left waits for quiet, and at most, before
       * its events are judged. A test that must not depend on how fast a loaded machine writes sets
       * these long and judges the waiting events itself.
       */
      echoQuiet?: { quietMs: number; maxWaitMs: number };
      /**
       * B2: build the derived search/mention caches on demand instead of
       * warming every page at boot, and cache nothing per page for search. The
       * browser engine sets this to keep a 10k vault's index off the heap;
       * desktop and the server keep the eager warm-up (default).
       */
      lazyIndex?: boolean;
    } = {},
  ) {
    this.root = resolve(root);
    const instance = options.instanceId ?? "local";
    this.instance = typeof instance === "string" ? fixedInstanceId(instance) : instance;
    this.renameJournal = new RenameJournal(this.root);
    this.propertyTypes = new PropertyTypesStore(this.root);
    this.historySource = options.historySource ?? "app";
    this.lazyIndex = options.lazyIndex === true;
    this.sessionBytesCap = options.sessionBytesCap ?? SESSION_BYTES_CAP;
    this.racyStatMs = options.racyStatMs ?? RACY_STAT_MS;
    this.syncBurstEvents = options.syncBurstEvents ?? SYNC_BURST_EVENTS;
    this.echoQuietMs = options.echoQuiet?.quietMs ?? ECHO_QUIET_MS;
    this.echoMaxWaitMs = options.echoQuiet?.maxWaitMs ?? ECHO_MAX_WAIT_MS;
  }

  /**
   * Read the vault and index it. With `background` (#g95wkd9y, the server's
   * start), it returns once every file is read (the tree, titles, a page's
   * text) and the link index is built right after, in one synchronous pass
   * over the records as they are then (saves and outside edits before it
   * compute their own links; it recomputes them all, so nothing is lost or
   * read against a stale index). `indexing` is true until it's done, and
   * whatever reads links (`graph`, `backlinks`, base views) awaits
   * `whenIndexed()`. After it, the mention and search caches warm in the
   * background, so the first mentions or search request isn't the slow one.
   */
  async init(options: { background?: boolean } = {}): Promise<void> {
    await mkdir(this.root, { recursive: true });
    if (options.background) {
      await this.readAll();
      this.indexingNow = true;
      // Not in the store's queue: a page read (its properties go through the
      // queue) must not wait for the index. #rz3iukrp: it runs in short slices
      // over the records as they are at each slice, yielding in between, so
      // requests are answered meanwhile (see `indexInSlices`).
      // Scheduled after `init` returns, so the server starts answering first.
      this.indexDone = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
        try {
          await this.beforeIndex?.();
          await this.indexInSlices();
        } catch (error) {
          // Never stuck: logged, and links are recomputed by the next change.
          console.error("[gumply] indexing the vault's links failed:", error);
        } finally {
          this.indexingNow = false;
        }
      });
      // After the index, never part of it: links don't wait for the warm-up.
      // B2 lazy mode skips the eager warm-up: derived text is built on demand.
      this.warmed = this.lazyIndex ? Promise.resolve() : this.indexDone.then(() => this.warmCaches());
      this.renamesResumed = this.indexDone.then(() => this.resumePendingRenames());
    } else {
      await this.rebuild();
      this.renamesResumed = this.resumePendingRenames();
    }
    // #e9hs2zgq: our own temp files a crash left behind, once a day old. In the
    // background (never delays opening the vault); tests await `tempSweep`.
    this.tempSweep = sweepTempFiles(this.root).catch(() => []);
  }

  /** The startup sweep of Gumply's own leftover temp files (#e9hs2zgq). */
  tempSweep: Promise<string[]> = Promise.resolve([]);

  /** Start watching the vault for external create/change/delete events. */
  startWatching(): void {
    if (this.watching) return;
    this.watching = true;
    this.stopped = false;
    // Synchronous, so edits made right after start are already seen.
    this.syncDirectoryWatchers();
    // The app that watches the vault also keeps its history in budget (§2.5).
    this.schedulePrune();
  }

  /** Stop the vault watcher (used by tests and shutdown). */
  stopWatching(): void {
    this.watching = false;
    this.stopped = true;
    if (this.watchTimer !== null) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    if (this.burstCheckTimer !== null) {
      clearTimeout(this.burstCheckTimer);
      this.burstCheckTimer = null;
    }
    for (const watcher of this.directoryWatchers.values()) watcher.close();
    this.directoryWatchers.clear();
    for (const check of this.echoChecks.values()) clearTimeout(check.timer);
    this.echoChecks.clear();
    this.watchedInodes.clear();
    if (this.pruneTimer) clearTimeout(this.pruneTimer);
    this.pruneTimer = null;
  }

  /** Every directory the index reads pages from (no dot dirs, attachments, node_modules). */
  private vaultDirectories(dir: string = this.root): string[] {
    const found = [dir];
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return found;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      // `attachments/` holds no pages, but its files are link targets (#8k4ssrkb).
      found.push(...this.vaultDirectories(join(dir, entry.name)));
    }
    return found;
  }

  /**
   * Watch new directories and stop watching removed ones. Returns how many
   * directories it started watching.
   */
  private syncDirectoryWatchers(): number {
    if (!this.watching) return 0;
    let added = 0;
    const wanted = new Set(this.vaultDirectories());
    // The directory's identity: its inode, and its birth time where the file system has one, since a
    // directory deleted and made again can get the same inode number back (@graph-dev's review; git does it).
    // Not ctime or mtime: they move whenever a file inside changes.
    const inodeOf = (dir: string): string | null => {
      try {
        const info = statSync(dir);
        return Number.isFinite(info.birthtimeMs) && info.birthtimeMs > 0 ? `${info.ino}:${info.birthtimeMs}` : `${info.ino}`;
      } catch {
        return null;
      }
    };
    for (const [dir, watcher] of this.directoryWatchers) {
      // #zh87z4pf: still wanted, and still the same directory (a folder made again at this path is another one).
      if (wanted.has(dir) && inodeOf(dir) === this.watchedInodes.get(dir)) continue;
      watcher.close();
      this.directoryWatchers.delete(dir);
      this.watchedInodes.delete(dir);
    }
    for (const dir of wanted) {
      if (this.directoryWatchers.has(dir)) continue;
      try {
        const ino = inodeOf(dir);
        const watcher = watch(dir, (_event, filename) => this.onWatchEvent(dir, filename));
        watcher.on("error", () => {
          watcher.close();
          // Only this watcher's entry: a newer one for the same path stays.
          if (this.directoryWatchers.get(dir) === watcher) {
            this.directoryWatchers.delete(dir);
            this.watchedInodes.delete(dir);
          }
          this.pendingFull = true;
          this.scheduleRescan();
        });
        this.directoryWatchers.set(dir, watcher);
        if (ino !== null) this.watchedInodes.set(dir, ino);
        added += 1;
      } catch {
        // Gone already (or no permission): the next rescan settles it.
      }
    }
    return added;
  }

  private onWatchEvent(dir: string, filename: string | Buffer | null): void {
    const name = filename === null ? "" : String(filename);
    // Unknown name (some platforms): rescan to be safe.
    if (name.length === 0) {
      this.pendingFull = true;
      return this.scheduleRescan();
    }
    if (name.startsWith(".") || name.endsWith(".tmp") || name === "node_modules") return;
    // A page/board changed: re-read that file (#g95wkd9y).
    if (ITEM_FILE.test(name)) this.pendingPaths.add(join(dir, name));
    // #8k4ssrkb: an attachment added, renamed or removed changes what links resolve to;
    // a folder appeared or went away. Both are settled by a full walk.
    else if (hasAttachmentExtension(name) || !name.includes(".") || this.directoryWatchers.has(join(dir, name)) || isDirectorySync(join(dir, name)))
      this.pendingFull = true;
    else return;
    this.scheduleRescan();
    // Our own writes and moves are re-read like any change, but aren't a sync.
    if (!this.isOwnWrite(join(dir, name))) this.noteWatchEvent();
    const path = join(dir, name);
    // #huc7dtwk: a sync write is told apart by what is on disk, so an edit made right after it counts.
    this.judgeWatchEvent(path);
    for (const listener of this.fileListeners) listener(join(dir, name));
  }

  /** Events waiting to be judged, by path: the timer and when the first of them came (performance.now). */
  private readonly echoChecks = new Map<string, { timer: ReturnType<typeof setTimeout>; first: number; path: string }>();

  /**
   * Tell the external listeners about an event at `path` unless it is a sync write's own. A path a
   * finished sync write left is judged once its events have stopped for ECHO_QUIET_MS (#93p4x8pk),
   * so a rewrite in progress is judged by the bytes it ends with; any other path at once. Events
   * that never stop are judged ECHO_MAX_WAIT_MS after the first of them, by what is there then.
   */
  private judgeWatchEvent(path: string): void {
    const key = resolve(path);
    const echo = this.syncOwnPaths.get(key);
    if (!echo || echo.left === "writing" || echo.until < Date.now()) return this.judge(path);
    const now = performance.now();
    const pending = this.echoChecks.get(key);
    if (pending) clearTimeout(pending.timer);
    const first = pending?.first ?? now;
    const timer = setTimeout(
      () => {
        this.echoChecks.delete(key);
        this.judge(path);
      },
      Math.max(0, Math.min(this.echoQuietMs, first + this.echoMaxWaitMs - now)),
    );
    timer.unref?.();
    this.echoChecks.set(key, { timer, first, path });
  }

  /**
   * Decide about an event at `path` now and tell the external listeners unless it is a sync write's
   * own. The decision is made at once, in one step (#h6htdqkr): no sync write can begin between
   * reading the disk and comparing it with the record of the write that was there.
   */
  private judge(path: string): void {
    if (this.stopped || this.isSyncEcho(path)) return;
    queueMicrotask(() => {
      if (!this.stopped) for (const listener of this.externalListeners) listener(path);
    });
  }

  /**
   * #h6htdqkr: a sync write is about to begin at `key`, so events still waiting there are judged now,
   * against the write that was there when they came and the disk before this one touches it. Judged
   * at their timer, the new write's record would take an outside edit made before it for its own echo.
   */
  private judgeWaitingNow(key: string): void {
    const waiting = this.echoChecks.get(key);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    this.echoChecks.delete(key);
    this.judge(waiting.path);
  }

  private readonly externalListeners = new Set<(path: string) => void>();
  private readonly fileListeners = new Set<(path: string) => void>();
  private readonly syncOwnPaths = new Map<string, SyncEcho>();

  /**
   * W2: watcher events for these exact paths may be this device's sync writes. Until the write is
   * done every event is; then only one that finds what the write left (#huc7dtwk, see `settleSyncWrite`).
   */
  private markSyncWrite(...paths: string[]): void {
    const until = Date.now() + OWN_WRITE_MS;
    for (const path of paths) {
      const key = resolve(path);
      this.judgeWaitingNow(key);
      this.syncOwnPaths.set(key, { until, left: "writing" });
    }
    if (this.syncOwnPaths.size > 10_000) {
      const now = Date.now();
      for (const [path, echo] of this.syncOwnPaths) if (echo.until < now) this.syncOwnPaths.delete(path);
    }
  }

  /**
   * #huc7dtwk: what a sync write left at these paths, read from disk once it is done. `wrote`: the
   * hash of the bytes it wrote; other bytes there already are an edit made in between, so they count.
   */
  private async settleSyncWrite(paths: string | string[], wrote?: string): Promise<void> {
    for (const path of (Array.isArray(paths) ? paths : [paths]).map((item) => resolve(item))) {
      const echo = this.syncOwnPaths.get(path);
      if (!echo || echo.left !== "writing") continue;
      const left = await diskState(path);
      // Another sync write to the same path may have begun meanwhile; it settles itself.
      if (this.syncOwnPaths.get(path) !== echo) continue;
      if (wrote !== undefined && left.kind === "file" && left.hash !== undefined && left.hash !== wrote) {
        this.syncOwnPaths.delete(path);
        for (const listener of this.externalListeners) listener(path);
        continue;
      }
      this.syncOwnPaths.set(path, { until: Date.now() + OWN_WRITE_MS, left });
    }
  }

  /**
   * Whether a watcher event at `path` is only a sync write's own: within its window, and nothing
   * changed since. Read at once (#h6htdqkr), so the record it compares with is the one of this moment.
   */
  private isSyncEcho(path: string): boolean {
    const key = resolve(path);
    const echo = this.syncOwnPaths.get(key);
    if (!echo || echo.until < Date.now()) return false;
    if (echo.left === "writing") return true;
    return sameDiskState(diskStateNow(key), echo.left);
  }

  /** W2: called for watcher activity that is not this store's own write. */
  onExternalActivity(listener: (path: string) => void): () => void {
    this.externalListeners.add(listener);
    return () => this.externalListeners.delete(listener);
  }

  /**
   * L-E3b: every watcher event, this store's own writes included. `readWithOwnHash` tells by
   * content whether the file holds our bytes, so no time window can hide a real outside write.
   */
  onFileActivity(listener: (path: string) => void): () => void {
    this.fileListeners.add(listener);
    return () => this.fileListeners.delete(listener);
  }

  /** #im3em6tq: note paths this store is about to write or move (see `ownPaths`). */
  private markOwnWrite(...paths: string[]): void {
    const until = Date.now() + OWN_WRITE_MS;
    for (const path of paths) this.ownPaths.set(resolve(path), until);
    if (this.ownPaths.size > 10_000) {
      const now = Date.now();
      for (const [path, end] of this.ownPaths) if (end < now) this.ownPaths.delete(path);
    }
  }

  private isOwnWrite(path: string, now = Date.now()): boolean {
    const until = this.ownPaths.get(resolve(path));
    if (until === undefined) return false;
    if (until >= now) return true;
    this.ownPaths.delete(resolve(path));
    return false;
  }

  /** §8: over `SYNC_BURST_EVENTS` events within `SYNC_WINDOW_MS`, the vault is "syncing" until it settles. */
  private noteWatchEvent(now = Date.now()): void {
    this.watchEventTimes.push(now);
    while (this.watchEventTimes.length > 0 && now - this.watchEventTimes[0]! > SYNC_WINDOW_MS) this.watchEventTimes.shift();
    if (this.watchEventTimes.length > this.syncBurstEvents) {
      this.syncingUntil = now + SYNC_WINDOW_MS;
      this.armBurstCheck();
    }
  }

  /**
   * #35q6kt6e: when a burst ends ("Syncing" turns off), one full stat walk
   * checks the watcher's work. Network shares and sync mounts can drop events;
   * anything this walk changes is a change the watcher missed, and it is
   * logged by path, so a gap shows up in logs and tests instead of staying
   * silent. It waits for the watcher's own pending rescans first, so it never
   * reports a change those were about to pick up.
   */
  private armBurstCheck(delay = Math.max(0, this.syncingUntil - Date.now()) + 50): void {
    if (!this.watching && !this.burstCheckWithoutWatchers) return;
    if (this.burstCheckTimer !== null) clearTimeout(this.burstCheckTimer);
    this.burstCheckTimer = setTimeout(() => {
      this.burstCheckTimer = null;
      void this.runBurstCheck().catch((error: unknown) => console.warn("[gumply] the check after a burst of outside changes failed:", error));
    }, delay);
    this.burstCheckTimer.unref?.();
  }

  private watcherBusy(): boolean {
    return this.watchTimer !== null || this.pendingFull || this.pendingPaths.size > 0;
  }

  private async runBurstCheck(): Promise<void> {
    if (this.syncing) return this.armBurstCheck();
    if (this.watcherBusy()) return this.armBurstCheck(RESCAN_QUIET_MS + 100);
    await this.enqueue(
      async () => {
        // Events that came in since: let their own rescan run first, then check again.
        if (this.watcherBusy() || this.syncing) {
          this.armBurstCheck(RESCAN_QUIET_MS + 100);
          return;
        }
        await this.refreshFromDisk({ kind: "all" });
        const missed = this.lastRefreshChanges;
        if (missed.length > 0) {
          const shown = missed.slice(0, 10).join(", ");
          console.warn(`[gumply] watcher missed ${missed.length} change${missed.length === 1 ? "" : "s"}: ${shown}${missed.length > 10 ? ", …" : ""}`);
        }
        if (this.syncDirectoryWatchers() > 0) {
          this.pendingFull = true;
          this.scheduleRescan();
        }
      },
      { rescan: true },
    );
  }

  /** Test hook: how many watcher events counted toward the sync burst (own writes are not). */
  get watchEventCount(): number {
    return this.watchEventTimes.length;
  }

  /** v1.29 (§8): another app (a sync tool) is changing many files right now. */
  get syncing(): boolean {
    return Date.now() < this.syncingUntil;
  }

  /** Re-read the vault and return whether the page index actually changed. */
  rescan(): Promise<boolean> {
    return this.enqueue(() => this.refreshFromDisk({ kind: "all" }));
  }

  /** What the watcher reported since the last refresh, as a scope (and cleared). */
  private takePendingScope(): RefreshScope {
    const full = this.pendingFull || this.pendingPaths.size === 0 || this.pendingPaths.size > MAX_REFRESH_PATHS;
    const scope: RefreshScope = full ? { kind: "all" } : { kind: "paths", paths: new Set(this.pendingPaths) };
    this.pendingFull = false;
    this.pendingPaths.clear();
    return scope;
  }

  private scheduleRescan(): void {
    const now = Date.now();
    if (this.watchTimer !== null) clearTimeout(this.watchTimer);
    else this.watchFirstEventAt = now;
    // A 120 ms quiet gap, but never more than RESCAN_MAX_WAIT_MS after the burst's first event (§8).
    const deadline = (this.watchFirstEventAt ?? now) + RESCAN_MAX_WAIT_MS;
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null;
      this.watchFirstEventAt = null;
      // #g95wkd9y: a rescan the watcher started must never end the process (an
      // unhandled rejection exits Node). A failure is logged, and a full rescan
      // tried again, at most RESCAN_RETRIES times in a row.
      this.runScheduledRescan().then(
        () => {
          this.rescanFailures = 0;
        },
        (error: unknown) => {
          this.rescanFailures += 1;
          console.warn(`[gumply] rescan after outside changes failed (${this.rescanFailures}):`, error);
          this.pendingFull = true;
          if (this.rescanFailures <= RESCAN_RETRIES) this.scheduleRescan();
        },
      );
    }, Math.max(0, Math.min(RESCAN_QUIET_MS, deadline - now)));
  }

  /**
   * §8 save priority: a rescan the watcher asked for joins the queue only once
   * no save (or other write) is waiting in it, so a pending rescan never
   * delays a save. It waits at most RESCAN_MAX_WAIT_MS, so steady typing
   * can't starve it.
   */
  private async runScheduledRescan(): Promise<boolean> {
    const giveUpAt = Date.now() + RESCAN_MAX_WAIT_MS;
    while (this.pendingWrites > 0 && Date.now() < giveUpAt) {
      await this.writeQueue;
      // Let a save that was just handed in reach the queue first.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    // #inrd797i: stopped while it waited (the watch timer had already fired): a stopped store starts no refresh.
    if (this.stopped) return false;
    return this.enqueue(
      async () => {
        // #g95wkd9y: the scope is taken when the job runs, so events that came in
        // while it waited for saves are part of it.
        const changed = await this.refreshFromDisk(this.takePendingScope());
        // Folders may have appeared or gone: keep one watcher per directory.
        // #35q6kt6e: a folder watched only now may have got files after this
        // refresh walked it and before its watcher existed (a repo created, a
        // folder a git checkout re-creates): those made no events. One more full
        // rescan picks them up; anything later makes events. It settles, since
        // the next sync finds no new folder.
        if (this.syncDirectoryWatchers() > 0) {
          this.pendingFull = true;
          this.scheduleRescan();
        }
        return changed;
      },
      { rescan: true },
    );
  }

  /**
   * Read every page and board (D25). Ids: pages are paths without `.md`,
   * boards keep `.canvas`. A page whose id would equal a board's (a file
   * `Map.canvas.md` next to `Map.canvas`) keeps its `.md` so both stay.
   */
  private async scanRecords(reread?: ReadonlySet<string>): Promise<{ pages: Map<PageId, PageRecord>; folders: Map<PageId, FolderRecord> }> {
    const next = new Map<PageId, PageRecord>();
    const nextCache = new Map<string, ReadCacheEntry>();
    const directories: DirectoryScan = new Map();
    const others: string[] = [];
    const unreadableDirs: string[] = [];
    const files = (await this.scan(this.root, directories, others, unreadableDirs)).map((absolute) => ({
      absolute,
      rel: relative(this.root, absolute).split(sep).join("/"),
    }));
    const boards = new Set(files.filter((file) => keepsExtension(file.rel)).map((file) => file.rel.toLowerCase()));
    // Ids in walk order (cheap, and the collision rules depend on it).
    const items: Array<{ absolute: string; id: PageId }> = [];
    for (const { absolute, rel } of files) {
      let id = keepsExtension(rel) ? rel : pathToPageId(rel);
      if (!keepsExtension(rel) && boards.has(id.toLowerCase())) id = rel;
      if (isValidPageId(id)) items.push({ absolute, id });
    }
    // #g95wkd9y: stat and read up to SCAN_CONCURRENCY files at once (10k files
    // one after another were most of a cold open); the outcomes are applied
    // below in walk order, so ids, the index order and every side effect are
    // exactly those of a sequential read.
    const outcomes = await mapBounded(items, this.scanConcurrency, async ({ absolute, id }): Promise<ScanOutcome> => {
      let stats;
      const statAtMs = Date.now();
      try {
        stats = await stat(absolute);
      } catch (error) {
        // #35q6kt6e: listed but can't be looked at now (a folder without search
        // permission): it keeps the record it had, logged once. Otherwise gone
        // since the listing.
        if (isPerFileError(error)) {
          this.noteUnreadable(absolute, error);
          return { kind: "keep" };
        }
        return { kind: "gone" };
      }
      const key = statKey(stats);
      const cached = this.readCache.get(absolute);
      // #g95wkd9y: an unchanged file keeps its record; a file the watcher named is always read.
      // #rwgtaffe: not an entry stat'ed too close to its ctime: the same key may hide a later same-size edit.
      if (cached && cached.key === key && cached.id === id && !cached.racy && !reread?.has(absolute)) return { kind: "cached", key, record: cached.record, racy: false };
      const racy = isRacy(stats, statAtMs, this.racyStatMs);
      const read = await this.readIfPresent(absolute, id);
      if (read === null) return { kind: "gone" }; // Deleted between the stat and the read.
      // #35q6kt6e: this one file can't be read right now (permissions, a lock
      // held by antivirus or a sync tool). It keeps the
      // record it had, if any, and isn't cached, so the next rescan tries it
      // again; the rest of the rescan goes on.
      if (read === UNREADABLE) return { kind: "keep" };
      return { kind: "read", key, record: read, racy };
    });
    items.forEach(({ absolute, id }, index) => {
      const outcome = outcomes[index]!;
      if (outcome.kind === "gone") return;
      if (outcome.kind === "keep") {
        const previous = this.pages.get(id);
        if (previous) next.set(id, previous);
        return;
      }
      if (outcome.kind === "read") this.refreshTags(outcome.record);
      nextCache.set(absolute, { key: outcome.key, id, record: outcome.record, racy: outcome.racy });
      next.set(id, outcome.record);
    });
    // #35q6kt6e: a folder that couldn't be listed keeps the pages and boards it
    // had (they aren't deleted, just out of reach), with their cached reads.
    if (unreadableDirs.length > 0) {
      const inside = (absolute: string) => unreadableDirs.some((dir) => absolute.startsWith(dir + sep));
      for (const [id, record] of this.pages) {
        if (next.has(id) || !inside(record.filePath)) continue;
        next.set(id, record);
        const cached = this.readCache.get(record.filePath);
        if (cached) nextCache.set(record.filePath, cached);
      }
    }
    this.readCache = nextCache;
    this.scannedDirs = new Set(directories.keys());
    const folders = VaultStore.foldersFrom(directories, next);
    VaultStore.assignParents(next, folders);
    const linkIndex = new LinkFileIndex([...others, ...(await this.attachmentFiles())]);
    if (!linkIndex.sameFiles(this.linkIndex)) this.fileIndexEpoch += 1;
    this.linkIndex = linkIndex;
    return { pages: next, folders };
  }

  /**
   * #g95wkd9y: the watcher named only files the index already has, and they
   * all still exist (edits, the usual case): re-read just those, without
   * walking the vault. Anything else (a new or deleted file, a name the
   * index doesn't know) returns null, and the caller walks.
   */
  private async rereadKnownFiles(paths: ReadonlySet<string>): Promise<{ pages: Map<PageId, PageRecord>; folders: Map<PageId, FolderRecord> } | null> {
    const reads: Array<{ absolute: string; id: PageId; key: string; racy: boolean; isNew: boolean }> = [];
    for (const absolute of paths) {
      const cached = this.readCache.get(absolute);
      const known = cached !== undefined && this.pages.has(cached.id);
      // #twbqsbhp: a new page where a walk would give it exactly this id and parent (a sync
      // download, one file after another: each walked the whole vault, N files cost N walks).
      const id = known ? cached.id : this.newPageId(absolute);
      if (id === null) return null;
      try {
        // The walk lists no symlink (and no folder named like a page).
        if (!known && !(await lstat(absolute)).isFile()) return null;
        const statAtMs = Date.now();
        const stats = await stat(absolute);
        reads.push({ absolute, id, key: statKey(stats), racy: isRacy(stats, statAtMs, this.racyStatMs), isNew: !known });
      } catch {
        return null; // Deleted: the walk settles ids, parents and folders.
      }
    }
    const next = new Map(this.pages);
    for (const { absolute, id, key, racy, isNew } of reads) {
      const record = await this.readIfPresent(absolute, id);
      if (record === null) return null; // Deleted after its stat: the walk settles it.
      // #35q6kt6e: unreadable right now: a known one keeps its record (already in `next`), and a
      // new one isn't added, as in a walk.
      if (record === UNREADABLE) continue;
      this.refreshTags(record);
      // A known file: the layout didn't change, so neither did the parent. A new page: its folder
      // is one the last walk listed and stays what it was (`newPageId`), so the walk's rule.
      record.parentId = isNew ? this.walkParentOf(id) : this.pages.get(id)!.parentId;
      next.set(id, record);
      this.readCache.set(absolute, { key, id, record, racy });
    }
    return { pages: next, folders: this.folders };
  }

  /**
   * #twbqsbhp: the id a walk would give a new file at `absolute`, or null when only a walk can
   * tell (the caller then walks). Only a Markdown page (`.md` as written) with a valid id (so no
   * dot-name), in a folder the last walk listed or the vault's root (so never one the walk skips:
   * `node_modules`, the root `attachments`). Its id must be new in every letter case (a
   * case-insensitive disk), among pages, boards, bases and folders: it takes no board's or
   * folder's name, which would change ids or turn a plain folder into a page's sub-page folder.
   */
  private newPageId(absolute: string): PageId | null {
    const rel = relative(this.root, absolute).split(sep).join("/");
    if (!rel.endsWith(".md")) return null;
    const segments = rel.split("/");
    const id = pathToPageId(rel);
    if (!isValidPageId(id)) return null;
    const dir = segments.slice(0, -1).join("/");
    if (dir !== "" && !this.scannedDirs.has(dir)) return null;
    const lower = id.toLowerCase();
    for (const taken of this.pages.keys()) if (taken.toLowerCase() === lower) return null;
    for (const taken of this.folders.keys()) if (taken.toLowerCase() === lower) return null;
    return id;
  }

  /** The parent `assignParents` gives `id` in the current pages and folders. */
  private walkParentOf(id: PageId): PageId | null {
    const parent = parentOf(id);
    if (parent === null) return null;
    return this.pages.get(parent)?.kind === "page" || this.folders.has(parent) ? parent : null;
  }

  /**
   * `readRecord`, or null when the file is gone (deleted mid-refresh), or
   * UNREADABLE when this one file can't be read now (#35q6kt6e: EACCES, EPERM,
   * EBUSY, EISDIR), logged once per file until it reads again. Anything else
   * (EMFILE: the process is out of handles) fails the rescan, which retries.
   */
  private async readIfPresent(absolute: string, id: PageId): Promise<PageRecord | null | typeof UNREADABLE> {
    try {
      const record = await this.readRecord(absolute, id);
      this.unreadableLogged.delete(absolute);
      return record;
    } catch (error) {
      // Gone, or its folder was replaced by a file, since the walk listed it.
      if (isGoneError(error)) return null;
      if (isPerFileError(error)) {
        this.noteUnreadable(absolute, error);
        return UNREADABLE;
      }
      throw error;
    }
  }

  /** Log a file that can't be read, once until it reads again (#35q6kt6e). */
  private noteUnreadable(absolute: string, error: unknown): void {
    if (this.unreadableLogged.has(absolute)) return;
    this.unreadableLogged.add(absolute);
    console.warn(`[gumply] can't read ${relative(this.root, absolute)} (${(error as NodeJS.ErrnoException).code}); keeping what was there and reading the rest`);
  }

  /**
   * D33: every scanned directory that isn't a page's own sub-page folder (no
   * `<Folder>.md` beside it), from the same walk that finds the pages.
   */
  private static foldersFrom(
    directories: DirectoryScan,
    pages: ReadonlyMap<PageId, PageRecord>,
  ): Map<PageId, FolderRecord> {
    const folders = new Map<PageId, FolderRecord>();
    for (const id of directories.keys()) {
      if (!isValidPageId(id) || keepsExtension(id) || pages.get(id)?.kind === "page") continue;
      const title = id.slice(id.lastIndexOf("/") + 1);
      folders.set(id, { id, title, parentId: null, otherFiles: 0 });
    }
    // Other files count toward every plain folder above them.
    for (const [dir, count] of directories) {
      if (count === 0) continue;
      for (let at: PageId | null = dir; at !== null; at = parentOf(at)) {
        const folder = folders.get(at);
        if (folder) folder.otherFiles += count;
      }
    }
    return folders;
  }

  /** Folder pages and plain folders (D33) are parents; boards never have sub-pages. */
  private static assignParents(
    records: Map<PageId, PageRecord>,
    folders: ReadonlyMap<PageId, FolderRecord> = new Map(),
  ): void {
    const parentFor = (key: PageId): PageId | null => {
      const parent = parentOf(key);
      if (parent === null) return null;
      if (records.get(parent)?.kind === "page" || folders.has(parent)) return parent;
      return null;
    };
    for (const [key, value] of records) value.parentId = parentFor(key);
    for (const [key, value] of folders) value.parentId = parentFor(key);
  }

  /** Re-read the plain folders after a structural change and re-link parents. */
  private async syncFolders(): Promise<void> {
    const directories: DirectoryScan = new Map();
    await this.scan(this.root, directories);
    this.scannedDirs = new Set(directories.keys());
    this.folders = VaultStore.foldersFrom(directories, this.pages);
    VaultStore.assignParents(this.pages, this.folders);
  }

  private static folderSignature(folders: ReadonlyMap<PageId, FolderRecord>): string {
    return JSON.stringify([...folders.values()].map((folder) => [folder.id, folder.parentId]).sort());
  }

  private async refreshFromDisk(scope: RefreshScope = { kind: "all" }): Promise<boolean> {
    const epochBefore = this.fileIndexEpoch;
    // #3c444g85: each page's inode before this rescan (the read cache is replaced by it).
    const inodesBefore = this.inodesById();
    const { pages: next, folders } =
      (scope.kind === "paths" ? await this.rereadKnownFiles(scope.paths) : null) ??
      (await this.scanRecords(scope.kind === "paths" ? scope.paths : undefined));

    // #g95wkd9y: which records differ (a reused record is the same object: no compare).
    const changedIds: PageId[] = [];
    for (const [id, record] of next) {
      const current = this.pages.get(id);
      if (current === record) continue;
      if (!current || this.recordSignature(current) !== this.recordSignature(record) || this.readFromOtherBytes(current, record)) {
        changedIds.push(id);
        // #y5k39njn: new content always gets a newer version, so a save from before it is refused.
        // Never for a re-read of the very bytes we wrote last (@graph-dev's review).
        if (current && record.updated <= current.updated && !this.isOwnBytes(record)) record.updated = laterVersion(current.updated);
      }
      else if (current.fileMtimeMs !== record.fileMtimeMs || current.updated !== record.updated) {
        // #2wjvk3br: the very same bytes with a moved stat (a same-bytes rewrite or a touch):
        // take the new time and version now, silently. Other bytes the record doesn't show
        // (an unknown frontmatter key, YAML spacing, line endings) are a change: the new
        // record replaces this one, so its version moves and a stale save is refused.
        if (this.sameBytesOnDisk(current, record)) this.adoptSameBytes(current, record);
        else changedIds.push(id);
      }
    }
    const removedIds: PageId[] = [];
    for (const id of this.pages.keys()) if (!next.has(id)) removedIds.push(id);
    const removed = removedIds.length > 0;
    this.lastRefreshChanges = [...changedIds, ...removedIds];
    // #6iqdzmnp: an existing page edited outside (an embed, cover or tag) moves
    // the gallery's version too, not only a change to the set of files.
    if (changedIds.length > 0) this.pageRevision += 1;
    const changed = changedIds.length > 0 || removed;
    const foldersChanged = VaultStore.folderSignature(folders) !== VaultStore.folderSignature(this.folders);
    this.folders = folders;
    if (!changed) return foldersChanged;

    // External renames: remember where an open page went so stale URLs follow.
    const externalMoves: Array<{ from: PageId; to: PageId }> = [];
    // D20: a page renamed outside Gumply, matched as below, keeps its history.
    const historyMoves: Array<{ from: PageId; to: PageId }> = [];
    const now = Date.now();
    for (const [id, entry] of this.vanished) if (now - entry.at > LATE_PAIR_MS || next.has(id)) this.vanished.delete(id);
    for (const [id, at] of this.appeared) if (now - at > LATE_PAIR_MS || !next.has(id)) this.appeared.delete(id);
    const fresh = [...next.values()].filter((record) => !this.pages.has(record.id));
    const inodesAfter = removed || (fresh.length > 0 && this.vanished.size > 0) ? this.inodesById() : new Map<PageId, string>();
    // #zsk48sie: a page that appeared unpaired in an earlier refresh can still be where a page
    // vanishing now went (a sync tool's create, then its delete, in two refreshes).
    const lateFresh = [...this.appeared.keys()].map((id) => next.get(id)).filter((record): record is PageRecord => record !== undefined);
    const claimed = new Set<PageId>();
    // #zsk48sie: and a page that vanished in an earlier refresh can be the one appearing now
    // (the delete first, then the create).
    const gone: Array<[PageId, PageRecord, string | undefined]> = [];
    for (const [oldId, oldRecord] of this.pages) if (!next.has(oldId)) gone.push([oldId, oldRecord, inodesBefore.get(oldId)]);
    for (const [oldId, entry] of this.vanished) if (!this.pages.has(oldId)) gone.push([oldId, entry.record, entry.inode]);
    const paired = new Set<PageId>();
    for (const [oldId, oldRecord, inode] of gone) {
      const pool = this.pages.has(oldId) ? [...fresh, ...lateFresh] : fresh;
      const candidates = pool.filter((record) => !claimed.has(record.id) && record.kind === oldRecord.kind);
      if (candidates.length === 0) continue;
      // #3c444g85, in order:
      // 1. the same inode and mtime: a rename keeps both (POSIX, and NTFS), exact even for empty or
      //    identical notes; the mtime rules out an inode the file system reused for a new file;
      // 2. pages keep their frontmatter title across a rename; a board's title is its file name, so a
      //    renamed board is recognised by its content;
      // 3. where inodes aren't stable (some network or sync mounts): the one new page with exactly the
      //    same content, never an empty one (two empty notes must not pair).
      const oldBoard = oldRecord.board ? serializeCanvas(oldRecord.board) : null;
      const sameContent = candidates.filter((record) =>
        oldBoard !== null ? record.board !== undefined && serializeCanvas(record.board) === oldBoard : record.content === oldRecord.content,
      );
      const moved =
        (inode ? candidates.find((record) => inodesAfter.get(record.id) === inode) : undefined) ??
        (oldBoard !== null ? sameContent[0] : candidates.find((record) => record.title === oldRecord.title)) ??
        (oldBoard === null && oldRecord.content.trim() !== "" && sameContent.length === 1 ? sameContent[0] : undefined);
      if (!moved) continue;
      claimed.add(moved.id);
      paired.add(oldId);
      this.vanished.delete(oldId);
      this.appeared.delete(moved.id);
      this.addRedirect(oldId, moved.id);
      historyMoves.push({ from: oldId, to: moved.id });
      // Same file, moved: identical content (a rename that also edits it is
      // left alone, we can't tell what the other tool meant).
      if (moved.content === oldRecord.content) externalMoves.push({ from: oldId, to: moved.id });
    }
    for (const id of next.keys()) this.redirects.delete(id);
    // #zsk48sie: what didn't pair now may pair in a later refresh.
    for (const [oldId, oldRecord] of this.pages) {
      if (!next.has(oldId) && !paired.has(oldId)) this.vanished.set(oldId, { record: oldRecord, inode: inodesBefore.get(oldId), at: now });
    }
    for (const record of fresh) if (!claimed.has(record.id)) this.appeared.set(record.id, now);
    // A re-read of our own last write (unchanged on disk) keeps knowing it.
    // §3: a page or board changed outside Gumply (not our own write) gets its new bytes as a version.
    const editedOutside: PageRecord[] = [];
    for (const [id, record] of next) {
      const previous = this.pages.get(id);
      const own = previous?.ownWrite;
      // #2wjvk3br: an unchanged record keeps what the adopt step above learned.
      if (previous && previous !== record && previous.sameBytes && previous.sameBytes.now === record.updated) record.sameBytes = previous.sameBytes;
      if (own && own.version === record.updated) record.ownWrite = own;
      // #y5k39njn: a re-read of the very bytes we wrote last is never an outside edit (no outside History version).
      // #twbqsbhp: the very same record has the same signature; not computed for every page on each refresh.
      else if (previous && ((previous !== record && this.recordSignature(previous) !== this.recordSignature(record)) || this.readFromOtherBytes(previous, record)) && !this.isOwnBytes(record)) editedOutside.push(record);
    }

    const previousIds = new Set(this.pages.keys());
    const previous = new Map(this.pages);
    this.pages.clear();
    for (const [id, record] of next) this.pages.set(id, record);
    // #m67tqa7m: the links follow the new records at once, before any awaited
    // history work below, so a request served meanwhile (pages, backlinks, the
    // graph) never sees the new page list with the old links.
    // #g95wkd9y: a change that leaves every link target where it was (same ids,
    // titles and kinds, same linkable files) only changes the changed pages'
    // own links. Anything else can change what other pages' links resolve to.
    const targetsMoved =
      removed ||
      externalMoves.length > 0 ||
      this.fileIndexEpoch !== epochBefore ||
      changedIds.some((id) => {
        const before = previous.get(id);
        const after = this.pages.get(id);
        return !before || !after || before.title !== after.title || before.kind !== after.kind;
      });
    if (targetsMoved) this.markLinksStale();
    else this.recomputeSources(changedIds);
    for (const { from, to } of historyMoves) {
      const record = this.pages.get(to);
      if (record && hasHistory(record.kind)) await this.followHistory(from, to);
    }
    // #yikrbg7h: a page deleted outside Gumply keeps the user's last save in its (orphaned) history.
    const movedAway = new Set(historyMoves.map(({ from }) => from));
    for (const id of previousIds) {
      if (!next.has(id) && !movedAway.has(id)) await this.saveSessionBytes(id);
    }
    // A page or board that appeared outside Gumply where an earlier one had history: marked, so
    // the panel shows which versions came before it (Gumply's own creates set it aside instead).
    if (this.historySource === "app") {
      const movedIn = new Set(historyMoves.map(({ to }) => to));
      for (const [id, record] of next) {
        if (previousIds.has(id) || movedIn.has(id) || !hasHistory(record.kind)) continue;
        await markRecreated(this.root, id).catch(() => false);
      }
    }
    for (const record of editedOutside) await this.versionFromOutside(record);
    // D23: a file moved to another folder outside Gumply keeps working
    // attachment links. Links the other tool already fixed are kept.
    const relinked = await this.relinkMoved(externalMoves, { keepValidAtDestination: true });
    // The few pages whose attachment links were just rewritten: their own links
    // again (cheap, and the rewrite only touched attachment paths).
    if (relinked.length > 0) this.recomputeSources(relinked);
    return true;
  }

  /**
   * Each page's or board's file identity from the read cache: `inode:mtime`
   * (absent when the file system reports no inode). A rename keeps both.
   */
  private inodesById(): Map<PageId, string> {
    const out = new Map<PageId, string>();
    for (const { key, id } of this.readCache.values()) {
      const [mtime, , inode] = key.split(":");
      if (inode && Number(inode) > 0) out.set(id, `${inode}:${mtime}`);
    }
    return out;
  }

  /**
   * #2wjvk3br: `fresh` is `current`'s file re-read with the same content (same
   * signature), but its stat moved: another program rewrote it with the same
   * bytes, or touched it. Take its time and version, silently (not an outside
   * edit: no history version, no reindex), and remember the version it had, so
   * a save still sent with it is accepted. Returns whether anything moved.
   */
  private adoptSameBytes(current: PageRecord, fresh: PageRecord): boolean {
    if (current.fileMtimeMs === fresh.fileMtimeMs && current.updated === fresh.updated) return false;
    if (current.updated !== fresh.updated) {
      const valid = current.sameBytes && current.sameBytes.now === current.updated ? current.sameBytes.from : [];
      current.sameBytes = { from: [...valid, current.updated].slice(-5), now: fresh.updated };
    }
    current.fileMtimeMs = fresh.fileMtimeMs;
    current.updated = fresh.updated;
    return true;
  }

  /**
   * #2wjvk3br: a save's guard found the file's mtime moved since our last
   * read. Re-read just this file: when only the stat moved (the same content),
   * adopt it and let the save go on. Returns true when the file is unchanged.
   */
  /** #y5k39njn: `record` was read from exactly the bytes we wrote last to its file. */
  private isOwnBytes(record: PageRecord): boolean {
    const ours = this.ownBytes.get(record.filePath);
    if (ours === undefined) return false;
    const read = (this.bytesAt.get(record.filePath) ?? []).find((entry) => entry.mtimeMs === record.fileMtimeMs);
    return read !== undefined && read.hash === ours;
  }

  /**
   * Has the file changed since `record` was read or written? `info` is its stat
   * now (null: gone). #2wjvk3br: a moved mtime with the same bytes (a touch the
   * watcher hasn't processed yet) isn't a change. #y5k39njn: other bytes under
   * the same file time are (a tool that keeps the mtime, FAT's 2 s times),
   * known by the hash noted at the record's file time.
   */
  private async changedOnDiskSince(record: PageRecord, info: { mtimeMs: number } | null): Promise<boolean> {
    if (info === null) return true;
    if (Math.abs(info.mtimeMs - record.fileMtimeMs) > 1) return !(await this.adoptIfSameBytes(record));
    const known = (this.bytesAt.get(record.filePath) ?? []).find((entry) => entry.mtimeMs === record.fileMtimeMs);
    if (!known) return false;
    try {
      return bytesHash(await readFile(record.filePath)) !== known.hash;
    } catch {
      return false;
    }
  }

  private async adoptIfSameBytes(record: PageRecord): Promise<boolean> {
    let fresh: PageRecord;
    try {
      fresh = await this.readRecord(record.filePath, record.id);
    } catch {
      return false;
    }
    fresh.parentId = record.parentId;
    if (this.recordSignature(fresh) !== this.recordSignature(record)) return false;
    if (!this.sameBytesOnDisk(record, fresh)) return false;
    this.adoptSameBytes(record, fresh);
    return true;
  }

  /**
   * #2wjvk3br: the hash of a file's bytes at each of its last few stats, from
   * every read and every write of ours. Unknown means "not the same".
   */
  private readonly bytesAt = new Map<string, Array<{ mtimeMs: number; hash: string }>>();

  /**
   * #y5k39njn (@graph-dev's review): the hash of the last bytes we wrote to each
   * file. A re-read of exactly those is never an outside edit, whatever the
   * re-read record's signature says, so it never gets a moved-on version.
   */
  private readonly ownBytes = new Map<string, string>();
  /** Gumply moved/renamed these bytes here even if it never wrote them (#E8). */
  private readonly movedByUs = new Map<string, string>();

  /**
   * #y5k39njn's gap (found by #dqdwz9qw's replay): the hash of the bytes each record was read from,
   * noted when it enters the index. The record signature doesn't cover plain property values, so a
   * property-only outside edit at the same file time looked like no change; comparing these does.
   * Records our writes made have none (unknown: never counted as a change).
   */
  private readonly readHashes = new WeakMap<PageRecord, { hash: string; seq: number }>();
  /**
   * @graph-dev's review, gap 2: the bytes our last write of each file put there. Our writes change the
   * record in place, so the bytes it stands for are then these, not the ones it was read from: a sync
   * tool putting the older bytes back is a change too. Whichever of the record's read and our write of
   * its file came last (`seq`) is what the record stands for.
   */
  private readonly writtenHashes = new Map<string, { hash: string; seq: number }>();
  private hashSeq = 0;

  /** Gap 1: every record read from disk carries the hash of its bytes, on any path that brings it in. */
  private noteReadHash<T extends PageRecord>(record: T, hash: string): T {
    this.readHashes.set(record, { hash, seq: ++this.hashSeq });
    return record;
  }

  /** The bytes `record` stands for now: its read, or our later write of its file. */
  private standsFor(record: PageRecord): string | undefined {
    const read = this.readHashes.get(record);
    const written = this.writtenHashes.get(record.filePath);
    if (written && (!read || written.seq > read.seq)) return written.hash;
    return read?.hash;
  }

  /** `after` was read from other bytes than `before` stands for (both known). */
  private readFromOtherBytes(before: PageRecord, after: PageRecord): boolean {
    const a = this.standsFor(before);
    const b = this.readHashes.get(after)?.hash;
    return a !== undefined && b !== undefined && a !== b;
  }

  private noteBytes(filePath: string, mtimeMs: number, bytes: string | Buffer, ours = false): string {
    const hash = bytesHash(bytes);
    if (ours) {
      this.ownBytes.set(filePath, hash);
      this.movedByUs.delete(filePath);
      this.writtenHashes.set(filePath, { hash, seq: ++this.hashSeq });
    }
    const kept = (this.bytesAt.get(filePath) ?? []).filter((entry) => entry.mtimeMs !== mtimeMs);
    kept.push({ mtimeMs, hash });
    this.bytesAt.set(filePath, kept.slice(-3));
    return hash;
  }

  /** E9b: note bytes by a hash computed elsewhere (streamed), never a whole Buffer. */
  private noteBytesHash(filePath: string, mtimeMs: number, hash: string, ours = false): void {
    if (ours) {
      this.ownBytes.set(filePath, hash);
      this.movedByUs.delete(filePath);
      this.writtenHashes.set(filePath, { hash, seq: ++this.hashSeq });
    }
    const kept = (this.bytesAt.get(filePath) ?? []).filter((entry) => entry.mtimeMs !== mtimeMs);
    kept.push({ mtimeMs, hash });
    this.bytesAt.set(filePath, kept.slice(-3));
  }

  /**
   * #rfgpvrdb: our own rename keeps a file's bytes and mtime, so its hashes move with it. Left under the
   * old path, a touch or same-bytes rewrite of the renamed file made the next save a false 409.
   */
  private moveNotedBytes(oldPath: string, newPath: string): void {
    if (oldPath === newPath) return;
    const seen = this.bytesAt.get(oldPath);
    this.bytesAt.delete(oldPath);
    if (seen) this.bytesAt.set(newPath, seen);
    // #vqm6gqpu (@graph-dev's re-read): our last write of the file, and its hash, follow it too.
    const written = this.writtenHashes.get(oldPath);
    this.writtenHashes.delete(oldPath);
    if (written) this.writtenHashes.set(newPath, written);
    const own = this.ownBytes.get(oldPath);
    this.ownBytes.delete(oldPath);
    if (own !== undefined) this.ownBytes.set(newPath, own);
    // A file Gumply moved but never wrote: remember its bytes at the new path.
    const moved = this.movedByUs.get(oldPath);
    this.movedByUs.delete(oldPath);
    const hash = moved ?? seen?.at(-1)?.hash;
    if (hash !== undefined) this.movedByUs.set(newPath, hash);
  }

  /** #vqm6gqpu: a record moved or renamed is a new object; the bytes it stands for go with it. */
  private movedRecord(value: PageRecord, id: PageId, filePath: string): PageRecord {
    const next: PageRecord = { ...value, id, filePath };
    const read = this.readHashes.get(value);
    if (read) this.readHashes.set(next, read);
    return next;
  }

  /** Did `current`'s file and `fresh`'s (the same path, re-read) hold exactly the same bytes? */
  private sameBytesOnDisk(current: PageRecord, fresh: PageRecord): boolean {
    if (current.filePath !== fresh.filePath) return false;
    const seen = this.bytesAt.get(current.filePath) ?? [];
    const before = seen.find((entry) => entry.mtimeMs === current.fileMtimeMs);
    const now = seen.find((entry) => entry.mtimeMs === fresh.fileMtimeMs);
    return before !== undefined && now !== undefined && before.hash === now.hash;
  }

  private recordSignature(record: PageRecord): string {
    return JSON.stringify([
      record.kind,
      record.board ? serializeCanvas(record.board) : null,
      // A base's file text: an edit made outside Gumply is a change (#armmzdrx).
      record.baseSource ?? null,
      record.title,
      record.icon ?? null,
      record.content,
      record.fmTags,
      // #rpugpydh: an outside edit to the frontmatter's links alone is a change.
      record.propertyLinks ?? null,
      record.parentId,
    ]);
  }

  /**
   * Seed the demo vault on a truly empty first run only (D10, spec/ux §2).
   * A marker in `.gumply/` makes this once-per-vault: deleting the demo (or
   * every page) never brings it back. Returns the Welcome page id when this
   * call did the seeding.
   */
  async seedDemoIfFirstRun(language = "en"): Promise<PageId | null> {
    const copy = demoCopy(language);
    // Any language's Welcome counts for a vault seeded before (#93yv3ban).
    const welcomeTitles = new Set(DEMO_LANGUAGES.map((code) => demoCopy(code).welcome.toLowerCase()));
    const marker = join(this.root, ".gumply", "demo-seeded.json");
    if (await pathExists(marker)) return null;

    if (this.pages.size > 0) {
      // Existing vault (created before server-side seeding, e.g. by the old
      // client-side demo): never inject demo pages, but remember that this
      // vault has had its first run. If it already has a Welcome page, announce
      // it once so the first browser after the upgrade lands on Welcome instead
      // of the alphabetically-first "Gumply demo" folder (#8w7r7nnc).
      await this.writeDemoMarker();
      const welcome = [...this.pages.values()]
        .filter(
          (record) =>
            record.parentId === null &&
            welcomeTitles.has(record.title.trim().toLowerCase()),
        )
        .sort((a, b) => a.id.localeCompare(b.id))[0];
      if (welcome) this.newVaultPage = welcome.id;
      return null;
    }

    // #pc3wvc2u: no notes isn't the same as empty. A folder that already
    // holds the user's files (PDFs, images, scripts…) is opened as it is:
    // no demo, and nothing written into it, not even the marker. Only dot
    // entries (.DS_Store, .obsidian, .gumply) don't count.
    if (await this.hasVisibleEntries()) return null;

    let welcomeId: PageId | null = null;
    for (const demo of buildDemoPages(language)) {
      const created = await this.create(demo);
      if (demo.title === copy.welcome) welcomeId = created.id;
    }
    // D25: one example whiteboard linking the demo pages (#dvnb8n2n).
    // #2gyhwfjh: created with its content, in one write (an empty board, then an update, left two history versions).
    await this.createBoard({
      title: copy.board,
      parentId: childPageId(null, copy.folder),
      icon: "🗺️",
      content: buildDemoBoard(language),
    });
    await this.writeDemoMarker();
    this.newVaultPage = welcomeId;
    return welcomeId;
  }

  private async hasVisibleEntries(): Promise<boolean> {
    try {
      return (await readdir(this.root)).some((name) => !name.startsWith("."));
    } catch {
      return false;
    }
  }

  /**
   * #93yv3ban: the demo is seeded on the first `GET /pages`, not at start,
   * so it can be in the interface language that request asks for. `arm`
   * at start; every list waits for a seeding in progress.
   */
  armDemo(log: (message: string) => void = console.log, event?: (code: string) => void): void {
    this.demoArmed = log;
    this.demoEvent = event ?? null;
  }

  async seedDemoOnFirstList(language: string): Promise<void> {
    const log = this.demoArmed;
    if (log) {
      this.demoArmed = null;
      const startedAt = Date.now();
      this.demoSeeding = this.seedDemoIfFirstRun(language).then(
        (welcomeId) => {
          if (welcomeId) log(`[gumply] demo vault seeded in "${language}" (open ${welcomeId})`);
          // #vv29m9eh: the first list waits for this; its time says when the disk held it up.
          if (welcomeId) this.demoEvent?.(`demo-seed ${Date.now() - startedAt} ms`);
        },
        // A failed seed must not break the list; the next start retries on an empty vault.
        (error: unknown) => console.error("[gumply] demo seeding failed:", error),
      );
    }
    await this.demoSeeding;
  }

  private demoArmed: ((message: string) => void) | null = null;
  private demoEvent: ((code: string) => void) | null = null;
  private demoSeeding: Promise<void> | null = null;

  /** One-shot signal for the first browser: which page to open. */
  consumeNewVaultPage(): PageId | null {
    const page = this.newVaultPage;
    this.newVaultPage = null;
    return page;
  }

  private async writeDemoMarker(): Promise<void> {
    const dir = join(this.root, ".gumply");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "demo-seeded.json"),
      JSON.stringify({ demoSeededAt: new Date().toISOString() }, null, 2),
      "utf8",
    );
  }

  /**
   * D20 migration: rename files (and their sub-page folders) so every file
   * name follows its page title. Returns the plan; with `apply: false` nothing
   * is written (dry run), and the dry run always shows exactly what `apply`
   * does.
   *
   * - Only pages with an explicit `title:` are renamed. A note without one
   *   takes its title from the file name already, and renaming it would break
   *   Obsidian `[[file-name]]` links.
   * - Stable: a file already named after its title, or its title plus a
   *   duplicate suffix (`Dup 2`), is left alone, so a second run is a no-op.
   */
  syncFilenames(apply: boolean): Promise<Array<{ from: PageId; to: PageId }>> {
    return this.enqueue(async () => {
      const plans = await this.planFilenameSync();
      if (!apply || plans.length === 0) return plans;

      // Parents come first; later entries may live under an already-moved
      // folder, so translate their ids through the moves done so far.
      const moves: Array<{ from: PageId; to: PageId }> = [];
      const current = (id: PageId): PageId => {
        let result = id;
        for (const move of moves) {
          if (result === move.from) result = move.to;
          else if (result.startsWith(`${move.from}/`)) {
            result = `${move.to}${result.slice(move.from.length)}`;
          }
        }
        return result;
      };
      for (const plan of plans) {
        const from = current(plan.from);
        await this.relocateNow(from, plan.to);
        moves.push({ from, to: plan.to });
      }
      this.reindexAll();
      return plans;
    });
  }

  private async planFilenameSync(): Promise<Array<{ from: PageId; to: PageId }>> {
    const plans: Array<{ from: PageId; to: PageId }> = [];
    const planned = new Map<PageId, PageId>();
    const taken = new Set([...this.pages.keys()].map(collisionKey));
    const copies = this.copyIds();
    const records = [...this.pages.values()].filter((record) => record.kind === "page" && !copies.has(record.id)).sort(
      (a, b) => a.id.split("/").length - b.id.split("/").length || a.id.localeCompare(b.id),
    );

    for (const record of records) {
      // Folder path, following a planned move of the parent page (folders
      // without a page of their own stay where they are).
      const folder = parentOf(record.id);
      const plannedFolder = folder === null ? null : (planned.get(folder) ?? folder);
      const segment = record.id.slice(folder === null ? 0 : folder.length + 1);
      const here = plannedFolder === null ? segment : `${plannedFolder}/${segment}`;

      let target = here;
      if (record.explicitTitle) {
        const desired = pageSegment(record.title);
        if (!matchesTitleSegment(segment, desired)) {
          taken.delete(collisionKey(here));
          target = await this.freeTarget(
            childPageId(plannedFolder, record.title),
            await this.hasFolderOnDisk(record.id),
            taken,
          );
          plans.push({ from: record.id, to: target });
        }
      }
      taken.add(collisionKey(target));
      planned.set(record.id, target);
    }
    return plans;
  }

  /** Flat list of every tree item (pages, boards and D33 plain folders), sorted by id. */
  list(): PageMeta[] {
    const counts = this.childCounts();
    const copies = this.conflictNames();
    const copyCounts = new Map<PageId, number>();
    for (const { of } of copies.values()) if (of !== null) copyCounts.set(of, (copyCounts.get(of) ?? 0) + 1);
    const metas = [...this.pages.values()].map((record) => {
      const meta = metaOf(record, counts.get(record.id) ?? 0);
      const copy = copies.get(record.id);
      if (copy) meta.conflictOf = copy.of;
      const own = copyCounts.get(record.id);
      if (own) meta.conflicts = own;
      return meta;
    });
    // #7prbquxu phase 4: which database owns which rows folder (the sidebar hides those folders by default).
    const ownerOf = new Map<PageId, PageId>();
    for (const meta of metas) {
      if (meta.kind !== "base") continue;
      const record = this.pages.get(meta.id);
      const rows = record ? this.ownedRowsOf(record, meta.id) : null;
      if (!rows || !record) continue;
      meta.rowsFolder = rows;
      try {
        if (rowsShown(parseBase(record.baseSource ?? ""))) meta.showRows = true;
      } catch {
        // ownedRowsOf parsed it already; a parse error means it isn't owned.
      }
      ownerOf.set(rows, meta.id);
    }
    for (const folder of this.folders.values()) {
      const owner = ownerOf.get(folder.id);
      metas.push({
        id: folder.id,
        kind: "folder",
        title: folder.title,
        tags: [],
        parentId: folder.parentId,
        childCount: counts.get(folder.id) ?? 0,
        created: FOLDER_TIME,
        updated: FOLDER_TIME,
        otherFiles: folder.otherFiles,
        ...(owner ? { ownedBy: owner } : {}),
      });
    }
    return metas.sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Pages and boards only: what links, the graph and search resolve against (D33).
   * D43: without conflict copies that have their original beside them (they're
   * no link source or target), unless `withCopies`.
   */
  private pageMetas(options: { withCopies?: boolean } = {}): PageMeta[] {
    return this.list().filter((meta) => meta.kind !== "folder" && (options.withCopies || typeof meta.conflictOf !== "string"));
  }

  /**
   * spec/sync-conflicts §3 (D43): every page, board and base whose file name is
   * a sync tool's conflict copy, with the id of its original in the same
   * folder, or null when that's gone (an orphan copy, treated as a page).
   */
  private conflictNames(): ReadonlyMap<PageId, { of: PageId | null; name: ConflictCopyName }> {
    return this.conflictState().names;
  }

  /** Ids of conflict copies whose original is beside them: never indexed or rewritten (D37, D43). */
  private copyIds(): ReadonlySet<PageId> {
    return this.conflictState().copies;
  }

  /** Computed once per set of files (`pages.generation`): every caller, in any loop, reads the same map. */
  private conflictState(): { names: ReadonlyMap<PageId, { of: PageId | null; name: ConflictCopyName }>; copies: ReadonlySet<PageId> } {
    const generation = this.pages.generation;
    if (this.conflictCache && this.conflictCache.generation === generation) return this.conflictCache;
    const byPath = new Map<string, PageId>();
    for (const record of this.pages.values()) byPath.set(record.filePath, record.id);
    const names = new Map<PageId, { of: PageId | null; name: ConflictCopyName }>();
    const copies = new Set<PageId>();
    for (const record of this.pages.values()) {
      const name = conflictCopyOf(basename(record.filePath));
      if (!name) continue;
      const found = byPath.get(join(dirname(record.filePath), name.originalName)) ?? null;
      const of = found === record.id ? null : found;
      names.set(record.id, { of, name });
      if (of !== null) copies.add(record.id);
    }
    this.conflictCache = { generation, names, copies };
    return this.conflictCache;
  }

  // --- properties (v0.7 A, D34, spec/api v1.12) ----------------------------

  /** A page's properties, typed (stored type, else inferred across the vault); null for anything but a page. */
  pageProperties(id: PageId): Promise<Property[] | null> {
    return this.enqueue(async () => {
      const record = this.pages.get(this.resolveId(id));
      if (!record || record.kind !== "page") return null;
      const raw = await this.rawPropertiesOf(record);
      const typeOf = await this.typeOfKeys(raw.map((property) => property.key));
      return typedProperties(raw, typeOf);
    });
  }

  /** Every page with its properties (`GET /pages?include=properties`). */
  listWithProperties(): Promise<Array<PageMeta & { properties?: Property[] }>> {
    return this.enqueue(async () => {
      const index = await this.propertyIndex();
      const out: Array<PageMeta & { properties?: Property[] }> = [];
      for (const meta of this.list()) {
        const record = this.pages.get(meta.id);
        if (!record || record.kind !== "page") out.push(meta);
        else out.push({ ...meta, properties: typedProperties(await this.rawPropertiesOf(record), (key) => index.typeOf(key)) });
      }
      return out;
    });
  }

  /**
   * Every key's type: types.json merged with the inferred types (the same
   * resolution as a page's properties). For database views (#sg36ng2d).
   */
  propertyTypeMap(): Promise<Map<string, PropertyType>> {
    return this.enqueue(async () => {
      const index = await this.propertyIndex();
      return new Map(index.infos().map((info) => [info.key, info.type]));
    });
  }

  /** Every property key used in the vault: type and how many pages use it. */
  listProperties(): Promise<PropertyInfo[]> {
    return this.enqueue(async () => (await this.propertyIndex()).infos());
  }

  /** The types stored in types.json (Notion import B3: they win over its guesses). */
  storedPropertyTypes(): Promise<Record<string, PropertyType>> {
    return this.enqueue(async () => ({ ...(await this.propertyTypes.read()) }));
  }

  /** Record types for keys that have none yet; existing bytes of types.json stay (B3, D37). */
  addPropertyTypes(types: Readonly<Record<string, PropertyType>>): Promise<string[]> {
    return this.enqueue(async () => {
      const valid = Object.fromEntries(
        Object.entries(types).filter(([key, type]) => isValidPropertyKey(key) && !HEADER_KEYS.includes(key) && isPropertyType(type)),
      );
      return this.propertyTypes.addMissing(valid);
    });
  }

  /** Change a key's type vault-wide (types.json only; files keep their values, as in Obsidian). */
  /** `ifAbsent` (#7prbquxu): only when the types file has no entry for the key (any case), used or not. */
  setPropertyType(key: string, type: PropertyType, options: { ifAbsent?: boolean } = {}): Promise<PropertyInfo[]> {
    return this.enqueue(async () => {
      if (!isValidPropertyKey(key) || HEADER_KEYS.includes(key)) throw badRequest("Not a property key");
      if (!isPropertyType(type)) throw badRequest("Unknown property type");
      if (options.ifAbsent) await this.propertyTypes.addMissing({ [key]: type });
      else await this.propertyTypes.set(key, type);
      return (await this.propertyIndex()).infos();
    });
  }

  private async rawPropertiesOf(record: PageRecord): Promise<RawProperty[]> {
    const cached = this.rawPropertyCache.get(record.filePath);
    if (cached && cached.of === record && cached.mtimeMs === record.fileMtimeMs) return cached.raw;
    const scanned = this.rawPropertiesFromScan(record);
    if (scanned) return scanned;
    // #dqdwz9qw (@opus-editor's review): the file time this read is for, taken before the await, so a
    // record changed in place meanwhile never takes this (older) read under its new time.
    const mtimeMs = record.fileMtimeMs;
    let raw: RawProperty[] = [];
    try {
      this.propertyFileReads += 1;
      raw = readRawProperties(parseNoteTemplate(await readFile(record.filePath, "utf8")).yaml);
    } catch {
      raw = [];
    }
    this.rawPropertyCache.set(record.filePath, { mtimeMs, raw, of: record });
    return raw;
  }

  /** #kguq5bc5: the page's properties from the YAML the scan kept, if it's still this version of the file. */
  private rawPropertiesFromScan(record: PageRecord): RawProperty[] | null {
    const scanned = this.scanYaml.get(record.filePath);
    if (!scanned) return null;
    this.scanYaml.delete(record.filePath);
    if (scanned.mtimeMs !== record.fileMtimeMs) return null;
    let raw: RawProperty[] = [];
    try {
      this.propertyYamlParses += 1;
      raw = readRawProperties(scanned.yaml);
    } catch {
      raw = [];
    }
    this.rawPropertyCache.set(record.filePath, { mtimeMs: record.fileMtimeMs, raw, of: record });
    return raw;
  }

  /**
   * N11: the types of just these keys, exactly as `propertyIndex().typeOf`
   * gives them, without parsing every page's frontmatter: a key's values are
   * collected only from pages whose frontmatter can hold it (`mayHoldKeys`).
   * Keys are matched exactly (case-sensitive), as the full index does; `tags`
   * and `aliases` in any case are typed by name. Values keep the full index's
   * page order, so a tie in the inference breaks the same way.
   */
  private async typeOfKeys(keys: readonly string[]): Promise<(key: string) => PropertyType> {
    const stored = await this.propertyTypes.read();
    const wanted = [...new Set(keys)].filter((key) => stored[key] === undefined && !isTagsKey(key) && !isAliasesKey(key));
    const values = new Map<string, unknown[]>(wanted.map((key) => [key, []]));
    const typeOf = (key: string): PropertyType => stored[key] ?? inferPropertyType(key, values.get(key) ?? []);
    if (wanted.length === 0) return typeOf;
    // A key YAML may write escaped or folded can't be found as a substring: the full index.
    if (wanted.some((key) => /['"\\\r\n]/.test(key))) {
      const index = await this.propertyIndex();
      return (key) => index.typeOf(key);
    }
    const copies = this.copyIds();
    for (const record of this.pages.values()) {
      if (record.kind !== "page" || copies.has(record.id) || !this.mayHoldKeys(record, wanted)) continue;
      for (const property of await this.rawPropertiesOf(record)) values.get(property.key)?.push(property.value);
    }
    return typeOf;
  }

  /**
   * N11: can this page's frontmatter hold one of `keys`? False only when the
   * YAML the scan kept (still this version of the file) contains none of them
   * as text and has no escape (`\`) or explicit key (`? `) that could spell a
   * key differently. Anything else (cached, or unknown) is a yes: it is parsed.
   */
  private mayHoldKeys(record: PageRecord, keys: readonly string[]): boolean {
    const cached = this.rawPropertyCache.get(record.filePath);
    if (cached && cached.of === record && cached.mtimeMs === record.fileMtimeMs) return true;
    const scanned = this.scanYaml.get(record.filePath);
    if (!scanned || scanned.mtimeMs !== record.fileMtimeMs) return true;
    const yaml = scanned.yaml;
    if (yaml === null) return false;
    if (yaml.includes("\\") || /^[ \t]*\?/m.test(yaml)) return true;
    return keys.some((key) => yaml.includes(key));
  }

  /** Types and counts across the vault's pages. */
  private async propertyIndex(): Promise<{ typeOf: (key: string, extra?: unknown) => PropertyType; infos: () => PropertyInfo[] }> {
    const stored = await this.propertyTypes.read();
    const values = new Map<string, unknown[]>();
    const counts = new Map<string, number>();
    const copies = this.copyIds();
    for (const record of this.pages.values()) {
      if (record.kind !== "page" || copies.has(record.id)) continue;
      for (const property of await this.rawPropertiesOf(record)) {
        counts.set(property.key, (counts.get(property.key) ?? 0) + 1);
        const list = values.get(property.key) ?? [];
        list.push(property.value);
        values.set(property.key, list);
      }
    }
    const typeOf = (key: string, extra?: unknown): PropertyType =>
      stored[key] ?? inferPropertyType(key, extra === undefined ? (values.get(key) ?? []) : [...(values.get(key) ?? []), extra]);
    return {
      typeOf,
      infos: () =>
        [...counts.entries()]
          .map(([key, count]) => ({ key, type: typeOf(key), count }))
          .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key)),
    };
  }

  /**
   * Validate a properties patch against the page's frontmatter and turn it
   * into frontmatter values, the changed keys and the renames.
   */
  private async preparePropertiesPatch(
    record: PageRecord,
    patch: PropertiesPatch,
  ): Promise<{ values: Record<string, unknown>; changed: string[]; renames: Array<{ from: string; to: string }> }> {
    if (!patch || typeof patch !== "object") throw badRequest("properties must be an object");
    const raw = await this.rawPropertiesOf(record);
    const byKey = new Map(raw.map((property) => [property.key, property]));
    let template: string | null = null;
    try {
      template = parseNoteTemplate(await readFile(record.filePath, "utf8")).yaml;
    } catch {
      template = null;
    }
    const present = new Set(frontmatterKeys(template));
    const index = await this.propertyIndex();
    const values: Record<string, unknown> = {};
    const changed = new Set<string>();
    const renames: Array<{ from: string; to: string }> = [];
    const editableKey = (key: unknown, what: string): string => {
      if (!isValidPropertyKey(key)) throw badRequest(`${what}: not a property name`);
      if (HEADER_KEYS.includes(key)) throw badRequest(`${what}: "${key}" is part of the page header`);
      return key;
    };

    if (patch.rename !== undefined && !Array.isArray(patch.rename)) throw badRequest("rename must be a list");
    for (const rename of patch.rename ?? []) {
      const from = editableKey(rename?.from, "rename");
      const to = editableKey(rename?.to, "rename");
      if (isTagsKey(from) || isTagsKey(to)) throw badRequest("rename: tags can't be renamed");
      if (!present.has(from)) throw badRequest(`rename: no property "${from}"`);
      if (from === to) continue;
      if (present.has(to)) throw badRequest(`rename: "${to}" already exists`);
      present.delete(from);
      present.add(to);
      renames.push({ from, to });
      const property = byKey.get(from);
      if (property) byKey.set(to, { ...property, key: to });
    }

    if (patch.remove !== undefined && !Array.isArray(patch.remove)) throw badRequest("remove must be a list");
    for (const key of patch.remove ?? []) {
      editableKey(key, "remove");
      if (!present.has(key)) continue;
      values[key] = null;
      changed.add(key);
    }

    if (patch.set !== undefined && (typeof patch.set !== "object" || patch.set === null || Array.isArray(patch.set))) {
      throw badRequest("set must be an object");
    }
    for (const [key, value] of Object.entries(patch.set ?? {})) {
      editableKey(key, "set");
      const existing = byKey.get(key);
      if (existing && !existing.editable) throw badRequest(`"${key}" holds YAML Gumply can't edit; change it in another editor`);
      // No stored type and nothing to infer from yet (new, or still empty): the value decides.
      const blank = existing === undefined || existing.value === null || existing.value === "" || (Array.isArray(existing.value) && existing.value.length === 0);
      const type = index.typeOf(key, present.has(key) && !blank ? undefined : value);
      const coerced = coercePropertyValue(type, value);
      if (coerced === undefined) throw badRequest(`"${key}" is a ${type} property`);
      // An empty value is written as `key:` (YAML null), like Obsidian does.
      values[key] = coerced === null || (Array.isArray(coerced) && coerced.length === 0 && !present.has(key))
        ? YAML_EMPTY
        : isTagsKey(key)
          ? normalizeTags(coerced)
          : coerced;
      changed.add(key);
    }
    return { values, changed: [...changed], renames };
  }

  get(id: PageId): Page {
    const resolved = this.resolveId(id);
    if (this.folders.has(resolved)) throw notFound("This is a folder; it has no page of its own");
    const record = this.require(resolved);
    if (record.kind === "whiteboard") {
      throw notFound("This is a whiteboard; read it with GET /api/boards/:id");
    }
    if (record.kind === "base") throw notFound("This is a database view; read it with GET /api/bases/:id");
    const fileLinks = this.fileLinksOf(record);
    return {
      ...metaOf(record, this.directChildCount(resolved)),
      content: record.content,
      ...(fileLinks ? { fileLinks } : {}),
    };
  }

  /**
   * #8k4ssrkb: what each Obsidian-style file link in a page or board resolves
   * to, from that note (`![[photo.png]]` → `assets/photo.png`, or null).
   */
  private fileLinksOf(record: PageRecord): Record<string, string | null> | undefined {
    const links = obsidianFileLinks(record.content, maskCode);
    if (!links.length) return undefined;
    const from = relative(this.root, record.filePath).split(sep).join("/");
    const out: Record<string, string | null> = {};
    for (const link of links) out[link] = this.linkIndex.resolve(link, from);
    return out;
  }

  /** One Obsidian-style file link from a page or board (`from`; unknown: the vault root). */
  resolveFileLink(link: string, from: PageId | null): string | null {
    return this.linkIndex.resolve(link, this.notePathOf(from));
  }

  /** The link text Obsidian would write for `path` from note `from` (#4usgpjh8). */
  linkTextFor(path: string, from: PageId | null): string {
    return shortestLinkText(path, this.linkIndex, this.notePathOf(from));
  }

  /** A note's vault path (`Projects/Plan.md`), or null for an unknown id. */
  private notePathOf(from: PageId | null): string | null {
    const record = from ? this.pages.get(this.resolveId(from)) : undefined;
    return record ? relative(this.root, record.filePath).split(sep).join("/") : null;
  }

  /**
   * A file the app just saved (upload, image import): linkable at once, not
   * only after the watcher's next rescan (#zawz963a).
   */
  fileSaved(vaultPath: string): void {
    if (this.linkIndex.add(vaultPath)) this.fileIndexEpoch += 1;
  }

  /** See `fileIndexEpoch` (#jxww67d9). */
  get fileIndexVersion(): number {
    return this.fileIndexEpoch;
  }

  /** The vault path of a page's file, for resolving links from it (null: unknown). */
  filePathOf(id: PageId): string | null {
    const record = this.pages.get(id);
    return record ? relative(this.root, record.filePath).split(sep).join("/") : null;
  }

  /** The shared index (database views resolve cover links with it). */
  get fileIndex(): LinkFileIndex {
    return this.linkIndex;
  }

  create(input: CreatePageInput): Promise<Page> {
    return this.enqueue(() => this.createNow(input));
  }

  async update(id: PageId, patch: UpdatePageInput): Promise<Page & { rewrittenPages: PageId[] }> {
    await this.renameSettled(this.resolveId(id));
    // #xgnvipyd: a plain title rename lets other saves through while it rewrites the links to it.
    if (patch.title !== undefined && patch.content === undefined) {
      return this.renameInBatches(this.resolveId(id), () => this.collectNotRewritten(() => this.updateNow(this.resolveId(id), patch)), (page) => page.id);
    }
    return this.enqueue(() => this.collectNotRewritten(() => this.updateNow(this.resolveId(id), patch)));
  }

  /**
   * #bbh3n5p7: the pages a link pass (`rewriteEach`) left as they were (read-only on disk) during the
   * store operation `run`, named in its answer as `linksNotRewritten` (spec/api v1.35, as a batched
   * rename's write failures are). Operations run one at a time in the queue, so one list is enough.
   */
  private async collectNotRewritten<T extends object>(run: () => Promise<T>): Promise<T> {
    const outer = this.notRewritten;
    const mine: PageId[] = [];
    this.notRewritten = mine;
    try {
      const result = await run();
      if (mine.length === 0) return result;
      const already = (result as { linksNotRewritten?: PageId[] }).linksNotRewritten ?? [];
      return { ...result, linksNotRewritten: [...new Set([...already, ...mine])].sort((a, b) => a.localeCompare(b)) };
    } finally {
      this.notRewritten = outer;
    }
  }

  /** #xgnvipyd (spec/api v1.35): renames whose link rewrite is still running: the old title and id → the page's id now. */
  get renamesInProgress(): Array<{ fromTitle: string; fromId: PageId; to: PageId }> {
    return [...this.renameAliases].map(([to, alias]) => ({ fromTitle: alias.fromTitle, fromId: alias.fromId, to }));
  }

  /** #xgnvipyd: wait while `id` (old or new) is being renamed, so nothing else changes it mid-rename. */
  private async renameSettled(id: PageId): Promise<void> {
    for (let running = this.runningRenameFor(id); running; running = this.runningRenameFor(id)) {
      await running.catch(() => undefined);
    }
  }

  /**
   * #xgnvipyd: a running rename that `id` must wait for: one of `id` itself
   * (by any of its ids), or of a page under it. Moving, renaming or deleting a
   * parent or folder waits, so the renamed page's id can't change under its
   * own rewrite.
   */
  private runningRenameFor(id: PageId): Promise<void> | undefined {
    const current = this.resolveId(id);
    for (const [key, running] of this.renamesRunning) {
      const now = this.resolveId(key);
      if (key === id || now === current || key.startsWith(`${id}/`) || now.startsWith(`${current}/`)) return running;
    }
    return undefined;
  }

  /** #xgnvipyd: wait (at most `timeoutMs`) for renames still rewriting links: before the app quits. */
  async settleRenames(timeoutMs: number): Promise<boolean> {
    if (this.renamesRunning.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    const done = Promise.allSettled([...new Set(this.renamesRunning.values())]).then(() => true as const);
    const result = await Promise.race([done, timedOut]);
    clearTimeout(timer);
    return result;
  }

  /**
   * #xgnvipyd: a title rename in three steps, the answer coming after all of
   * them as before.
   * 1. One queued task, atomic as always: the checks, the title write, the
   *    file and sub-page folder move. Its link rewrite is only captured
   *    (`deferRewrites`), with the link snapshot it resolves against.
   * 2. The rewrite in batches, each its own queued task (`rewriteBatch`):
   *    saves to other pages run in between.
   * 3. One queued task: the link index rebuilt.
   * Meanwhile the renamed page is held (`renamesRunning`): its own saves,
   * moves, deletes and a second rename wait for this one.
   */
  private async renameInBatches<T extends { rewrittenPages: PageId[] }>(
    id: PageId,
    renameNow: () => Promise<T>,
    idOf: (result: T) => PageId,
  ): Promise<T> {
    let finished!: () => void;
    const running = new Promise<void>((resolve) => (finished = resolve));
    const held = [id];
    this.renamesRunning.set(id, running);
    try {
      const { result, job } = await this.enqueue(async () => {
        this.deferRewrites = true;
        this.deferredRewrite = null;
        this.deferredFolder = null;
        try {
          const result = await renameNow();
          // Set by rewriteLinksTo during renameNow (TS narrows the field to null across the await).
          const captured = this.deferredRewrite as RenameRewrite | null;
          const folder = this.deferredFolder as { from: PageId; to: PageId } | null;
          if (folder && !captured) {
            // No batched rewrite to join: the folder's links follow now, as before #ber4hvce.
            // #bbh3n5p7 (@graph-dev's nit): a read-only page this pass skips is named in the answer too.
            // Not reachable today, so no unit case: `deferredFolder` is set only by relocateNow, and every
            // title change that calls it (pages, boards, bases in updateNow / updateBoardNow / updateBaseNow)
            // then calls rewriteLinksTo, which under deferRewrites always captures a job; a plain-folder
            // rename (renameFolderNow) sets neither. Kept, and collected, in case a later path changes that.
            const pass = await this.collectNotRewritten(async () => ({ linked: await this.rewriteFolderLinks(folder.from, folder.to) }));
            const skipped = [
              ...new Set([...((result as { linksNotRewritten?: PageId[] }).linksNotRewritten ?? []), ...((pass as { linksNotRewritten?: PageId[] }).linksNotRewritten ?? [])]),
            ].sort((a, b) => a.localeCompare(b));
            return {
              result: { ...result, rewrittenPages: [...new Set([...result.rewrittenPages, ...pass.linked])], ...(skipped.length > 0 ? { linksNotRewritten: skipped } : {}) },
              job: null,
            };
          }
          return { result, job: captured && folder ? this.withFolderRewrite(captured, folder.from, folder.to) : captured };
        } catch (error) {
          // Failed after the rewrite was captured: no batches will run, so drop its alias now.
          const captured = this.deferredRewrite as RenameRewrite | null;
          if (captured?.aliasKey && this.renameAliases.delete(captured.aliasKey)) this.reindexAll();
          throw error;
        } finally {
          this.deferRewrites = false;
          this.deferredRewrite = null;
          this.deferredFolder = null;
        }
      });
      if (!job) return result;
      const newId = idOf(result);
      if (newId !== id) {
        this.renamesRunning.set(newId, running);
        held.push(newId);
      }
      const rewritten: PageId[] = [...result.rewrittenPages];
      // D47: journalled right after the move (phase A), so a crash before the rewrite ends is finished
      // at the next start. Never part of phase A: a failure here must not drop the captured rewrite.
      const entry: PendingRename = { oldId: id, newId, oldTitle: job.oldTitle, newTitle: job.newTitle, instance: this.instance.ensure(), startedAt: new Date().toISOString() };
      await this.renameJournal.add(entry).catch((error: unknown) => console.warn("[gumply] couldn't journal a rename (it goes on, not crash-safe):", error));
      this.activeRenameJobs.add(job);
      for (let at = 0; at < job.ids.length; ) {
        at = await this.enqueue(() => this.rewriteBatch(job, at, rewritten));
        this.renameBatchesRun += 1;
        await this.afterRenameBatch?.();
      }
      return await this.enqueue(async () => {
        const renamedNow = this.resolveId(newId);
        await this.rewriteLatePages(job, renamedNow, rewritten);
        if (job.failed.length > 0) console.warn(`[gumply] rename of ${renamedNow}: links left as they were in ${job.failed.length} page(s): ${job.failed.join(", ")}`);
        // Every link says the new name now: resolve as usual again.
        this.renameAliases.delete(newId);
        this.reindexAll();
        await this.renameJournal.remove((pending) => pending.oldId === entry.oldId && pending.newId === entry.newId && pending.startedAt === entry.startedAt).catch(() => undefined);
        return {
          ...result,
          rewrittenPages: rewritten.sort((a, b) => a.localeCompare(b)),
          // v1.35: the pages whose rewrite failed (a write error) are named in the answer too, with the
          // ones the rename's first step left (#bbh3n5p7: read-only, from rewriteEach).
          ...(() => {
            const all = [...new Set([...((result as { linksNotRewritten?: PageId[] }).linksNotRewritten ?? []), ...job.failed])];
            return all.length > 0 ? { linksNotRewritten: all.sort((a, b) => a.localeCompare(b)) } : {};
          })(),
        };
      });
    } finally {
      this.activeRenameJobs.forEach((active) => {
        if (active.oldId === id) this.activeRenameJobs.delete(active);
      });
      for (const key of held) {
        if (this.renamesRunning.get(key) === running) this.renamesRunning.delete(key);
        if (this.renameAliases.delete(key)) this.reindexAll();
      }
      finished();
    }
  }

  /**
   * Rename tag `from` everywhere (#9bx3aznb): frontmatter `tags`, inline
   * `#tags` and nested `#from/…`, in pages and boards. Trashed files are left
   * alone; a file that changed on disk since it was read is skipped, and so
   * are the `skip` ids (an open editor whose edits couldn't be saved).
   */
  renameTag(from: string, to: string, skip: readonly PageId[] = []): Promise<TagRenameResult> {
    return this.enqueue(() => this.renameTagNow(from, to, skip));
  }

  /** `withRows` (#7prbquxu phase 4): a database that owns its rows folder takes it to the Trash too, as one item. */
  async remove(id: PageId, options: { withRows?: boolean; expectedUpdated?: string; writer?: string; source?: string } = {}): Promise<DeletePageResult> {
    await this.renameSettled(this.resolveId(id));
    return this.enqueue(async () => {
      const resolved = this.resolveId(id);
      // #ddqd664r: a delete from a version the caller read (MCP trash_page) is checked in the same queued job as
      // the move: the version, and the bytes on disk even when the file time is the same (#y5k39njn).
      if (options.expectedUpdated !== undefined) {
        const record = this.require(resolved);
        const info = await stat(record.filePath).catch(() => null);
        if ((await this.changedOnDiskSince(record, info)) || !versionMatches(record, options.expectedUpdated, options.writer)) {
          throw conflict("This page changed on disk.");
        }
      }
      const before = this.pages.get(resolved);
      const file = before ? relative(this.root, before.filePath).split(sep).join("/") : resolved;
      const result = options.withRows ? await this.removeWithRowsNow(resolved) : await this.removeNow(resolved);
      await this.logDelete(resolved, file, result.trashId, options.source);
      return result;
    });
  }

  /** #2cj8pk4g: one best-effort line per Trash action in `.gumply/delete-log.jsonl`; never fails the delete. */
  private async logDelete(id: PageId, file: string, trashId: string, source?: string): Promise<void> {
    if (!trashId) return;
    await appendDeleteLog(this.root, { id, file, trashId, source: deleteSource(source) });
  }

  /**
   * #7prbquxu phase 4b (spec/database-tables §7, @lead): the table's undo (and redo), one queued job, all or nothing.
   * Only this base and the rows directly in the folder it owns. `files` go back to an earlier History version of
   * the same file (`to`), each only while it's still at `from` (version and bytes); `drop` moves rows a paste made
   * to the Trash, only while unchanged; `create` brings such rows back from their Trash entry (a redo).
   * Everything is checked before any write: a row changed since or read-only, a missing History version or Trash
   * entry, a name taken, or the rows folder gone refuses the whole step and names the rows. A write failing part
   * way puts back everything already written. Each file's current bytes are kept as a History version first, so
   * the answer's inverse (redo) can always be applied.
   */
  undoDatabaseChange(id: PageId, input: UndoInput): Promise<UndoResult> {
    return this.enqueue(() => this.asDatabaseChange(() => this.undoDatabaseChangeNow(this.resolveId(id), input)));
  }

  private async historyBytes(id: PageId, version: string): Promise<Buffer | null> {
    const dir = historyDir(this.root, id);
    const { entries } = await readHistory(dir).catch(() => ({ entries: [] as HistoryEntry[] }));
    const entry = [...entries].reverse().find((candidate) => candidate.version === version);
    return entry ? readFile(join(dir, entry.file)).catch(() => null) : null;
  }

  private async undoDatabaseChangeNow(id: PageId, input: UndoInput): Promise<UndoResult> {
    const base = this.requireBase(id);
    // The rows folder this database owns by name; scope is checked against it even when it's gone.
    const folder = id.slice(0, -idExtension("base").length);
    const owned = this.ownedRowsOf(base, id) !== null && (await this.folderExists(folder));
    const files = Array.isArray(input?.files) ? input.files : [];
    const drop = Array.isArray(input?.drop) ? input.drop : [];
    const create = Array.isArray(input?.create) ? input.create : [];
    const inRows = (rowId: PageId) => rowId.startsWith(`${folder}/`) && !rowId.slice(folder.length + 1).includes("/");
    const refused: Array<{ id: PageId; title: string }> = [];
    const titleOf = (rowId: PageId) => this.pages.get(rowId)?.title ?? (rowId.split("/").pop() ?? rowId);
    const refuse = (rowId: PageId) => refused.push({ id: rowId, title: titleOf(rowId) });
    // @lead's point 1: only this base and its own rows, each `to` a version of that same file.
    for (const file of files) {
      if (typeof file?.id !== "string" || typeof file.from !== "string" || typeof file.to !== "string") throw badRequest("each file needs id, from and to");
      if (file.id !== id && !inRows(file.id)) throw badRequest(`not this database or one of its rows: ${file.id}`);
    }
    for (const row of drop) {
      if (typeof row?.id !== "string" || typeof row.from !== "string") throw badRequest("each dropped row needs id and from");
      if (!inRows(row.id)) throw badRequest(`not one of this database's rows: ${row.id}`);
    }
    for (const row of create) {
      if (typeof row?.id !== "string" || typeof row.trashId !== "string") throw badRequest("each row to bring back needs id and trashId");
      if (!inRows(row.id)) throw badRequest(`not one of this database's rows: ${row.id}`);
    }
    const writable = async (record: PageRecord) => assertWritable(record.filePath).then(() => true, () => false);
    const unchanged = async (record: PageRecord, from: string) =>
      record.updated === from && !(await this.changedOnDiskSince(record, await stat(record.filePath).catch(() => null)));

    // Check everything first: a row changed since, read-only, a missing History version or Trash entry, a name
    // taken, or the rows folder gone refuses the whole step (the rows named).
    const planned: Array<{ record: PageRecord; from: string; bytes: Buffer }> = [];
    for (const file of files) {
      const record = this.pages.get(file.id);
      const isRow = file.id !== id;
      const bytes = record && (await unchanged(record, file.from)) ? await this.historyBytes(file.id, file.to) : null;
      if (!record || !bytes || (isRow && !owned) || !(await writable(record))) {
        refuse(file.id);
        continue;
      }
      planned.push({ record, from: file.from, bytes });
    }
    const dropping: PageRecord[] = [];
    for (const row of drop) {
      const record = this.pages.get(row.id);
      if (!owned || !record || this.hasChildren(row.id) || !(await unchanged(record, row.from)) || !(await writable(record))) {
        refuse(row.id);
        continue;
      }
      dropping.push(record);
    }
    const bringing: Array<{ entry: TrashEntry; id: PageId }> = [];
    for (const row of create) {
      const entry = /^[A-Za-z0-9-]+$/.test(row.trashId) ? await this.readTrashEntry(row.trashId) : null;
      // A group of rows an undo took out (or, from before groups, one row's own entry).
      const holds =
        entry !== null &&
        (entry.rows ? entry.id === folder && entry.deleted.includes(row.id) : !entry.folder && !entry.with && entry.id === row.id && entry.deleted.length === 1);
      const good =
        owned &&
        holds &&
        (await this.readTrashedRecord(entry!, row.id)) !== null &&
        !this.pages.has(row.id) &&
        !(await pathExists(this.filePathFor(row.id))) &&
        !(await pathExists(join(this.root, row.id)));
      if (!good) {
        refuse(row.id);
        continue;
      }
      bringing.push({ entry: entry!, id: row.id });
    }
    if (refused.length) return { refused, files: [], dropped: [], created: [] };

    // Then write. Each file's current bytes go into History first (redo reads them) and are kept here, so a write
    // failing part way puts everything already written back (@lead's point 2): never a half-undo.
    const written: Array<{ id: PageId; before: string; bytes: Buffer; isBase: boolean }> = [];
    const trashed: Array<{ record: PageRecord; trashId: string }> = [];
    const brought: Array<{ entry: TrashEntry; record: PageRecord }> = [];
    let droppedTo: string | null = null;
    try {
      for (const { record, from, bytes } of planned) {
        const current = await readFile(record.filePath);
        if (record.kind === "base") {
          await this.writeBaseFile(record, bytes.toString("utf8"));
          written.push({ id: record.id, before: from, bytes: current, isBase: true });
          continue;
        }
        await this.versionBeforeWrite(record.filePath, current);
        if (!(await this.putPasteBytesBack(record.id, bytes, from))) throw conflict(`${record.title} changed while it was being undone`);
        written.push({ id: record.id, before: from, bytes: current, isBase: false });
      }
      if (dropping.length) {
        droppedTo = await this.trashRowsForUndo(folder, dropping);
        for (const record of dropping) trashed.push({ record, trashId: droppedTo });
      }
      for (const { entry, id: rowId } of bringing) brought.push({ entry, record: await this.bringRowBackForRedo(entry, rowId) });
    } catch (error) {
      const stuck = await this.putUndoBack(written, trashed, brought);
      console.error(`[gumply] undo in ${id} failed part way; put back${stuck.length ? `, except ${stuck.join(", ")}` : ""}:`, error);
      if (stuck.length) throw conflict(`The undo failed part way, and these couldn't be put back: ${stuck.join(", ")}`);
      // A named refusal from the write phase (#bfy92cu6: a row's name taken meanwhile) keeps its reason.
      const reason = error instanceof VaultError && error.status === 409 ? `${error.message} ` : "";
      throw conflict(`${reason}The undo failed part way; everything was put back as it was.`);
    }
    // Done: the brought rows leave their Trash entries; an entry with nothing left goes.
    const byEntry = new Map<string, { entry: TrashEntry; ids: Set<PageId> }>();
    for (const { entry, record } of brought) {
      const group = byEntry.get(entry.trashId) ?? { entry, ids: new Set<PageId>() };
      group.ids.add(record.id);
      byEntry.set(entry.trashId, group);
    }
    for (const { entry, ids } of byEntry.values()) await this.takeRowsOutOfTrashEntry(entry, ids);
    if (written.length || trashed.length || brought.length) {
      await this.syncFolders();
      this.reindexAll();
    }
    return {
      refused: [],
      files: written.map((file) => ({ id: file.id, before: file.before, after: this.pages.get(file.id)!.updated })),
      dropped: trashed.map(({ record, trashId }) => ({ id: record.id, before: record.updated, trashId })),
      created: brought.map(({ record }) => ({ id: record.id, after: record.updated })),
      base: this.getBase(id),
    };
  }

  /**
   * #7prbquxu phase 4b (@lead's point 3): the rows one table undo drops (and, #f4jkpja6, the new rows of a refused
   * paste) go to the Trash as **one** item, "N rows from People" (never deleted outright; their History stays), as
   * our own write, without a rebuild per row.
   * A redo, or Restore, brings them back. A move failing part way puts the moved rows back and throws.
   */
  private async trashRowsForUndo(folder: PageId, records: readonly PageRecord[]): Promise<string> {
    const trashId = await this.freeTrashId();
    const trashDir = join(this.trashRoot, trashId);
    for (const record of records) await this.snapshotRecord(record, this.historySource, "trash");
    const manifest: TrashManifest = {
      id: folder,
      trashId,
      deleted: records.map((record) => record.id),
      deletedAt: new Date().toISOString(),
      file: folder,
      kind: "rows",
    };
    const moved: Array<{ from: string; to: string }> = [];
    try {
      await mkdir(join(trashDir, folder), { recursive: true });
      await writeAtomic(join(trashDir, "meta.json"), JSON.stringify(manifest, null, 2));
      for (const record of records) {
        const to = join(trashDir, relative(this.root, record.filePath));
        this.markOwnWrite(record.filePath);
        await rename(record.filePath, to);
        moved.push({ from: record.filePath, to });
      }
      // plan/page-ink: the rows keep their ink in the entry too.
      for (const record of records) {
        await trashInk(this.root, trashDir, record.id).catch((error) => console.warn(`[gumply] ink of ${record.id} didn't go to the Trash:`, error));
      }
    } catch (error) {
      for (const { from, to } of moved.reverse()) await rename(to, from).catch(() => undefined);
      await rm(trashDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    for (const record of records) {
      this.pages.delete(record.id);
      this.forgetSessionBytes(record.id);
    }
    await this.logDelete(folder, folder, trashId, "database");
    return trashId;
  }

  /** A redo: one row back from its Trash entry, at its id (checked free); the entry is updated once the whole step is done. */
  private async bringRowBackForRedo(entry: TrashEntry, id: PageId): Promise<PageRecord> {
    const source = resolve(entry.dir, this.trashedFileOf(entry, id));
    const target = this.filePathFor(id);
    this.markOwnWrite(target);
    try {
      // #bfy92cu6: never over a file another app made at this name since the check.
      await moveFileNoReplace(source, target);
    } catch (error) {
      if (isEexist(error)) throw conflict(`“${id.split("/").pop() ?? id}” exists again (made in another app meanwhile).`);
      throw error;
    }
    // plan/page-ink: a row brought back by a redo keeps its ink.
    await restoreInk(entry.dir, this.root, id, id).catch((error) => console.warn(`[gumply] ink of ${id} didn't come back:`, error));
    const record = await this.readRecord(target, id);
    record.parentId = parentOf(id);
    this.pages.set(id, record);
    return record;
  }

  /** Rows a redo brought back leave their Trash entry: it goes when nothing is left, else it lists the rest. */
  private async takeRowsOutOfTrashEntry(entry: TrashEntry, ids: ReadonlySet<PageId>): Promise<void> {
    const rest = entry.deleted.filter((id) => !ids.has(id));
    if (!entry.rows || rest.length === 0) {
      await rm(entry.dir, { recursive: true, force: true }).catch(() => undefined);
      return;
    }
    const file = join(entry.dir, "meta.json");
    try {
      const manifest = JSON.parse(await readFile(file, "utf8")) as TrashManifest;
      manifest.deleted = rest;
      await writeAtomic(file, JSON.stringify(manifest, null, 2));
    } catch (error) {
      console.warn(`[gumply] redo: the Trash entry ${entry.trashId} still lists rows that are back:`, error);
    }
  }

  /** An undo that failed part way: the brought rows back to the Trash, the trashed ones back in place, the written files' bytes back. Returns what couldn't be. */
  private async putUndoBack(
    written: ReadonlyArray<{ id: PageId; bytes: Buffer; isBase: boolean }>,
    trashed: ReadonlyArray<{ record: PageRecord; trashId: string }>,
    brought: ReadonlyArray<{ entry: TrashEntry; record: PageRecord }>,
  ): Promise<string[]> {
    const stuck: string[] = [];
    for (const { entry, record } of [...brought].reverse()) {
      try {
        this.markOwnWrite(record.filePath);
        await rename(record.filePath, resolve(entry.dir, this.trashedFileOf(entry, record.id)));
        this.pages.delete(record.id);
      } catch {
        stuck.push(record.title);
      }
    }
    const trashDirs = new Set<string>();
    for (const { record, trashId } of [...trashed].reverse()) {
      try {
        const trashDir = join(this.trashRoot, trashId);
        trashDirs.add(trashDir);
        this.markOwnWrite(record.filePath);
        // #f4jkpja6: never over a file another app made at the row's name meanwhile (EEXIST: named as stuck).
        await moveFileNoReplace(join(trashDir, relative(this.root, record.filePath)), record.filePath);
        this.pages.set(record.id, await this.readRecord(record.filePath, record.id).then((fresh) => ({ ...fresh, parentId: record.parentId })));
      } catch {
        stuck.push(record.title);
      }
    }
    // The group's entry goes only when every row is back in place.
    if (stuck.length === 0) for (const dir of trashDirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    for (const file of [...written].reverse()) {
      const record = this.pages.get(file.id);
      try {
        if (!record) throw new Error("gone");
        if (file.isBase) await this.writeBaseFile(record, file.bytes.toString("utf8"));
        else if (!(await this.putPasteBytesBack(file.id, file.bytes, record.updated))) throw new Error("changed");
      } catch {
        stuck.push(record?.title ?? file.id);
      }
    }
    if (written.length || trashed.length || brought.length) {
      await this.syncFolders().catch(() => undefined);
      this.reindexAll();
    }
    return stuck;
  }

  /**
   * #7prbquxu phase 4b (@lead): a database op's writes keep each file's bytes before it as a History version,
   * never coalesced into an edit session (reason "database"), so the table's undo can always find them.
   */
  private async asDatabaseChange<T>(work: () => Promise<T>): Promise<T> {
    const saved = this.historyReason;
    this.historyReason = "database";
    try {
      return await work();
    } finally {
      this.historyReason = saved;
    }
  }

  /**
   * #7prbquxu phase 4 (spec/database-tables §1): delete a database and its rows folder together. The folder goes
   * to the Trash first, then the base; their two entries are linked, so the Trash lists one item and restoring
   * it brings both back. A base that owns no folder is an ordinary delete.
   */
  private async removeWithRowsNow(id: PageId): Promise<DeletePageResult> {
    const record = this.require(id);
    const rows = record.kind === "base" ? this.ownedRowsOf(record, id) : null;
    if (!rows || !this.folders.has(rows)) return this.removeNow(id);
    const folder = await this.removeFolderNow(rows);
    let base: DeletePageResult;
    try {
      base = await this.removeNow(id);
    } catch (error) {
      // The base stayed: its rows come back too.
      await this.restoreFolderNow(await this.openTrashEntry(folder.trashId)).catch(() => undefined);
      throw error;
    }
    await this.linkTrashEntries(base.trashId, folder.trashId);
    return { trashId: base.trashId, deleted: [...base.deleted, ...folder.deleted] };
  }

  /** Mark a database's entry and its rows folder's entry as one (their manifests name each other). */
  private async linkTrashEntries(baseTrashId: string, rowsTrashId: string): Promise<void> {
    for (const [trashId, field, other] of [
      [baseTrashId, "with", rowsTrashId],
      [rowsTrashId, "partOf", baseTrashId],
    ] as const) {
      const file = join(this.trashRoot, trashId, "meta.json");
      const manifest = JSON.parse(await readFile(file, "utf8")) as TrashManifest;
      manifest[field] = other;
      // Replaced whole (temp + rename): a torn manifest would hide the entry from the Trash (@opus-hunter's note a).
      await writeAtomic(file, JSON.stringify(manifest, null, 2));
    }
  }

  restore(trashId: string): Promise<RestoreResult> {
    return this.enqueue(() => this.restoreNow(trashId));
  }

  /** Every trash entry Gumply made (D11), newest first (#ppag3ugh). */
  listTrash(): Promise<TrashItem[]> {
    return this.enqueue(() => this.listTrashNow());
  }

  /** A trashed page or board (the entry's top one, or sub-page `id`), read-only. */
  getTrashed(trashId: string, id?: PageId): Promise<TrashedDocument> {
    return this.enqueue(() => this.getTrashedNow(trashId, id));
  }

  /** Delete one trash entry for good. */
  deleteTrashed(trashId: string): Promise<void> {
    return this.enqueue(async () => {
      const entry = await this.openTrashEntry(trashId);
      await rm(entry.dir, { recursive: true, force: true });
      await this.dropTrashedHistory(entry);
      // A database deleted with its rows: they go with it.
      const rows = entry.with ? await this.readTrashEntry(entry.with) : null;
      if (rows) {
        await rm(rows.dir, { recursive: true, force: true });
        await this.dropTrashedHistory(rows);
      }
    });
  }

  /**
   * Delete forever / Empty trash (@lead, D41 follow-up): the pages' version
   * history goes too, unless a live page has that id now (then it's that page's).
   */
  private async dropTrashedHistory(entry: TrashEntry): Promise<void> {
    for (const id of entry.deleted) {
      if (this.pages.has(id)) continue;
      await rm(historyDir(this.root, id), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Empty the trash: every entry Gumply made. Anything else in `.trash/`
   * (e.g. Obsidian's own trashed files) is left alone. Returns the count.
   */
  emptyTrash(): Promise<number> {
    return this.enqueue(async () => {
      const entries = await this.trashEntries();
      const ids = new Set(entries.map((entry) => entry.trashId));
      for (const entry of entries) {
        await rm(entry.dir, { recursive: true, force: true });
        await this.dropTrashedHistory(entry);
      }
      // The count the Trash listed: a database's rows entry is part of its item (#7prbquxu phase 4a, note c).
      return entries.filter((entry) => !(entry.partOf && ids.has(entry.partOf))).length;
    });
  }

  async move(id: PageId, parentId: PageId | null): Promise<Page & { linksNotRewritten?: PageId[] }> {
    await this.renameSettled(this.resolveId(id));
    return this.enqueue(() => this.collectNotRewritten(() => this.moveNow(this.resolveId(id), parentId)));
  }

  // --- whiteboards (D25, spec/api v1.7) -----------------------------------

  getBoard(id: PageId): BoardDocument {
    const resolved = this.resolveId(id);
    const record = this.requireBoard(resolved);
    const fileLinks = this.fileLinksOf(record);
    return { meta: metaOf(record, 0), board: record.board as CanvasBoard, ...(fileLinks ? { fileLinks } : {}) };
  }

  createBoard(input: CreateBoardInput): Promise<BoardDocument> {
    return this.enqueue(() => this.createBoardNow(input));
  }

  async updateBoard(
    id: PageId,
    patch: UpdateBoardInput,
  ): Promise<BoardDocument & { rewrittenPages: PageId[]; conflictBackup?: string; repairBackup?: string }> {
    await this.renameSettled(this.resolveId(id));
    if (patch.title !== undefined && patch.board === undefined) {
      return this.renameInBatches(this.resolveId(id), () => this.collectNotRewritten(() => this.updateBoardNow(this.resolveId(id), patch)), (doc) => doc.meta.id);
    }
    return this.enqueue(() => this.collectNotRewritten(() => this.updateBoardNow(this.resolveId(id), patch)));
  }

  /** #rpugpydh: the page links in a page's frontmatter that count (core `propertyLinks`), in file order. */
  propertyLinksOf(id: PageId): WikiLink[] {
    return this.pages.get(this.resolveId(id))?.propertyLinks?.pages.map((entry) => entry.link) ?? [];
  }

  backlinks(id: PageId): Backlink[] {
    id = this.resolveId(id);
    this.require(id);

    const out: Backlink[] = [];
    let counts: Map<PageId, number> | undefined;
    for (const [sourceId, edges] of this.linkEdges()) {
      if (sourceId === id) continue;
      const edge = edges.find((candidate) => candidate.target === id);
      if (!edge) continue;

      const source = this.pages.get(sourceId);
      if (!source) continue;
      out.push({
        page: metaOf(source, (counts ??= this.childCounts()).get(sourceId) ?? 0),
        snippet: this.linkSnippet(source, edge),
      });
    }

    return out.sort(
      (a, b) => a.page.title.localeCompare(b.page.title) || a.page.id.localeCompare(b.page.id),
    );
  }

  /**
   * Every tag with its occurrences and pages (#9bx3aznb), like Obsidian's
   * tags pane: inline repeats count, each frontmatter entry once, case
   * folded, first spelling (in id order) kept. Nested tags are their own
   * entries; the web app adds them up under their parents.
   */
  tags(): TagCount[] {
    const byKey = new Map<string, { tag: string; count: number; pages: Set<PageId> }>();
    const copies = this.copyIds();
    const records = [...this.pages.values()].filter((record) => !copies.has(record.id)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const record of records) {
      for (const tag of [...record.fmTags, ...this.inlineTags(record)]) {
        const key = tag.toLowerCase();
        let entry = byKey.get(key);
        if (!entry) {
          entry = { tag, count: 0, pages: new Set() };
          byKey.set(key, entry);
        }
        entry.count += 1;
        entry.pages.add(record.id);
      }
    }
    return [...byKey.values()].map((entry) => ({ tag: entry.tag, count: entry.count, pages: [...entry.pages] }));
  }

  /** Inline tags of a page or board text, repeats included; cached until its content changes. */
  private readonly inlineTagCache = new Map<PageId, { content: string; tags: string[] }>();
  private inlineTags(record: PageRecord): string[] {
    const cached = this.inlineTagCache.get(record.id);
    if (cached && cached.content === record.content) return cached.tags;
    const tags = findInlineTags(record.content).map((hit) => hit.tag);
    this.inlineTagCache.set(record.id, { content: record.content, tags });
    if (this.inlineTagCache.size > this.pages.size * 2 + 100) {
      for (const id of this.inlineTagCache.keys()) if (!this.pages.has(id)) this.inlineTagCache.delete(id);
    }
    return tags;
  }

  graph(options: GraphOptions = {}): GraphData {
    const allMetas = this.pageMetas();
    const metaById = new Map(allMetas.map((meta) => [meta.id, meta]));

    let included = new Set<PageId>(metaById.keys());
    const { center, depth } = options;

    if (center !== undefined) {
      if (!metaById.has(center)) throw notFound(`Page not found: ${center}`);
      const radius = depth ?? 1;
      if (!Number.isInteger(radius) || radius < 1 || radius > MAX_GRAPH_DEPTH) {
        throw badRequest(`depth must be an integer between 1 and ${MAX_GRAPH_DEPTH}`);
      }

      included = new Set([center]);
      const adjacency = this.adjacency();
      let frontier: PageId[] = [center];
      for (let level = 0; level < radius; level += 1) {
        const next: PageId[] = [];
        for (const node of frontier) {
          for (const neighbour of adjacency.get(node) ?? []) {
            if (included.has(neighbour)) continue;
            included.add(neighbour);
            next.push(neighbour);
          }
        }
        frontier = next;
      }
    } else if (depth !== undefined) {
      throw badRequest("depth requires center");
    }

    const edges = this.allEdges().filter(
      (edge) => edge.target !== null && included.has(edge.source) && included.has(edge.target),
    );

    const counts = new Map<PageId, number>();
    for (const edge of edges) {
      counts.set(edge.source, (counts.get(edge.source) ?? 0) + 1);
      if (edge.target) counts.set(edge.target, (counts.get(edge.target) ?? 0) + 1);
    }

    const nodes: GraphNode[] = allMetas
      .filter((meta) => included.has(meta.id))
      .map((meta) => ({ ...meta, linkCount: counts.get(meta.id) ?? 0 }));

    const tags = [...new Set(allMetas.flatMap((meta) => meta.tags))].sort((a, b) =>
      a.localeCompare(b),
    );

    // v1.2 ghost nodes: unresolved links from pages in the current view. One
    // pair per source + missing title (case-insensitive); ghosts are not nodes,
    // so they never take part in the BFS above.
    const seenMissing = new Set<string>();
    const unresolved: GraphData["unresolved"] = [];
    for (const edge of this.allEdges()) {
      if (edge.target !== null || !included.has(edge.source)) continue;
      const key = `${edge.source}\u0000${edge.targetTitle.toLowerCase()}`;
      if (seenMissing.has(key)) continue;
      seenMissing.add(key);
      unresolved.push({ source: edge.source, targetTitle: edge.targetTitle });
    }
    unresolved.sort(
      (a, b) => a.source.localeCompare(b.source) || a.targetTitle.localeCompare(b.targetTitle),
    );

    return {
      nodes,
      links: edges.map((edge) => ({ source: edge.source, target: edge.target as PageId })),
      tags,
      unresolved,
      ...(options.attachments ? { attachments: this.attachmentEdges(included) } : {}),
    };
  }

  /** Attachment links per page, cached until the page's content changes. */
  private readonly attachmentLinks = new Map<PageId, { content: string; fromProperties: string; files: number; paths: string[] }>();
  /** A page's resolved attachment links, cached until its content or frontmatter file links change. */
  private attachmentPathsOf(record: PageRecord): string[] {
    const id = record.id;
    // #rpugpydh: a frontmatter value that is one whole file link (`"[[report.pdf]]"`) counts too.
    const fromProperties = record.propertyLinks?.files.map((entry) => entry.name) ?? [];
    const propertyKey = fromProperties.join("\u0000");
    let cached = this.attachmentLinks.get(id);
    if (
      !cached ||
      cached.content !== record.content ||
      cached.fromProperties !== propertyKey ||
      cached.files !== this.fileIndexEpoch
    ) {
      const from = relative(this.root, record.filePath).split(sep).join("/");
      const links = new Set(obsidianFileLinks(record.content, maskCode));
      for (const name of fromProperties) links.add(name);
      const paths = new Set<string>();
      for (const link of links) {
        const path = this.linkIndex.resolve(link, from);
        if (path) paths.add(path);
      }
      // Markdown embeds may be note-relative (`../attachments/x.png`, D23); resolve those
      // against the note, then keep the file's real casing from the link index.
      for (const embed of parseEmbeds(record.content)) {
        if (embed.syntax === "obsidian") continue;
        const resolved = resolveAttachmentHref(record.id, embed.path, (path) => {
          // Compare the exact path: `resolve` also matches by suffix, which
          // would let a deeper `Old/Notes/att/x.png` stand in for root `att/x.png`.
          const found = this.linkIndex.resolve(path, null);
          return found !== null && found.toLowerCase() === path.toLowerCase();
        });
        const path = resolved ? this.linkIndex.resolve(resolved, null) : this.linkIndex.resolve(embed.path, from);
        if (path) paths.add(path);
      }
      cached = { content: record.content, fromProperties: propertyKey, files: this.fileIndexEpoch, paths: [...paths].sort() };
      this.attachmentLinks.set(id, cached);
    }
    return cached.paths;
  }

  /** The page's image cover as a vault path (#6iqdzmnp), or null. */
  private coverPathOf(record: PageRecord): string | null {
    return record.coverLink ? this.linkIndex.resolve(record.coverLink, this.notePathOf(record.id)) : null;
  }

  /** Record the page's image cover from the frontmatter the scan or a save parsed (#6iqdzmnp). */
  private setCoverLink(record: PageRecord, frontmatter: Frontmatter): void {
    const value = (name: string): PropertyValue | undefined => {
      const key = Object.keys(frontmatter).find((candidate) => candidate.toLowerCase() === name);
      return key === undefined ? undefined : (frontmatter[key] as PropertyValue | undefined);
    };
    const raw = value("cover");
    let cover = parseCover(raw);
    // The Banners plugin's key is read only when there is no `cover:` at all (D38, as pageLook does).
    if (cover === null && raw === undefined) cover = parseCover(value("banner"));
    if (cover && cover !== "none" && cover.kind === "image") record.coverLink = cover.link;
    else delete record.coverLink;
  }

  /**
   * v1.19: each included page's links to attachment files (`![[pic.png]]`,
   * `[[report.pdf]]`, `![](attachments/pic.png)`), resolved from that page
   * like Obsidian (#8k4ssrkb). Links to missing files are left out.
   */
  private attachmentEdges(included: ReadonlySet<PageId>): Array<{ source: PageId; path: string }> {
    const out: Array<{ source: PageId; path: string }> = [];
    for (const id of included) {
      const record = this.pages.get(id);
      if (!record) continue;
      for (const path of this.attachmentPathsOf(record)) out.push({ source: id, path });
    }
    if (this.attachmentLinks.size > this.pages.size * 2 + 100) {
      for (const id of this.attachmentLinks.keys()) if (!this.pages.has(id)) this.attachmentLinks.delete(id);
    }
    return out.sort((a, b) => a.source.localeCompare(b.source) || a.path.localeCompare(b.path));
  }

  /**
   * #6iqdzmnp (spec/api v1.37): every page's gallery images — its resolved
   * attachment links plus an image cover — one entry per (image, page), for
   * `queryGallery` to de-duplicate and rank. Conflict copies aren't link
   * sources (D43), so they're left out like the graph.
   */
  async gallerySources(): Promise<GallerySource[]> {
    return this.enqueue(async () => {
      const copies = this.copyIds();
      const out: GallerySource[] = [];
      for (const record of this.pages.values()) {
        if ((record.kind ?? "page") !== "page" || copies.has(record.id)) continue;
        const paths = new Set(this.attachmentPathsOf(record).filter((path) => GALLERY_IMAGE.test(path)));
        const cover = this.coverPathOf(record);
        if (cover) paths.add(cover);
        if (paths.size === 0) continue;
        const page = { id: record.id, title: record.title, updated: record.updated, tags: record.tags };
        for (const path of paths) out.push({ path, pages: [page] });
      }
      return out;
    });
  }

  /** An opaque version of what the gallery shows (#6iqdzmnp): moves when pages or files change. */
  get galleryVersion(): string {
    // `pageRevision` covers edits to existing pages (an embed, cover or tag):
    // `pages.generation` only moves when the set of files changes.
    return `${this.pages.generation}:${this.pageRevision}:${this.fileIndexEpoch}:${this.indexGeneration}`;
  }

  /**
   * D13 full-text search, ranked (score, then title), one page of results at
   * a time (#g95wkd9y): every page is scored, but metas and snippets are only
   * built for the returned slice. `cursor` is the opaque value from the
   * previous page's `nextCursor` (an offset into the ranking).
   */
  search(query: string, options: SearchOptions = {}): SearchResult[] {
    return this.searchPage(query, options).items;
  }

  /** `search`, with the cursor of the next page when more results follow. */
  searchPage(query: string, options: SearchOptions = {}): SearchPage {
    const trimmed = query.trim();
    if (trimmed.length === 0) return { items: [] };
    // Accent folding on both sides (#zme2huzj item 4): "cafe" finds "Café".
    const needle = foldAccents(trimmed);
    // Titles match with `-`, `_` and spaces as one, so "meeting notes" finds
    // a plain note `meeting-notes` (#bayuasqq), as Obsidian's search does.
    const fold = (value: string) => foldAccents(value).replace(/[-_\s]+/g, " ").trim();
    const titleNeedle = fold(trimmed);

    const hits: Array<{ record: PageRecord; text: string; around: string; context?: string; score: number }> = [];
    for (const record of this.pages.values()) {
      if (options.kinds && !options.kinds.includes(record.kind ?? "page")) continue;
      const title = fold(record.title);
      let titleScore = 0;
      if (title === titleNeedle) titleScore = 100;
      else if (title.startsWith(titleNeedle)) titleScore = 80;
      else if (title.includes(titleNeedle)) titleScore = 60;

      // Plain words also match a page's folder segments ("recipe" → Recipes/)
      // and its tags without the `#` (#zme2huzj item 2), at a word start
      // only: "ipe" and "es/so" must not match. They rank below titles and
      // above body matches.
      const segments = record.id.split("/").slice(0, -1);
      const folderMatch = segments.some((segment) => startsAtWord(segment, needle));
      const matchedTag = record.tags.find((tag) => startsAtWord(tag, needle)) ?? "";
      const folder = segments.join("/");
      const contextScore = folderMatch || matchedTag.length > 0 ? 40 : 0;

      // #6zifz7da: match what the page reads as, not its Markdown, so a
      // phrase across formatting or a link is found; snippets are plain too.
      // `folded`/`foldedLinks` are cached per content version: folding a
      // large vault's text on every query made a 10k-page search ~5x slower.
      const { text, folded, foldedLinks, links } = this.searchText(record);
      const inText = countOccurrences(folded, needle);
      // Pasted URLs and link targets stay searchable ("figma.com").
      const linkHits = links.filter((_, index) => foldedLinks[index]!.includes(needle));
      const occurrences = inText + linkHits.length;
      if (titleScore === 0 && contextScore === 0 && occurrences === 0) continue;

      const bodyBoost = Math.min(occurrences, 10);
      // The snippet is always plain text: around the hit, or around the text
      // of the link whose URL matched. A folder/tag-only hit shows its path/tag.
      const around = inText > 0 ? trimmed : (linkHits[0]?.text ?? "");
      const context = titleScore === 0 && occurrences === 0 ? (folderMatch ? folder : matchedTag) : "";
      hits.push({
        record,
        text,
        around,
        ...(context.length > 0 ? { context } : {}),
        score: titleScore > 0 ? titleScore + bodyBoost : contextScore > 0 ? contextScore : bodyBoost + 1,
      });
    }
    hits.sort((a, b) => b.score - a.score || a.record.title.localeCompare(b.record.title));

    // D43: a conflict copy goes right after its page when the page is a hit too
    // (one grouping pass, one emit pass); a copy whose page isn't a hit keeps its rank.
    // Paging runs on this final order, so the cursor stays stable.
    const copies = this.conflictNames();
    const hitIds = new Set(hits.map((hit) => hit.record.id));
    const copiesOf = new Map<PageId, typeof hits>();
    for (const hit of hits) {
      const of = copies.get(hit.record.id)?.of;
      if (typeof of === "string" && hitIds.has(of)) {
        const list = copiesOf.get(of);
        if (list) list.push(hit);
        else copiesOf.set(of, [hit]);
      }
    }
    const ordered: typeof hits = [];
    // Emit a hit, then its copies, then their copies (a copy of a copy, #3jkf2gf6): every hit once.
    const emit = (root: (typeof hits)[number]) => {
      const stack = [root];
      while (stack.length > 0) {
        const hit = stack.pop()!;
        ordered.push(hit);
        const own = copiesOf.get(hit.record.id);
        if (own) for (let index = own.length - 1; index >= 0; index -= 1) stack.push(own[index]!);
      }
    };
    for (const hit of hits) {
      const of = copies.get(hit.record.id)?.of;
      if (typeof of === "string" && hitIds.has(of)) continue;
      emit(hit);
    }

    const start = Math.max(0, Math.floor(Number(options.cursor ?? 0)) || 0);
    const limit = Math.min(Math.max(Math.floor(options.limit ?? SEARCH_LIMIT) || SEARCH_LIMIT, 1), SEARCH_LIMIT_MAX);
    const page = ordered.slice(start, start + limit);
    const counts = page.length > 0 ? this.childCounts() : new Map<PageId, number>();
    const items = page.map((hit) => this.searchItem(hit, counts, copies));
    return start + limit < ordered.length ? { items, nextCursor: String(start + limit) } : { items };
  }

  /** One returned result: its meta and snippet (built only for the page returned); D43 marks a conflict copy. */
  private searchItem(
    hit: { record: PageRecord; text: string; around: string; context?: string; score: number },
    counts: ReadonlyMap<PageId, number>,
    copies: ReadonlyMap<PageId, { of: PageId | null }>,
  ): SearchResult {
    const page = metaOf(hit.record, counts.get(hit.record.id) ?? 0);
    const copy = copies.get(hit.record.id);
    if (copy) page.conflictOf = copy.of;
    return {
      page,
      snippet: hit.context !== undefined ? hit.context : makeSnippet(hit.text, hit.around, 80),
      score: hit.score,
    };
  }

  /** Plain text and link targets of a page for search, cached until its content changes. */
  private readonly searchTexts = new Map<
    PageId,
    { content: string; text: string; folded: string; links: MarkdownLink[]; foldedLinks: string[] }
  >();
  private searchText(record: PageRecord): { text: string; folded: string; links: MarkdownLink[]; foldedLinks: string[] } {
    const cached = this.searchTexts.get(record.id);
    if (cached && cached.content === record.content) return cached;
    // Boards: `content` is already plain board text (canvasText) apart from
    // the Markdown inside stickies, which plainText handles the same way.
    const text = plainText(record.content);
    const links = markdownLinks(record.content);
    const entry = {
      content: record.content,
      text,
      folded: foldAccents(text),
      links,
      foldedLinks: links.map((link) => foldAccents(link.target)),
    };
    // B2 lazy mode: search builds each page's text for the request and keeps
    // none of them, so a search over 10k notes cannot grow the heap.
    if (this.lazyIndex) return entry;
    this.searchTexts.set(record.id, entry);
    if (this.searchTexts.size > this.pages.size * 2 + 100) {
      for (const id of this.searchTexts.keys()) if (!this.pages.has(id)) this.searchTexts.delete(id);
    }
    return entry;
  }

  private resolveId(id: PageId): PageId {
    let current = id;
    const seen = new Set<PageId>();
    // A real page always wins over a stale redirect for the same id.
    while (!this.pages.has(current) && !this.folders.has(current) && this.redirects.has(current) && !seen.has(current)) {
      seen.add(current);
      current = this.redirects.get(current) as PageId;
    }
    return current;
  }

  private addRedirect(from: PageId, to: PageId): void {
    if (from === to) return;
    this.redirects.set(from, to);
    // Keep chains short: everything that pointed at `from` now points at `to`.
    for (const [key, value] of [...this.redirects]) {
      if (value === from) this.redirects.set(key, to);
    }
  }

  // --- mutations ---------------------------------------------------------

  private async createNow(input: CreatePageInput): Promise<Page> {
    let title = typeof input.title === "string" ? input.title.trim() : "";
    if (title.length === 0) throw badRequest("title is required");
    if (title.length > MAX_TITLE_LENGTH) {
      throw badRequest(`title is too long (max ${MAX_TITLE_LENGTH} characters)`);
    }

    const content = input.content ?? "";
    if (typeof content !== "string") throw badRequest("content must be a string");
    if (content.length > MAX_CONTENT_LENGTH) throw badRequest("content is too large");

    const parentId = input.parentId ?? null;
    if (parentId !== null) {
      if (typeof parentId !== "string" || !isValidPageId(parentId)) {
        throw badRequest("parentId must be a valid page id or null");
      }
      this.requireParent(parentId);
    }

    const icon = typeof input.icon === "string" && input.icon.trim().length > 0
      ? input.icon.trim()
      : undefined;

    const baseId = childPageId(parentId, title);
    const id = await this.freeId(baseId);
    // #hazfav7a (@lead: creating keeps "X 2", title included): a taken name gives the next free one, and the title
    // follows it ("Pantry 2"), so the new page doesn't look the same as the one it's next to. A title only changed
    // to fit a file name ("a/b" → "a-b") stays as typed.
    if (id !== baseId && id.startsWith(baseId)) title = `${title}${id.slice(baseId.length)}`;
    this.redirects.delete(id);
    // #bg7c9bzk: strictly increasing within this process, so rows made in one go (a paste) keep their order by
    // `created:` even inside one millisecond.
    const createdMs = Math.max(Date.now(), this.lastCreatedMs + 1);
    this.lastCreatedMs = createdMs;
    const now = new Date(createdMs).toISOString();
    const filePath = this.filePathFor(id);

    if (input.template !== undefined) {
      if (typeof input.template !== "string") throw badRequest("template must be a page id");
      // v0.7 C: the template's own frontmatter keys, order and comments stay as
      // the template wrote them (e.g. `created: {{date}}`); Gumply only adds
      // the title, and tags/created/updated when the template has none.
      const seed = await this.renderTemplateFile(input.template, title, new Date());
      const parsed = parseFrontmatter(seed);
      const keys = Object.keys(parsed.frontmatter);
      const changes = [
        "title",
        ...(icon ? ["icon"] : []),
        ...(frontmatterKey(keys, "tags") === undefined ? ["tags"] : []),
        ...["created", "updated"].filter((key) => !(key in parsed.frontmatter)),
      ];
      await this.writePage(
        filePath,
        { title, ...(icon ? { icon } : {}), tags: [], created: now, updated: now },
        parsed.content,
        changes,
        undefined,
        seed,
      );
      const fromTemplate = await this.readRecord(filePath, id);
      fromTemplate.parentId = parentId;
      this.pages.set(id, fromTemplate);
      this.refreshTags(fromTemplate);
      this.reindexAll();
      return this.get(id);
    }

    // #bg7c9bzk (#faqr8pj9's #20, @lead): a row a database makes (its parent is a database's own rows folder)
    // writes `title:` only when the file name can't carry the title, and never `tags: []`, so Obsidian shows no
    // empty properties on every row. Plain pages are unchanged.
    const isRow = parentId !== null && this.ownerOfRowsFolder(parentId) !== null;
    const titleKey = !isRow || titleFromId(id) !== title;
    const { mtimeMs: fileMtimeMs } = await this.writePage(
      filePath,
      { ...(titleKey ? { title } : {}), ...(icon ? { icon } : {}), ...(isRow ? {} : { tags: [] }), created: now, updated: now },
      content,
    );

    const record: PageRecord = {
      id,
      title,
      tags: [],
      parentId,
      created: now,
      // #2xx3uae4: what a later read of this file reports, not `now` alone.
      updated: writtenVersion(now, fileMtimeMs),
      content: noteBody(content),
      filePath,
      fileMtimeMs,
      fmTags: [],
      explicitTitle: titleKey,
      createdInFile: true,
      kind: "page",
    };
    if (icon) record.icon = icon;

    this.pages.set(id, record);
    this.refreshTags(record);
    this.reindexAll();
    return this.get(id);
  }

  private async createBoardNow(input: CreateBoardInput): Promise<BoardDocument> {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (title.length === 0) throw badRequest("title is required");
    if (title.length > MAX_TITLE_LENGTH) {
      throw badRequest(`title is too long (max ${MAX_TITLE_LENGTH} characters)`);
    }
    const parentId = input.parentId ?? null;
    if (parentId !== null) {
      if (typeof parentId !== "string" || !isValidPageId(parentId)) {
        throw badRequest("parentId must be a valid page id or null");
      }
      this.requireParent(parentId);
    }
    const icon = typeof input.icon === "string" && input.icon.trim().length > 0 ? input.icon.trim() : undefined;

    const id = await this.freeId(childPageId(parentId, title), "whiteboard");
    this.redirects.delete(id);
    const filePath = this.filePathFor(id);
    // #ux5cukze: a collision suffix belongs to the title too, so three new
    // boards read "Untitled whiteboard", "… 2", "… 3" in the tree, not the
    // same label three times.
    const stem = boardStem(id);
    const segment = pageSegment(title);
    const suffix =
      stem.toLowerCase().startsWith(segment.toLowerCase()) && / \d+$/.test(stem.slice(segment.length))
        ? stem.slice(segment.length)
        : "";
    // #2gyhwfjh: a board created with content is written once, so no empty first version lands in its history.
    let start = emptyCanvas(icon ? { icon } : undefined);
    if (input.content !== undefined) {
      try {
        start = parseCanvas(JSON.stringify(input.content));
      } catch (error) {
        throw badRequest(error instanceof Error ? error.message : "Invalid board");
      }
      if (icon) start = withCanvasMeta(start, { icon });
    }
    const board = withBoardTitle(start, `${title}${suffix}`, stem);
    await mkdir(dirname(filePath), { recursive: true });
    // #eq2ug2vr: a trashed board of this name keeps its history; this new one starts its own (as pages do).
    await this.freshHistory(filePath);
    await writeFile(filePath, serializeCanvas(board), { encoding: "utf8", flag: "wx" });
    const record = await this.readBoardRecord(filePath, id);
    record.parentId = parentId;
    this.pages.set(id, record);
    this.refreshTags(record);
    this.reindexAll();
    return this.getBoard(id);
  }

  /**
   * Save a board (and/or rename it, set icon/tags). Conditional like pages
   * (D22): a file changed on disk is a 409 unless `force` (Keep mine), which
   * backs up the disk version first.
   */
  private async updateBoardNow(
    id: PageId,
    patch: UpdateBoardInput,
  ): Promise<BoardDocument & { rewrittenPages: PageId[]; conflictBackup?: string; repairBackup?: string }> {
    let record = this.requireBoard(id);

    let info;
    try {
      info = await stat(record.filePath);
    } catch {
      info = null;
    }
    // #2wjvk3br: a moved mtime with the same content (a touch the watcher hasn't processed yet) isn't a change.
    const mtimeChanged = await this.changedOnDiskSince(record, info);
    const versionChanged = !versionMatches(record, patch.expectedUpdated, patch.writer);
    let conflictBackup: string | undefined;
    if (mtimeChanged || versionChanged) {
      if (!patch.force) throw conflict("This whiteboard changed on disk.");
      conflictBackup = await this.backupConflict(record, { visible: true });
    }

    // Validate the new board through the same parser the files go through.
    let board = record.board as CanvasBoard;
    if (patch.board !== undefined) {
      if (typeof patch.board !== "object" || patch.board === null || Array.isArray(patch.board)) {
        throw badRequest("board must be a JSON Canvas object");
      }
      const text = JSON.stringify(patch.board);
      if (text.length > MAX_CONTENT_LENGTH) throw badRequest("board is too large");
      try {
        board = parseCanvas(text);
      } catch (error) {
        throw badRequest(error instanceof Error ? error.message : "Invalid board");
      }
    }
    if (patch.icon !== undefined || patch.tags !== undefined) {
      if (patch.icon !== undefined && patch.icon !== null && typeof patch.icon !== "string") {
        throw badRequest("icon must be a string or null");
      }
      board = withCanvasMeta(board, {
        ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
        ...(patch.tags !== undefined ? { tags: normalizeTags(patch.tags).slice(0, MAX_TAGS) } : {}),
      });
    }

    const previousTitle = record.title;
    const nextTitle = patch.title === undefined ? record.title : String(patch.title).trim();
    if (nextTitle.length === 0) throw badRequest("title must not be empty");
    if (nextTitle.length > MAX_TITLE_LENGTH) {
      throw badRequest(`title is too long (max ${MAX_TITLE_LENGTH} characters)`);
    }
    const titleChanged = nextTitle !== previousTitle;
    const beforeMetas = titleChanged ? this.pageMetas() : [];

    // D20: the file name follows the title; the id keeps `.canvas`. The full
    // title is (re)applied to `gumply.title` on every save, so a client that
    // drops the key can't lose it (#phvu6zt9).
    const targetId = titleChanged ? await this.renameTarget(id, record.parentId, nextTitle, "whiteboard", true) : id;
    board = withBoardTitle(board, nextTitle, boardStem(targetId));

    const replaced = record.updated;
    const repairBackup = await this.saveBoardRecord(record, board, {
      minimal: patch.minimal !== undefined && patch.minimal !== false,
      ...(typeof patch.minimal === "object" ? { base: patch.minimal.base } : {}),
    });
    if (patch.writer) record.ownWrite = { version: record.updated, replaced, writer: patch.writer };
    else delete record.ownWrite;

    const rewrittenPages: PageId[] = [];
    if (titleChanged) {
      if (targetId !== id) {
        rewrittenPages.push(...(await this.relocateNow(id, targetId)));
        record = this.pages.get(targetId) ?? record;
      }
      record.title = nextTitle;
      rewrittenPages.push(...(await this.rewriteLinksTo(id, record, previousTitle, beforeMetas)));
      this.reindexAfterRename(id, record);
    } else {
      this.recomputeSource(id);
    }

    return {
      ...this.getBoard(targetId),
      rewrittenPages: [...new Set(rewrittenPages)].sort((a, b) => a.localeCompare(b)),
      ...(conflictBackup ? { conflictBackup } : {}),
      ...(repairBackup ? { repairBackup } : {}),
    };
  }

  /**
   * Write a board file atomically and refresh its record. When the file had
   * entries a board can't keep (or wasn't valid JSON Canvas), the original is
   * copied to `.gumply/conflicts/` first, once. Returns that backup path.
   *
   * `minimal` (#3c86ify2, D37): link rewrites, folder moves and MCP
   * `add_to_board` change only the strings that changed (and append new
   * nodes) in the file's own layout. Anything else, a repaired board, or a
   * file that no longer matches the record, is written whole as before.
   */
  private async saveBoardRecord(
    record: PageRecord,
    board: CanvasBoard,
    /** `folders` (#gnfwib93): the batch that syncs the folder (see `AtomicWriteOptions.folders`). */
    options: { minimal?: boolean; base?: string; folders?: FolderSyncs } = {},
  ): Promise<string | undefined> {
    await assertWritable(record.filePath);
    let repairBackup: string | undefined;
    let text: string | null = null;
    if (options.minimal && !record.boardRepaired && record.board) {
      const raw = options.base ?? (await readFile(record.filePath, "utf8").catch(() => null));
      text = raw === null ? null : patchCanvasFile(raw, record.board, board);
    }
    if (record.boardRepaired) {
      repairBackup = await this.backupConflict(record);
      record.boardRepaired = false;
    }
    let stats!: import("node:fs").Stats;
    const next = text ?? serializeCanvas(board);
    await mkdir(dirname(record.filePath), { recursive: true });
    await writeAtomic(record.filePath, next, {
      beforeRename: async (temporary) => {
        // Stat the temp before the rename: the path's stat after it could be
        // another program's file (see statAfterRename, #a76d3php).
        stats = await stat(temporary);
        const previous = await readFile(record.filePath).catch(() => null);
        if (previous !== null && !previous.equals(Buffer.from(next, "utf8"))) await this.versionBeforeWrite(record.filePath, previous);
        if (previous === null) await this.freshHistory(record.filePath);
        this.markOwnWrite(record.filePath);
      },
      folders: options.folders,
    });
    await this.rememberWrite(record.filePath, next);
    stats = await statAfterRename(record.filePath, stats, next);
    this.noteBytes(record.filePath, stats.mtimeMs, next, true);
    const meta = canvasMeta(board);
    record.board = board;
    record.content = canvasText(board);
    record.fileMtimeMs = stats.mtimeMs;
    record.updated = mtimeVersion(stats.mtimeMs);
    record.fmTags = normalizeTags(meta.tags);
    if (meta.icon) record.icon = meta.icon;
    else delete record.icon;
    this.refreshTags(record);
    return repairBackup;
  }

  // --- database views (D34, spec/api-bases) ------------------------------

  getBase(id: PageId): BaseDocument {
    const record = this.requireBase(this.resolveId(id));
    const meta = metaOf(record, 0);
    try {
      return { meta, config: parseBase(record.baseSource ?? "") };
    } catch (error) {
      return { meta, config: { views: [] }, error: error instanceof Error ? error.message : "Invalid base" };
    }
  }

  createBase(input: CreateBaseInput): Promise<BaseDocument> {
    return this.enqueue(() => this.createBaseNow(input));
  }

  /**
   * #7prbquxu (spec/database-tables §4, @opus-hunter's and @lead's reviews): rename or delete a property in
   * every row of an owned database and in its `.base`, in one queued job. The rows are each page directly
   * in its rows folder whose frontmatter has the key (even empty), each through the ordinary properties
   * patch from its current version, so a write another app made meanwhile (even with the same size and
   * time) is refused for that row. The `.base` (checked against `expectedUpdated` before any write) then
   * renames or drops the column in only the lines that name it.
   * A rename is all or nothing: a name some row already has stops it before any write; any refusal or
   * error on a row, or a base changed meanwhile, puts the renamed rows back and leaves the base. A row
   * that can't be put back is returned as `stuck`. A delete that a row refuses keeps the column.
   */
  changeOwnedRowsProperty(
    id: PageId,
    change: { rename: { from: string; to: string } } | { remove: string },
    options: { expectedUpdated?: string; writer?: string } = {},
  ): Promise<OwnedRowsChange> {
    return this.enqueue(() => this.asDatabaseChange(() => this.changeOwnedRowsPropertyNow(this.resolveId(id), change, options)));
  }

  private async changeOwnedRowsPropertyNow(
    id: PageId,
    change: { rename: { from: string; to: string } } | { remove: string },
    options: { expectedUpdated?: string; writer?: string },
  ): Promise<OwnedRowsChange> {
    const base = this.requireBase(id);
    const folder = this.ownedRowsOf(base, id);
    if (folder === null) throw badRequest("This database view doesn't own a rows folder.");
    const key = "rename" in change ? change.rename.from : change.remove;
    const to = "rename" in change ? change.rename.to : null;
    if (!isValidPropertyKey(key) || (to !== null && !isValidPropertyKey(to))) throw badRequest("not a property name");
    const baseUnchanged = async () =>
      !(await this.changedOnDiskSince(base, await stat(base.filePath).catch(() => null))) &&
      versionMatches(base, options.expectedUpdated, options.writer);
    if (!(await baseUnchanged())) throw conflict("This database view changed on disk.");
    let config: BaseConfig;
    try {
      config = parseBase(base.baseSource ?? "");
    } catch (error) {
      if (error instanceof BaseParseError) throw badRequest(`This base file isn't valid YAML: ${error.message}`);
      throw error;
    }

    const prefix = `${folder}/`;
    const rows: PageRecord[] = [];
    const clash: PageRecord[] = [];
    for (const [rowId, record] of this.pages) {
      if ((record.kind ?? "page") !== "page" || !rowId.startsWith(prefix) || rowId.slice(prefix.length).includes("/")) continue;
      let present: Set<string>;
      try {
        present = new Set(frontmatterKeys(parseNoteTemplate(await readFile(record.filePath, "utf8")).yaml));
      } catch {
        continue;
      }
      if (!present.has(key)) continue;
      rows.push(record);
      if (to !== null && present.has(to)) clash.push(record);
    }
    const named = (records: PageRecord[]) => records.map((record) => ({ id: record.id, title: record.title }));
    const answer = (result: Omit<OwnedRowsChange, "base">): OwnedRowsChange => ({ ...result, base: this.getBase(id) });
    if (clash.length) return answer({ changed: [], skipped: [], clash: named(clash), stuck: [], files: [] });

    const changed: Array<{ id: PageId; updated: string; before: string }> = [];
    const skipped: PageRecord[] = [];
    for (const record of rows) {
      try {
        const patch = to !== null ? { rename: [{ from: key, to }] } : { remove: [key] };
        const before = record.updated;
        const page = await this.updateNow(record.id, { properties: patch, expectedUpdated: record.updated });
        changed.push({ id: page.id, updated: page.updated, before });
      } catch (error) {
        // Any error (a refusal, a lock, I/O): this row didn't change. One the store didn't expect is logged.
        if (!(error instanceof VaultError)) console.warn(`[gumply] database column change: ${record.id} failed:`, error);
        skipped.push(record);
      }
    }

    const next = to !== null ? renameKeyInConfig(config, key, to) : dropKeyFromConfig(config, key);
    const text = updateBaseSource(base.baseSource ?? "", next);
    let baseFile: { id: PageId; before: string; after: string } | null = null;
    const writeBase = async (): Promise<boolean> => {
      if (text === base.baseSource) return true;
      if (!(await baseUnchanged())) return false;
      try {
        const replaced = base.updated;
        await this.writeBaseFile(base, text);
        baseFile = { id: base.id, before: replaced, after: base.updated };
        if (options.writer) base.ownWrite = { version: base.updated, replaced, writer: options.writer };
        else delete base.ownWrite;
        return true;
      } catch (error) {
        if (!(error instanceof VaultError)) console.warn(`[gumply] database column change: writing ${base.id} failed:`, error);
        return false;
      }
    };

    if (to === null) {
      // A delete: the column goes only when every row lost the key.
      const baseWritten = skipped.length === 0 ? await writeBase() : false;
      return answer({
        changed: changed.map((row) => row.id),
        skipped: named(skipped),
        clash: [],
        stuck: [],
        files: filesOf(changed, baseFile),
        ...(skipped.length === 0 && !baseWritten ? { baseRefused: true } : {}),
      });
    }
    const baseWritten = skipped.length === 0 && (await writeBase());
    if (baseWritten) return answer({ changed: changed.map((row) => row.id), skipped: [], clash: [], stuck: [], files: filesOf(changed, baseFile) });
    // All or nothing: the rows already renamed go back. One that can't (changed again, locked, an error)
    // keeps the new name and is named, so nothing is silently half-renamed (@lead).
    const stuck: PageRecord[] = [];
    for (const row of changed) {
      try {
        await this.updateNow(row.id, { properties: { rename: [{ from: to, to: key }] }, expectedUpdated: row.updated });
      } catch (error) {
        if (!(error instanceof VaultError)) console.warn(`[gumply] database column change: putting ${row.id} back failed:`, error);
        const record = this.pages.get(row.id);
        if (record) stuck.push(record);
      }
    }
    return answer({ changed: [], skipped: named(skipped), clash: [], stuck: named(stuck), files: [], ...(skipped.length === 0 ? { baseRefused: true } : {}) });
  }

  /**
   * #7prbquxu phase 2 (spec/database-tables §5, @lead): a block pasted into an owned database, in one
   * queued job. Existing rows get their values set (each from the version the table showed, so a row
   * another app changed since refuses, even at the same size and time once #vqm6gqpu's byte check is in); then new rows are made in the rows folder with theirs. All or nothing: on
   * any refusal or error, the rows already set get their old values back (keys they didn't have are
   * removed again) and the new rows go to the Trash; the refused rows are named, and any that can't be
   * put back are `stuck`.
   */
  pasteIntoOwnedRows(
    id: PageId,
    input: { rows: Array<{ id?: PageId; title?: string; set: Record<string, PropertyValue>; expectedUpdated?: string }>; columns?: PasteColumns },
    options: { expectedUpdated?: string; writer?: string } = {},
  ): Promise<OwnedRowsPaste> {
    return this.enqueue(() => this.asDatabaseChange(() => this.pasteIntoOwnedRowsNow(this.resolveId(id), input, options)));
  }

  private async pasteIntoOwnedRowsNow(
    id: PageId,
    input: { rows: Array<{ id?: PageId; title?: string; set: Record<string, PropertyValue>; expectedUpdated?: string }>; columns?: PasteColumns },
    options: { expectedUpdated?: string; writer?: string },
  ): Promise<OwnedRowsPaste> {
    const base = this.requireBase(id);
    const folder = this.ownedRowsOf(base, id);
    if (folder === null) throw badRequest("This database view doesn't own a rows folder.");
    if (!input || !Array.isArray(input.rows) || input.rows.length === 0) throw badRequest("rows must be a non-empty list");
    if (input.rows.length > MAX_PASTE_ROWS) throw badRequest(`at most ${MAX_PASTE_ROWS} rows in one paste`);
    if ((await this.changedOnDiskSince(base, await stat(base.filePath).catch(() => null))) || !versionMatches(base, options.expectedUpdated, options.writer)) {
      throw conflict("This database view changed on disk.");
    }
    const prefix = `${folder}/`;
    const existing: Array<{ record: PageRecord; set: Record<string, PropertyValue>; expected: string }> = [];
    const fresh: Array<{ title: string; set: Record<string, PropertyValue> }> = [];
    const given = new Set<PageId>();
    for (const row of input.rows) {
      if (!row || typeof row.set !== "object" || row.set === null || Array.isArray(row.set)) throw badRequest("each row needs a set object");
      for (const key of Object.keys(row.set)) {
        if (!isValidPropertyKey(key) || HEADER_KEYS.includes(key)) throw badRequest(`not a property name: ${key}`);
      }
      if (row.id !== undefined) {
        const record = this.pages.get(this.resolveId(row.id));
        if (!record || (record.kind ?? "page") !== "page" || !record.id.startsWith(prefix) || record.id.slice(prefix.length).includes("/")) {
          throw badRequest(`not a row of this database: ${row.id}`);
        }
        // Required (@opus-hunter): values are set over the version the table showed, never blind and never
        // over a newer outside edit.
        if (typeof row.expectedUpdated !== "string") throw badRequest(`an existing row needs the version it was read at (expectedUpdated): ${row.id}`);
        if (given.has(record.id)) throw badRequest(`a row is given twice: ${record.id}`);
        given.add(record.id);
        existing.push({ record, set: row.set, expected: row.expectedUpdated });
      } else {
        const title = typeof row.title === "string" ? row.title.trim() : "";
        if (!title) throw badRequest("a new row needs a title");
        fresh.push({ title, set: row.set });
      }
    }

    // The new columns are checked before any write too (@opus-hunter): each key, and that the view still exists
    // (it may have been renamed elsewhere while the preview was open).
    if (input.columns) {
      for (const key of input.columns.keys) if (!isValidPropertyKey(key) || HEADER_KEYS.includes(key)) throw badRequest(`not a property name: ${key}`);
      for (const [key, select] of Object.entries(input.columns.selects ?? {})) {
        if (!isValidPropertyKey(key) || HEADER_KEYS.includes(key)) throw badRequest(`not a property name: ${key}`);
        if (select?.kind !== "select" && select?.kind !== "multiselect") throw badRequest(`not a Select kind for ${key}`);
        if (!Array.isArray(select.values) || select.values.some((value) => typeof value !== "string")) throw badRequest(`Select values for ${key} must be text`);
        if (new Set(select.values.filter((value) => value !== "")).size > MAX_PASTE_OPTIONS) {
          throw badRequest(`a paste makes at most ${MAX_PASTE_OPTIONS} options for ${key}`);
        }
      }
      let config: BaseConfig;
      try {
        config = parseBase(base.baseSource ?? "");
      } catch (error) {
        if (error instanceof BaseParseError) throw badRequest(`This base file isn't valid YAML: ${error.message}`);
        throw error;
      }
      if (!config.views.some((item) => item.name === input.columns!.view)) throw badRequest(`no view named ${input.columns.view}`);
    }

    const named = (records: Array<{ id: PageId; title: string }>) => records.map((record) => ({ id: record.id, title: record.title }));
    const refused: Array<{ id: PageId; title: string }> = [];
    // Each set row's bytes before the paste, to put back exactly (D37), and the version our write left.
    const done: Array<{ id: PageId; updated: string; bytes: Buffer; before: string }> = [];
    for (const { record, set, expected } of existing) {
      try {
        const bytes = await readFile(record.filePath);
        const before = record.updated;
        const page = await this.updateNow(record.id, { properties: { set }, expectedUpdated: expected });
        done.push({ id: page.id, updated: page.updated, bytes, before });
      } catch (error) {
        if (!(error instanceof VaultError)) console.warn(`[gumply] database paste: ${record.id} failed:`, error);
        refused.push({ id: record.id, title: record.title });
        // The paste is refused anyway: write no more rows (fewer to put back).
        break;
      }
    }
    // Each new row with the version this job's last write left it at.
    const created: Array<{ id: PageId; title: string; updated: string }> = [];
    if (refused.length === 0) {
      for (const row of fresh) {
        let made: Page | null = null;
        try {
          made = await this.createNow({ title: row.title, parentId: folder });
          const entry = { id: made.id, title: made.title, updated: made.updated };
          created.push(entry);
          if (Object.keys(row.set).length) entry.updated = (await this.updateNow(made.id, { properties: { set: row.set }, expectedUpdated: made.updated })).updated;
        } catch (error) {
          if (!(error instanceof VaultError)) console.warn(`[gumply] database paste: a new row "${row.title}" failed:`, error);
          refused.push({ id: made?.id ?? row.title, title: row.title });
          break;
        }
      }
    }
    // New columns (a paste's headers): added to the view's order in the same job, after the rows.
    let baseRefused = false;
    let baseFile: UndoFile | null = null;
    if (refused.length === 0 && input.columns && input.columns.keys.length) {
      const written = await this.addColumnsToView(base, input.columns, options);
      baseRefused = written === false;
      if (typeof written === "object") baseFile = written;
      if (baseRefused) refused.push({ id, title: base.title });
    }
    if (refused.length === 0) {
      return {
        changed: done.map((row) => row.id),
        created: created.map((row) => row.id),
        refused: [],
        stuck: [],
        trashed: [],
        files: filesOf(done, baseFile),
        made: created.map((row) => ({ id: row.id, after: row.updated })),
      };
    }

    // All or nothing: the set rows get their exact earlier bytes back (only while the file is still as our
    // write left it), the new rows go to the Trash (counted, so the alert can say so).
    const stuck: Array<{ id: PageId; title: string }> = [];
    let putBack = 0;
    for (const row of done) {
      try {
        if (await this.putPasteBytesBack(row.id, row.bytes, row.updated)) putBack += 1;
        else {
          const record = this.pages.get(row.id);
          if (record) stuck.push({ id: record.id, title: record.title });
        }
      } catch (error) {
        if (!(error instanceof VaultError)) console.warn(`[gumply] database paste: putting ${row.id} back failed:`, error);
        const record = this.pages.get(row.id);
        if (record) stuck.push({ id: record.id, title: record.title });
      }
    }
    // A new row this job made goes to the Trash (#f4jkpja6: nothing deleted outright), all of them as **one** item,
    // "N rows from People", as an undo's dropped rows are (@lead), counted for the alert. One changed meanwhile is
    // also named. A row with sub-pages goes on its own, with them.
    const trashed: Array<{ id: PageId; title: string }> = [];
    const grouped: PageRecord[] = [];
    let inTrash = 0;
    let gone = false;
    for (const row of created) {
      // Already gone (deleted in another app meanwhile, whether or not the watcher has caught up): nothing to take
      // back, and nothing stuck (@opus-hunter's note a).
      const record = this.pages.get(row.id);
      if (!record || !(await pathExists(record.filePath))) {
        if (record && !this.hasChildren(row.id)) {
          this.pages.delete(row.id);
          this.forgetSessionBytes(row.id);
          gone = true;
        }
        continue;
      }
      try {
        if (!(await this.pastedRowUnchanged(record, row.updated))) trashed.push({ id: row.id, title: row.title });
        if (!this.hasChildren(row.id)) {
          grouped.push(record);
          continue;
        }
        this.markOwnWrite(record.filePath);
        const removed = await this.removeNow(row.id);
        await this.logDelete(row.id, relative(this.root, record.filePath).split(sep).join("/"), removed.trashId, "database");
        inTrash += 1;
      } catch (error) {
        if (!(error instanceof VaultError)) console.warn(`[gumply] database paste: removing the new row ${row.id} failed:`, error);
        stuck.push({ id: row.id, title: row.title });
      }
    }
    if (grouped.length) {
      try {
        // One Trash entry; a move failing part way puts the moved rows back and throws (then they're stuck).
        await this.trashRowsForUndo(folder, grouped);
        inTrash += grouped.length;
      } catch (error) {
        console.warn(`[gumply] database paste: moving the new rows to the Trash failed:`, error);
        for (const record of grouped) {
          stuck.push({ id: record.id, title: record.title });
          const at = trashed.findIndex((row) => row.id === record.id);
          if (at >= 0) trashed.splice(at, 1);
        }
      }
    }
    if (grouped.length && inTrash) await this.syncFolders();
    if (putBack || inTrash || gone) this.reindexAll();
    return {
      changed: [],
      created: [],
      refused: named(refused),
      stuck,
      trashed,
      ...(inTrash ? { inTrash } : {}),
      files: [],
      made: [],
      ...(baseRefused ? { baseRefused: true } : {}),
    };
  }

  /**
   * #7prbquxu phase 2 (@lead), #f4jkpja6: whether a refused paste's new row is exactly as this job left it
   * (`version`, no outside change). Either way it goes to the Trash; one that changed meanwhile is also named.
   */
  private async pastedRowUnchanged(record: PageRecord, version: string): Promise<boolean> {
    if (record.updated !== version) return false;
    return !(await this.changedOnDiskSince(record, await stat(record.filePath).catch(() => null)));
  }

  /**
   * #7prbquxu phase 2 (@opus-hunter): a refused paste's put-back of one row: its exact bytes from before the
   * paste, written as History's restore writes, and only while the file is still as the paste's write left it
   * (`version`, and no outside change). False when it moved on (the row is then named as stuck).
   */
  private async putPasteBytesBack(id: PageId, bytes: Buffer, version: string): Promise<boolean> {
    const record = this.pages.get(id);
    if (!record || record.updated !== version) return false;
    if (await this.changedOnDiskSince(record, await stat(record.filePath).catch(() => null))) return false;
    await assertWritable(record.filePath);
    await writeAtomic(record.filePath, bytes, { beforeRename: async () => this.markOwnWrite(record.filePath) });
    const fresh = await this.readRecord(record.filePath, record.id);
    fresh.parentId = record.parentId;
    this.pages.set(record.id, fresh);
    this.forgetSessionBytes(record.id);
    await saveVersion(this.root, { id: record.id, ext: historyExt(record.kind), bytes, version: fresh.updated, source: "app" });
    return true;
  }

  /**
   * #7prbquxu phase 2: append keys to one view's columns (`order`), in only the lines that change; the base
   * must still be as the caller read it. False when it changed meanwhile or can't be written.
   */
  private async addColumnsToView(
    base: PageRecord,
    columns: PasteColumns,
    options: { expectedUpdated?: string; writer?: string },
  ): Promise<boolean | UndoFile> {
    for (const key of columns.keys) if (!isValidPropertyKey(key) || HEADER_KEYS.includes(key)) throw badRequest(`not a property name: ${key}`);
    let config: BaseConfig;
    try {
      config = parseBase(base.baseSource ?? "");
    } catch {
      return false;
    }
    const view = config.views.find((item) => item.name === columns.view);
    if (!view) throw badRequest(`no view named ${columns.view}`);
    const order = Array.isArray(view.order) && view.order.length ? view.order.map(String) : ["file.name"];
    const shown = new Set(order.map((written) => propertyId(written)));
    const added = columns.keys.filter((key, index, all) => all.indexOf(key) === index && !shown.has(`note.${key}`));
    let next: BaseConfig = added.length
      ? { ...config, views: config.views.map((item) => (item === view ? { ...item, order: [...order, ...added] } : item)) }
      : config;
    // #7prbquxu: a column the preview made a Select gets its options here, in the same write (one that's a
    // Select already keeps its own, and gains the pasted values it doesn't have).
    for (const [key, select] of Object.entries(columns.selects ?? {})) {
      const current = selectSettings(next, key);
      const options = current ? [...current.options] : [];
      for (const value of select.values) {
        if (typeof value === "string" && value !== "" && !options.some((option) => option.value === value)) {
          options.push({ value, color: nextOptionColor(options) });
        }
      }
      next = withSelectSettings(next, key, { kind: current?.kind ?? select.kind, options });
    }
    if (next === config) return true;
    const text = updateBaseSource(base.baseSource ?? "", next);
    // Nothing new (every pasted value an option already): no write, no new version (@opus-hunter's note g).
    if (text === base.baseSource) return true;
    if ((await this.changedOnDiskSince(base, await stat(base.filePath).catch(() => null))) || !versionMatches(base, options.expectedUpdated, options.writer)) return false;
    try {
      const replaced = base.updated;
      await this.writeBaseFile(base, text);
      if (options.writer) base.ownWrite = { version: base.updated, replaced, writer: options.writer };
      else delete base.ownWrite;
      return { id: base.id, before: replaced, after: base.updated };
    } catch (error) {
      if (!(error instanceof VaultError)) console.warn(`[gumply] database paste: writing ${base.id} failed:`, error);
      return false;
    }
  }

  /**
   * #7prbquxu phase 3 (spec §6, @lead): rename a Select option, or clear it, in every row of an owned database
   * and in the base's options, in one queued job. Rows are each page directly in the rows folder whose value
   * holds the option, read fresh, so the change is made on the value as it is now (an outside edit is carried
   * along, never overwritten): a Select's text, or the item in a Multi-select's list. All or nothing: a refusal
   * or error on a row, or a base changed meanwhile, puts every written row's exact earlier bytes back and
   * leaves the base; refused rows are named, rows that can't be put back are `stuck`.
   */
  changeOwnedRowsOption(
    id: PageId,
    change: { key: string; rename: { from: string; to: string } } | { key: string; clear: string },
    options: { expectedUpdated?: string; writer?: string } = {},
  ): Promise<OwnedRowsOption> {
    return this.enqueue(() => this.asDatabaseChange(() => this.changeOwnedRowsOptionNow(this.resolveId(id), change, options)));
  }

  private async changeOwnedRowsOptionNow(
    id: PageId,
    change: { key: string; rename: { from: string; to: string } } | { key: string; clear: string },
    options: { expectedUpdated?: string; writer?: string },
  ): Promise<OwnedRowsOption> {
    const base = this.requireBase(id);
    const folder = this.ownedRowsOf(base, id);
    if (folder === null) throw badRequest("This database view doesn't own a rows folder.");
    const key = change.key;
    if (!isValidPropertyKey(key)) throw badRequest("not a property name");
    const from = "rename" in change ? change.rename.from : change.clear;
    const to = "rename" in change ? change.rename.to.trim() : null;
    if (typeof from !== "string" || from === "" || (to !== null && to === "")) throw badRequest("an option value is needed");
    if ((await this.changedOnDiskSince(base, await stat(base.filePath).catch(() => null))) || !versionMatches(base, options.expectedUpdated, options.writer)) {
      throw conflict("This database view changed on disk.");
    }
    let config: BaseConfig;
    try {
      config = parseBase(base.baseSource ?? "");
    } catch (error) {
      if (error instanceof BaseParseError) throw badRequest(`This base file isn't valid YAML: ${error.message}`);
      throw error;
    }
    const settings = selectSettings(config, key);
    if (!settings) throw badRequest(`"${key}" isn't a Select in this database`);
    // A rename to the same name (after trimming) is nothing to do (@opus-hunter).
    if (to === from) return { changed: [], refused: [], stuck: [], files: [], base: this.getBase(id) };
    if (to !== null && to !== from && settings.options.some((option) => option.value === to)) throw badRequest(`there's already an option "${to}"`);

    const named = (records: Array<{ id: PageId; title: string }>) => records.map((record) => ({ id: record.id, title: record.title }));
    const prefix = `${folder}/`;
    const done: Array<{ id: PageId; updated: string; bytes: Buffer; before: string }> = [];
    const refused: Array<{ id: PageId; title: string }> = [];
    for (const [rowId, record] of this.pages) {
      if ((record.kind ?? "page") !== "page" || !rowId.startsWith(prefix) || rowId.slice(prefix.length).includes("/")) continue;
      try {
        const bytes = await readFile(record.filePath);
        const raw = readRawProperties(parseNoteTemplate(bytes.toString("utf8")).yaml).find((property) => property.key === key);
        if (!raw || !selectedValues(raw.value).includes(from)) continue;
        // The value as it is now, with only this option changed.
        let next: PropertyValue;
        if (Array.isArray(raw.value)) {
          const items = selectedValues(raw.value).flatMap((item) => (item === from ? (to === null ? [] : [to]) : [item]));
          next = items.filter((item, index) => items.indexOf(item) === index);
        } else next = to;
        const before = record.updated;
        const page = await this.updateNow(record.id, { properties: { set: { [key]: next } }, expectedUpdated: record.updated });
        done.push({ id: page.id, updated: page.updated, bytes, before });
      } catch (error) {
        if (!(error instanceof VaultError)) console.warn(`[gumply] database option change: ${record.id} failed:`, error);
        refused.push({ id: record.id, title: record.title });
        // Refused anyway: write no more rows (fewer to put back).
        break;
      }
    }

    let baseRefused = false;
    let baseFile: UndoFile | null = null;
    if (refused.length === 0) {
      const nextOptions =
        to === null
          ? settings.options.filter((option) => option.value !== from)
          : settings.options.map((option) => (option.value === from ? { ...option, value: to } : option));
      const text = updateBaseSource(base.baseSource ?? "", withSelectSettings(config, key, { ...settings, options: nextOptions }));
      if (text !== base.baseSource) {
        if ((await this.changedOnDiskSince(base, await stat(base.filePath).catch(() => null))) || !versionMatches(base, options.expectedUpdated, options.writer)) baseRefused = true;
        else {
          try {
            const replaced = base.updated;
            await this.writeBaseFile(base, text);
            baseFile = { id: base.id, before: replaced, after: base.updated };
            if (options.writer) base.ownWrite = { version: base.updated, replaced, writer: options.writer };
            else delete base.ownWrite;
          } catch (error) {
            if (!(error instanceof VaultError)) console.warn(`[gumply] database option change: writing ${base.id} failed:`, error);
            baseRefused = true;
          }
        }
      }
      if (!baseRefused) return { changed: done.map((row) => row.id), refused: [], stuck: [], files: filesOf(done, baseFile), base: this.getBase(id) };
    }

    // All or nothing: every written row gets its exact earlier bytes back.
    const stuck: Array<{ id: PageId; title: string }> = [];
    let putBack = 0;
    for (const row of done) {
      try {
        if (await this.putPasteBytesBack(row.id, row.bytes, row.updated)) putBack += 1;
        else {
          const record = this.pages.get(row.id);
          if (record) stuck.push({ id: record.id, title: record.title });
        }
      } catch (error) {
        if (!(error instanceof VaultError)) console.warn(`[gumply] database option change: putting ${row.id} back failed:`, error);
        const record = this.pages.get(row.id);
        if (record) stuck.push({ id: record.id, title: record.title });
      }
    }
    if (putBack) this.reindexAll();
    return { changed: [], refused: named(refused), stuck, files: [], ...(baseRefused ? { baseRefused: true } : {}), base: this.getBase(id) };
  }

  async updateBase(id: PageId, patch: UpdateBaseInput): Promise<BaseDocument & { rewrittenPages: PageId[]; conflictBackup?: string }> {
    await this.renameSettled(this.resolveId(id));
    if (patch.title !== undefined && patch.config === undefined) {
      return this.renameInBatches(this.resolveId(id), () => this.collectNotRewritten(() => this.updateBaseNow(this.resolveId(id), patch)), (doc) => doc.meta.id);
    }
    return this.enqueue(() => this.collectNotRewritten(() => this.updateBaseNow(this.resolveId(id), patch)));
  }

  /** Pages (not boards, bases or folders) with what base expressions read. */
  baseIndex(): BaseIndexEntry[] {
    const entries: BaseIndexEntry[] = [];
    const counts = this.childCounts();
    const copies = this.copyIds();
    for (const record of this.pages.values()) {
      if (record.kind !== "page" || copies.has(record.id)) continue;
      const links: string[] = [];
      for (const edge of this.linkEdges().get(record.id) ?? []) {
        const target = edge.target === null ? undefined : this.pages.get(edge.target);
        if (target) links.push(relative(this.root, target.filePath).split(sep).join("/"));
      }
      entries.push({
        meta: metaOf(record, counts.get(record.id) ?? 0),
        path: relative(this.root, record.filePath).split(sep).join("/"),
        filePath: record.filePath,
        fileMtimeMs: record.fileMtimeMs,
        links,
        createdInFile: record.createdInFile === true,
      });
    }
    return entries;
  }

  /** The vault path of a page or folder id, for `file.inFolder` and `this`. */
  vaultPathOf(id: PageId): string | null {
    const record = this.pages.get(this.resolveId(id));
    return record ? relative(this.root, record.filePath).split(sep).join("/") : null;
  }

  private async createBaseNow(input: CreateBaseInput): Promise<BaseDocument> {
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (title.length === 0) throw badRequest("title must not be empty");
    if (title.length > MAX_TITLE_LENGTH) throw badRequest(`title is too long (max ${MAX_TITLE_LENGTH} characters)`);
    const parentId = input.parentId ?? null;
    if (parentId !== null) {
      if (typeof parentId !== "string" || !isValidPageId(parentId)) {
        throw badRequest("parentId must be a valid page id or null");
      }
      this.requireParent(parentId);
    }
    const source = input.source && typeof input.source === "object" ? input.source : {};
    const folder = typeof source.folder === "string" && isValidPageId(source.folder) ? source.folder : null;
    const tag = typeof source.tag === "string" && source.tag.trim() ? source.tag.trim() : undefined;

    if (input.rows === true) {
      // A name free as a page, a board, a base and a folder: "People.base" next to "People/".
      const taken = new Set([...this.pages.keys(), ...this.folders.keys()].map(collisionKey));
      const id = await this.freeTarget(childPageId(parentId, title), true, taken, "base");
      const rows = id.slice(0, -idExtension("base").length);
      this.redirects.delete(id);
      const filePath = this.filePathFor(id);
      await mkdir(join(this.root, rows), { recursive: true });
      await writeFile(filePath, newBaseSource({ rows, ...viewNameOf(input) }), { encoding: "utf8", flag: "wx" });
      const record = await this.readBaseRecord(filePath, id);
      record.parentId = parentId;
      this.pages.set(id, record);
      await this.syncFolders();
      this.reindexAll();
      return this.getBase(id);
    }

    const id = await this.freeId(childPageId(parentId, title), "base");
    this.redirects.delete(id);
    const filePath = this.filePathFor(id);
    await mkdir(dirname(filePath), { recursive: true });
    // A new view at a trashed view's path starts its own history (D41), as a new page or board does.
    await this.freshHistory(filePath);
    await writeFile(filePath, newBaseSource({ folder, tag, ...viewNameOf(input) }), { encoding: "utf8", flag: "wx" });
    const record = await this.readBaseRecord(filePath, id);
    record.parentId = parentId;
    this.pages.set(id, record);
    this.reindexAll();
    return this.getBase(id);
  }

  /**
   * Save a base's config and/or rename it. Conditional like pages (D22): a
   * file changed on disk is a 409 unless `force`, which backs it up first.
   * Only what changed in the config is written (`updateBaseSource`).
   */
  private async updateBaseNow(
    id: PageId,
    patch: UpdateBaseInput,
    /**
     * #hazfav7a: a title the user typed for this database takes that name or nothing. Its rows folder's rename brings
     * it along instead (`exact: false`): both take the next free name together ("Staff 2"), as before, which is the
     * name each then shows, so nothing looks the same as something else.
     */
    options: { exact?: boolean } = {},
  ): Promise<BaseDocument & { rewrittenPages: PageId[]; conflictBackup?: string }> {
    let record = this.requireBase(id);
    let info;
    try {
      info = await stat(record.filePath);
    } catch {
      info = null;
    }
    // #2wjvk3br: a moved mtime with the same content (a touch the watcher hasn't processed yet) isn't a change.
    const mtimeChanged = await this.changedOnDiskSince(record, info);
    const versionChanged = !versionMatches(record, patch.expectedUpdated, patch.writer);
    let conflictBackup: string | undefined;
    if (mtimeChanged || versionChanged) {
      if (!patch.force) throw conflict("This database view changed on disk.");
      conflictBackup = await this.backupConflict(record, { visible: true });
      record.baseSource = await readFile(record.filePath, "utf8").catch(() => record.baseSource ?? "");
    }

    if (patch.config !== undefined) {
      const config = patch.config;
      if (typeof config !== "object" || config === null || Array.isArray(config) || !Array.isArray((config as BaseConfig).views)) {
        throw badRequest("config must be an object with a views list");
      }
      if (JSON.stringify(config).length > MAX_CONTENT_LENGTH) throw badRequest("config is too large");
      let text: string;
      try {
        text = updateBaseSource(record.baseSource ?? "", config as BaseConfig);
      } catch (error) {
        if (error instanceof BaseParseError) throw badRequest(`This base file isn't valid YAML: ${error.message}`);
        throw error;
      }
      if (text !== record.baseSource) {
        const replaced = record.updated;
        await this.writeBaseFile(record, text);
        if (patch.writer) record.ownWrite = { version: record.updated, replaced, writer: patch.writer };
        else delete record.ownWrite;
      }
    }

    const rewrittenPages: PageId[] = [];
    const previousTitle = record.title;
    const nextTitle = patch.title === undefined ? record.title : String(patch.title).trim();
    if (nextTitle.length === 0) throw badRequest("title must not be empty");
    if (nextTitle.length > MAX_TITLE_LENGTH) throw badRequest(`title is too long (max ${MAX_TITLE_LENGTH} characters)`);
    let targetId = id;
    if (nextTitle !== previousTitle) {
      const beforeMetas = this.pageMetas();
      // #7prbquxu: a database that owns its rows folder (People.base next to People/)
      // takes the folder along, so both keep one name; the marker and filter follow.
      const rows = this.ownedRowsOf(record, id);
      targetId = rows
        ? await this.renameOwnedTarget(id, record.parentId, nextTitle, rows, options.exact !== false)
        : await this.renameTarget(id, record.parentId, nextTitle, "base", options.exact !== false);
      if (targetId !== id) {
        rewrittenPages.push(...(await this.relocateNow(id, targetId)));
        record = this.pages.get(targetId) ?? record;
        if (rows) {
          const newRows = targetId.slice(0, -idExtension("base").length);
          rewrittenPages.push(...(await this.relocateFolderNow(rows, newRows)));
          const source = record.baseSource ?? "";
          const text = updateBaseSource(source, withOwnedRows(parseBase(source), newRows));
          if (text !== source) await this.writeBaseFile(record, text);
        }
      }
      // A base's title is its file name (it has nowhere else to keep one).
      record.title = baseStem(targetId);
      rewrittenPages.push(...(await this.rewriteLinksTo(id, record, previousTitle, beforeMetas)));
      this.reindexAfterRename(id, record);
    }
    return {
      ...this.getBase(targetId),
      rewrittenPages: [...new Set(rewrittenPages)].sort((a, b) => a.localeCompare(b)),
      ...(conflictBackup ? { conflictBackup } : {}),
    };
  }

  private async writeBaseFile(record: PageRecord, text: string): Promise<void> {
    await assertWritable(record.filePath);
    let stats!: import("node:fs").Stats;
    await writeAtomic(record.filePath, text, {
      beforeRename: async (temporary) => {
        // Stat the temp before the rename: the path's stat after it could be
        // another program's file (see statAfterRename, #a76d3php).
        stats = await stat(temporary);
        // N1 (#kw8th869): D41's pre-write rule, as for pages and boards.
        const previous = await readFile(record.filePath).catch(() => null);
        if (previous !== null && !previous.equals(Buffer.from(text, "utf8"))) await this.versionBeforeWrite(record.filePath, previous);
        if (previous === null) await this.freshHistory(record.filePath);
        this.markOwnWrite(record.filePath);
      },
    });
    await this.rememberWrite(record.filePath, text);
    stats = await statAfterRename(record.filePath, stats, text);
    this.noteBytes(record.filePath, stats.mtimeMs, text, true);
    record.baseSource = text;
    record.fileMtimeMs = stats.mtimeMs;
    record.updated = mtimeVersion(stats.mtimeMs);
  }

  /** A `.base` file (D34): title = file name, dates from the file, kept as text. */
  private async readBaseRecord(absolute: string, id: PageId): Promise<PageRecord> {
    const { raw, stats } = await readConsistent(absolute);
    const readHash = this.noteBytes(absolute, stats.mtimeMs, raw);
    return this.noteReadHash({
      id,
      title: baseStem(id),
      tags: [],
      parentId: null,
      created: stats.birthtime.toISOString(),
      updated: mtimeVersion(stats.mtimeMs),
      content: "",
      filePath: absolute,
      fileMtimeMs: stats.mtimeMs,
      fmTags: [],
      explicitTitle: true,
      kind: "base",
      baseSource: raw,
    }, readHash);
  }

  private requireBase(id: PageId): PageRecord {
    const record = this.require(id);
    if (record.kind !== "base") throw notFound(`Database view not found: ${id}`);
    return record;
  }

  private async updateNow(
    id: PageId,
    patch: UpdatePageInput,
  ): Promise<Page & { rewrittenPages: PageId[]; conflictBackup?: string; renameLinksMerged?: { links: number; titles: string[] } }> {
    if (this.folders.has(id)) return this.renameFolderNow(id, patch);
    let record = this.require(id);
    if (record.kind === "whiteboard") {
      throw notFound("This is a whiteboard; save it with PUT /api/boards/:id");
    }
    if (record.kind === "base") throw notFound("This is a database view; save it with PUT /api/bases/:id");

    let info;
    try {
      info = await stat(record.filePath);
    } catch {
      info = null;
    }
    // #2wjvk3br: a moved mtime with the same content (a touch the watcher hasn't processed yet) isn't a change.
    const mtimeChanged = await this.changedOnDiskSince(record, info);
    const versionChanged = !versionMatches(record, patch.expectedUpdated, patch.writer);
    // #z9hufufn: an ordinary save from a version that only renames' link rewrites have changed since
    // (their N10 chain runs from it to the page's version now, and no outside write moved the file) is
    // not a conflict: it is merged as Keep mine would be, and the answer says which links the server kept.
    // Only when the merge is whole: every line each rename changed was carried into what was sent.
    const ordinaryMerge =
      !patch.force && versionChanged && !mtimeChanged && typeof patch.content === "string"
        ? this.mergeRecentRenames(record.id, patch.expectedUpdated, patch.content)
        : null;
    const renamesOnly = ordinaryMerge !== null && ordinaryMerge.reached === record.updated && ordinaryMerge.pairs.length > 0 && ordinaryMerge.complete;
    const changedOnDisk = mtimeChanged || (versionChanged && !renamesOnly);

    let conflictBackup: string | undefined;
    if (patch.force) {
      // Keep mine still preserves the version it is replacing, outside the page
      // index, so an accidental overwrite can be recovered.
      if (changedOnDisk) conflictBackup = await this.backupConflict(record, { visible: true });
    } else if (changedOnDisk) {
      throw conflict("This page changed on disk.");
    }

    const previousTitle = record.title;

    const nextTitle = patch.title === undefined ? record.title : patch.title.trim();
    if (nextTitle.length === 0) throw badRequest("title must not be empty");
    if (nextTitle.length > MAX_TITLE_LENGTH) {
      throw badRequest(`title is too long (max ${MAX_TITLE_LENGTH} characters)`);
    }

    let nextContent = patch.content === undefined ? record.content : patch.content;
    if (typeof nextContent !== "string") throw badRequest("content must be a string");
    // N10 (#5pgmziyc, D22 note): Keep mine keeps the user's text, except a concurrent rename's link
    // changes on lines they didn't touch. #z9hufufn: so does an ordinary save that only renames moved past.
    let mergePairs: RenameMergePair[] = [];
    let mergedLinks = 0;
    if (patch.content !== undefined && ((patch.force && changedOnDisk) || renamesOnly)) {
      const merged = this.mergeRecentRenames(record.id, patch.expectedUpdated, nextContent);
      nextContent = merged.content;
      mergedLinks = merged.links;
      mergePairs = merged.pairs;
    }
    // spec/api v1.35 (N10): the lines the server changed from what was sent, and the renames' new titles.
    const renameLinksMerged =
      mergedLinks > 0 ? { links: mergedLinks, titles: [...new Set(mergePairs.map((pair) => pair.title))] } : null;
    if (nextContent.length > MAX_CONTENT_LENGTH) throw badRequest("content is too large");

    let nextIcon = record.icon;
    if (patch.icon === null) nextIcon = undefined;
    else if (patch.icon !== undefined) {
      if (typeof patch.icon !== "string") throw badRequest("icon must be a string or null");
      nextIcon = patch.icon.trim().length > 0 ? patch.icon.trim() : undefined;
    }

    // v1.12: a properties patch (validated against the file) may set tags too.
    const propertyPatch =
      patch.properties === undefined ? null : await this.preparePropertiesPatch(record, patch.properties);
    let fmTags =
      patch.tags === undefined ? record.fmTags : normalizeTags(patch.tags).slice(0, MAX_TAGS);
    // The tags key under the note's own spelling (`Tags:`, #ippqkgus).
    const patchTagsKey = propertyPatch ? frontmatterKey(Object.keys(propertyPatch.values), "tags") : undefined;
    if (propertyPatch && patchTagsKey !== undefined) {
      const tags = propertyPatch.values[patchTagsKey];
      fmTags = Array.isArray(tags) ? normalizeTags(tags).slice(0, MAX_TAGS) : [];
    }
    const updated = new Date().toISOString();
    const frontmatter: Frontmatter = {
      title: nextTitle,
      ...(nextIcon ? { icon: nextIcon } : {}),
      tags: fmTags,
      created: record.created,
      updated,
      // Last: a property edit of `tags` is written as given (an empty one as
      // a bare `tags:`). Property values never hold the header keys.
      ...(propertyPatch?.values ?? {}),
    };

    const titleChanged = nextTitle !== previousTitle;
    // Snapshot before the rename so link resolution still sees the old title.
    const beforeMetas = titleChanged ? this.pageMetas() : [];

    // D20: only a title change renames the file; body/icon saves never move
    // it (old slug-named files are renamed the next time their title changes).
    // #hazfav7a: every title change is exact: a taken name is refused, never "X 2" under the title "X" (two items
    // that look the same). Creating something new still takes the next free name.
    let targetId = titleChanged ? await this.renameTarget(id, record.parentId, nextTitle, "page", true) : id;

    const changes = ["updated"];
    if (nextTitle !== previousTitle) changes.push("title");
    if (nextIcon !== record.icon) changes.push("icon");
    if (JSON.stringify(fmTags) !== JSON.stringify(record.fmTags)) changes.push("tags");

    const written = await this.writePage(
      record.filePath,
      frontmatter,
      nextContent,
      changes,
      titleFromId(targetId),
      undefined,
      propertyPatch ?? undefined,
    );
    const fileMtimeMs = written.mtimeMs;
    const previousContent = record.content;

    // Update the record before relocating so the moved copy carries the new
    // title/content; relocate then swaps the map entries and the object.
    record.title = nextTitle;
    record.content = noteBody(nextContent);
    // A plain note has no `updated:` key; its version is the file time.
    const replaced = record.updated;
    record.updated = written.frontmatter ? writtenVersion(updated, fileMtimeMs) : mtimeVersion(fileMtimeMs);
    record.fileMtimeMs = fileMtimeMs;
    // #6iqdzmnp: an app save moves the gallery's version, even when the file set
    // and the page list's generation stay put (an embed, cover or tag edit).
    this.pageRevision += 1;
    if (patch.writer) record.ownWrite = { version: record.updated, replaced, writer: patch.writer };
    else delete record.ownWrite;
    // #ber4hvce (N10): a rename's own write is the chain's first step, recorded as a step that changes no
    // line, so a Keep mine from the editor's version before the rename walks into this rename's link
    // rewrites of the page (folder links, self-links) whether or not the rename came with a writer.
    // `deferRewrites` = inside a user rename (renameInBatches); other relocations have no editor save in flight.
    // #sfpf9xyj: record it even when the version didn't move (a plain note written within the same floored
    // millisecond as the file it replaced). Dropping that no-line step broke the Keep-mine chain (Node 24 CI).
    const renameWrite = this.deferRewrites ? { content: record.content, replaced, updated: record.updated } : null;
    if (renameWrite) {
      this.rememberRenameRewrite(targetId, renameWrite.content, renameWrite.content, renameWrite.replaced, renameWrite.updated, nextTitle);
    }
    record.explicitTitle = record.explicitTitle || written.titleKey;
    record.fmTags = fmTags;
    this.setPropertyLinks(record, written.text);
    // The written file, not the patch-built frontmatter: untouched keys (a
    // Banners `banner:`, an existing `cover:`) stay in the file and count.
    this.setCoverLink(record, parseFrontmatter(written.text).frontmatter);
    if (nextIcon) record.icon = nextIcon;
    else delete record.icon;

    let relinked: PageId[] = [];
    if (targetId !== id) {
      // #e3mwuspu: the page's file is already written; if another app made a file at the new name since the check,
      // the rename takes the next free name (" 2") instead of leaving the page half renamed.
      for (let attempt = 0; ; attempt += 1) {
        try {
          relinked = await this.relocateNow(id, targetId);
          break;
        } catch (error) {
          if (!(error as { nameTaken?: boolean }).nameTaken || attempt >= 20) throw error;
          const taken = targetId;
          // An `exact` rename is checked before the write above; a file another app made at the name in the moments
          // since (#e3mwuspu's window) still takes the next free name, so the page is never left half renamed.
          targetId = await this.renameTarget(id, record.parentId, nextTitle);
          if (targetId === id) break;
          // The chain's first step goes under the name the rename now ends at, and leaves the taken one (another
          // app's file now) (@opus-editor).
          if (renameWrite) {
            this.forgetRenameRewrite(taken, renameWrite.replaced, renameWrite.updated);
            this.rememberRenameRewrite(targetId, renameWrite.content, renameWrite.content, renameWrite.replaced, renameWrite.updated, nextTitle);
          }
        }
      }
      const moved = this.pages.get(targetId);
      if (moved) record = moved;
    }
    this.refreshTags(record);

    const rewrittenPages: PageId[] = [];

    if (titleChanged) {
      rewrittenPages.push(...(await this.rewriteLinksTo(id, record, previousTitle, beforeMetas)));

      // D23: sub-pages whose attachment links moved with their folder.
      for (const relinkedId of relinked) {
        if (!rewrittenPages.includes(relinkedId)) rewrittenPages.push(relinkedId);
      }
      rewrittenPages.sort((a, b) => a.localeCompare(b));
      this.reindexAfterRename(id, record);
    } else {
      this.recomputeSource(targetId);
    }

    // v0.8 C2: a renamed heading takes the links to it along (after a title
    // rename, so they already point at the new name).
    const renames = patch.content === undefined ? [] : headingRenames(previousContent, record.content);
    if (renames.length > 0) {
      const headingPages = await this.rewriteHeadingLinksTo(record.id, renames);
      for (const pageId of headingPages) {
        this.recomputeSource(pageId);
        if (!rewrittenPages.includes(pageId)) rewrittenPages.push(pageId);
      }
      rewrittenPages.sort((a, b) => a.localeCompare(b));
    }

    return {
      ...this.get(targetId),
      rewrittenPages,
      ...(conflictBackup ? { conflictBackup } : {}),
      // N10 (spec/api v1.35): the text written isn't exactly what was sent (a rename's link changes
      // were kept on lines the editor didn't touch); the client applies the same lines in place.
      ...(renameLinksMerged ? { renameLinksMerged } : {}),
      // #z9hufufn: the rename rewrote this page's own body, starting from the version its own write replaced.
      ...(titleChanged && rewrittenPages.includes(targetId) ? { ownRewriteFrom: replaced } : {}),
    };
  }

  /**
   * D12: after `oldId` was renamed to `record` (title `previousTitle` before),
   * rewrite `[[links]]` to it in every other page and board. #mp8eadhk: when
   * title and file name differ, links become `[[file name|Title]]` (for a
   * board always `[[Map.canvas|Map]]`, v1.7) so Obsidian resolves them too.
   */
  /**
   * The link rewrite for a renamed page (as it is now): given a page list to
   * resolve against and the target ids, a text rewriter. Resolved from the page
   * the link is written in (#35e42m7v). Shared by a rename and its resume (D47).
   */
  private renameRewriteWith(record: PageRecord, previousTitle: string): RenameRewrite["rewriteWith"] {
    const afterMetas = this.pageMetas();
    const renamedMeta = afterMetas.find((meta) => meta.id === record.id);
    return (metas, targets) => (markdown, source) => {
      const isTarget = (link: { targetTitle: string }) => {
        const found = resolveWikilink(link.targetTitle, metas, source)?.id;
        return found !== undefined && targets.has(found);
      };
      const wiki = renamedMeta
        ? rewriteLinksToPage(markdown, isTarget, renamedMeta, afterMetas, previousTitle)
        : rewriteWikilinkTargets(markdown, isTarget, record.title);
      if (record.kind !== "page") return wiki;
      // #idmfvvkg: Markdown links to the page's file (`[x](Old.md)`) follow its new path, in the same
      // pass (and so the same batches, journal and resume) as its `[[links]]`.
      let { content, count } = wiki;
      for (const target of targets) {
        if (target === record.id) continue;
        const moved = relinkPageFile(content, source, `${target}.md`, `${record.id}.md`, (id) => this.pages.get(id)?.kind === "page");
        content = moved.content;
        count += moved.count;
      }
      return { content, count };
    };
  }

  /**
   * D47 (#xhdjpaev): finish the renames a crash left unfinished (the journal).
   * An entry is resumed by the installation that started it, or by any once it
   * is RESUME_ANY_AFTER_MS old (a lost device); otherwise it is left for its
   * own. It is resumed when the page is at its new id and nothing holds the old
   * one; anything else (a crash before the move, another page took the old
   * name, the page gone) drops it, logged. A file this version can't read is
   * left as it is.
   */
  private async resumePendingRenames(): Promise<void> {
    const read = await this.renameJournal.read();
    if (!read.ok) {
      console.warn("[gumply] .gumply/rename-pending.json is in a format this version can't read: left as it is");
      return;
    }
    for (const entry of read.entries) {
      const same = (pending: PendingRename) => pending.oldId === entry.oldId && pending.newId === entry.newId && pending.startedAt === entry.startedAt;
      const age = Date.now() - Date.parse(entry.startedAt);
      if (entry.instance !== this.instance.peek()) {
        // Another device's, recent: it finishes it at its next start (two would write the same pages).
        // Logged at every start that skips it, so it's never silent; after 7 days any installation may.
        if (!(age > RESUME_ANY_AFTER_MS)) {
          console.warn(`[gumply] a rename another installation started (“${entry.oldTitle}” → “${entry.newTitle}”, ${entry.startedAt}) is left for it to finish; after 7 days this one will`);
          continue;
        }
        console.warn(`[gumply] finishing a rename another installation left ${Math.floor(age / 86_400_000)} days ago: “${entry.oldTitle}” → “${entry.newTitle}”`);
      }
      const titleOnly = entry.oldId === entry.newId;
      const applies = this.pages.has(entry.newId) && (titleOnly || !this.pages.has(entry.oldId));
      if (!applies) {
        console.warn(`[gumply] a pending rename “${entry.oldTitle}” → “${entry.newTitle}” no longer applies (moved back, renamed again, taken over or gone): dropped`);
        await this.renameJournal.remove(same).catch(() => undefined);
        continue;
      }
      try {
        await this.resumeRename(entry);
        await this.renameJournal.remove(same).catch(() => undefined);
      } catch (error) {
        console.error(`[gumply] finishing the rename “${entry.oldTitle}” → “${entry.newTitle}” failed (kept for the next start):`, error);
      }
    }
  }

  /**
   * D47: one journalled rename, finished as #xgnvipyd's batches would have:
   * the alias on again (`[[Old]]` means the renamed page), every page planned
   * against the page list as it is now plus the old title, in batches, then the
   * late pass. Idempotent: a page already rewritten links the new name, so it
   * has nothing left to change (and an unchanged text is never written, D37).
   */
  private async resumeRename(entry: PendingRename): Promise<void> {
    const { oldId, newId } = entry;
    let finished!: () => void;
    const running = new Promise<void>((resolve) => (finished = resolve));
    this.renamesRunning.set(newId, running);
    this.renameAliases.set(newId, { fromId: oldId, fromTitle: entry.oldTitle });
    this.reindexAll();
    let job: RenameRewrite | null = null;
    try {
      job = await this.enqueue(async () => {
        const record = this.pages.get(newId);
        if (!record) return null;
        const rewriteWith = this.renameRewriteWith(record, entry.oldTitle);
        // The alias stands for the old id and title; for a title-only rename (same id) it is added here.
        const metas = this.linkMetas();
        if (oldId === newId) {
          const meta = metas.find((candidate) => candidate.id === newId);
          if (meta) metas.push({ ...meta, title: entry.oldTitle });
        }
        const resumed = {
          skip: new Set([oldId, newId]),
          rewriteText: rewriteWith(metas, new Set([oldId])),
          rewriteWith,
          ids: [...this.pages.keys()],
          aliasKey: newId,
          failed: [],
          oldId,
          touched: new Set<PageId>(),
          oldTitle: entry.oldTitle,
          newTitle: entry.newTitle,
        } satisfies RenameRewrite;
        // #ber4hvce: the page's folder moved with it (its sub-pages are at the new id, none left at the old
        // one): links into it follow too. Derived from the entry's ids, so the journal's shape is unchanged.
        const keys = [...this.pages.keys()];
        const folderMoved =
          oldId !== newId && keys.some((key) => key.startsWith(`${newId}/`)) && !keys.some((key) => key.startsWith(`${oldId}/`));
        return folderMoved ? this.withFolderRewrite(resumed, oldId, newId) : resumed;
      });
      if (!job) return;
      const current = job;
      const rewritten: PageId[] = [];
      this.activeRenameJobs.add(current);
      for (let at = 0; at < current.ids.length; ) {
        at = await this.enqueue(() => this.rewriteBatch(current, at, rewritten));
        this.renameBatchesRun += 1;
        await this.afterRenameBatch?.();
      }
      await this.enqueue(async () => {
        await this.rewriteLatePages(current, this.resolveId(newId), rewritten);
        this.renameAliases.delete(newId);
        this.reindexAll();
      });
      console.warn(`[gumply] finished a rename a crash had left: “${entry.oldTitle}” → “${entry.newTitle}” (${rewritten.length} page(s) rewritten)`);
    } finally {
      if (job) this.activeRenameJobs.delete(job);
      if (this.renamesRunning.get(newId) === running) this.renamesRunning.delete(newId);
      if (this.renameAliases.delete(newId)) this.reindexAll();
      finished();
    }
  }

  private async rewriteLinksTo(
    oldId: PageId,
    record: PageRecord,
    previousTitle: string,
    beforeMetas: readonly PageMeta[],
  ): Promise<PageId[]> {
    const rewriteWith = this.renameRewriteWith(record, previousTitle);
    const rewriteText = rewriteWith(beforeMetas, new Set([oldId]));
    const skip = new Set([oldId, record.id]);
    // #h7j39kka: the renamed page's own self-links (`[[Old]]`, `[[Old#H|x]]`, `![[Old#H]]`) follow too,
    // as Obsidian does; they pointed at no page once the session redirect was gone. Done here, in the
    // rename's first step and before a deferred rewrite is captured (#xgnvipyd: its I/O may fail).
    const self = await this.rewriteRenamedSelf(record, rewriteText);
    // #xgnvipyd: when deferred, the rename's own step (phase A) must not do anything that can fail
    // for real (I/O) after this point: a failure there drops the captured rewrite, and the page would
    // be renamed on disk with no link rewritten. If such a step is ever added after the rewrite in
    // updateNow / updateBoardNow / updateBaseNow, run the captured job on failure instead of dropping it.
    if (this.deferRewrites) {
      // #xgnvipyd: pinned now (the link snapshot is beforeMetas/afterMetas above), run in batches after.
      const aliased = oldId !== record.id || previousTitle !== record.title;
      this.deferredRewrite = { skip, rewriteText, rewriteWith, ids: [...this.pages.keys()], aliasKey: aliased ? record.id : null, failed: [], oldId, touched: new Set(), oldTitle: previousTitle, newTitle: record.title };
      if (aliased) this.renameAliases.set(record.id, { fromId: oldId, fromTitle: previousTitle });
      return self;
    }
    return [...self, ...(await this.rewriteEverywhere(skip, rewriteText, {}, { frontmatter: true }))];
  }

  /**
   * #h7j39kka: rewrite only the renamed page's (or board's) own text with the rename's title rewrite,
   * and answer with its id when it changed, so the client reloads it (#ekp8ns58). Like #ber4hvce's
   * pass over its links into its folder: an editor's next save carries this version, and a save from
   * before the rename merges this change (N10) instead of writing the old text back.
   */
  private async rewriteRenamedSelf(
    record: PageRecord,
    rewriteText: (markdown: string, source: PageId) => { content: string; count: number },
  ): Promise<PageId[]> {
    const own = this.pages.get(record.id);
    if (!own) return [];
    const before = own.board ? null : own.content;
    // N10: one rule for every phase-A pass (#ber4hvce's renameChainStart): continue from a step this
    // rename already recorded (its folder pass), else from the version the rename's own write replaced.
    const chainFrom = this.renameChainStart(own);
    // rewriteEverywhere with every other id skipped: it also sets the history reason and leaves conflict copies alone.
    const others = new Set([...this.pages.keys()].filter((key) => key !== record.id));
    let written: PageId[];
    try {
      written = await this.rewriteEverywhere(others, rewriteText, {}, { frontmatter: true });
    } catch (error) {
      // @opus-editor's review: the page is already renamed on disk, so a failed write here must never
      // stop the vault-wide rewrite (or its capture) that comes next. Stale self-links are the lesser harm.
      console.warn(`[gumply] rename: the self-links in ${record.id} not rewritten:`, error instanceof Error ? error.message : error);
      return [];
    }
    const after = this.pages.get(record.id);
    if (written.length > 0 && before !== null && after && after.content !== before) {
      this.rememberRenameRewrite(record.id, before, after.content, chainFrom, after.updated, record.id.slice(record.id.lastIndexOf("/") + 1));
    }
    return written;
  }

  /**
   * v1.20, v0.8 C2 (#u84ebtf3): after headings of page `id` were renamed, rewrite
   * `[[Page#Old]]`, `[[Page#Old|alias]]` and `![[Page#Old]]` to them in every
   * other page and board. The page itself is left as the user saved it.
   */
  private async rewriteHeadingLinksTo(id: PageId, renames: readonly HeadingRename[]): Promise<PageId[]> {
    const metas = this.pageMetas();
    const isTargetFrom = (source: PageId) => (link: { targetTitle: string }) =>
      resolveWikilink(link.targetTitle, metas, source)?.id === id;
    // Board cards of the page with a `subpath` follow the heading too (#u84ebtf3).
    const record = this.pages.get(id);
    const file = record ? relative(this.root, record.filePath).split(sep).join("/").toLowerCase() : null;
    const subpath = (value: string, node: { file: string }) =>
      file !== null && node.file.replace(/^\/+/, "").toLowerCase() === file ? rewriteHeadingSubpath(value, renames) : null;
    return this.rewriteEverywhere(new Set([id]), (markdown, source) => rewriteHeadingLinks(markdown, isTargetFrom(source), renames), { subpath }, { frontmatter: true });
  }

  /**
   * The D12 writer: apply `rewriteText` to every page and board text except
   * `skip`, and write only those it changed (D37: a file without a matching
   * link is never written). `rewriteText` gets the id of the page or board
   * the text belongs to, so links resolve from there (#35e42m7v). Returns the
   * ids written.
   */
  private async rewriteEverywhere(
    skip: ReadonlySet<PageId>,
    /** `source`: the page or board the text is in (links resolve from it, #35e42m7v). */
    rewriteText: (markdown: string, source: PageId) => { content: string; count: number },
    boardNodes: Omit<CanvasRewrite, "text"> = {},
    /** #3c86ify2: also rewrite links inside frontmatter values (renames, folder moves, heading renames). */
    options: { frontmatter?: boolean } = {},
  ): Promise<PageId[]> {
    const rewritten: PageId[] = [];
    const reason = this.historyReason;
    this.historyReason = reason ?? "rename";
    try {
      await this.inFolderBatch(async (folders) => {
        await this.rewriteEach(skip, rewriteText, boardNodes, options, rewritten, folders);
        return rewritten;
      });
    } finally {
      this.historyReason = reason;
    }
    return rewritten;
  }

  private async rewriteEach(
    skip: ReadonlySet<PageId>,
    rewriteText: (markdown: string, source: PageId) => { content: string; count: number },
    boardNodes: Omit<CanvasRewrite, "text">,
    options: { frontmatter?: boolean },
    rewritten: PageId[],
    folders: FolderSyncs,
  ): Promise<void> {
    // D37/D43: a conflict copy is never rewritten; nothing is written until the user resolves it.
    const copies = this.copyIds();
    for (const listed of [...this.pages.values()]) {
      if (skip.has(listed.id) || copies.has(listed.id)) continue;
      let other: PageRecord | undefined = listed;
      let apply = await this.planRewrite(other, rewriteText, boardNodes, options);
      if (!apply) continue;
      // #y5k39njn (as N9's batches do): a page about to be rewritten is first checked against the
      // disk. Changed outside since it was read (a moved file time, or other bytes under the same
      // one): take the file as it is now and rewrite that, never the stale text.
      if (await this.changedOnDiskSince(other, await stat(other.filePath).catch(() => null))) {
        await this.refreshFromDisk({ kind: "paths", paths: new Set([other.filePath]) });
        other = this.pages.get(other.id);
        if (!other || copies.has(other.id)) continue;
        apply = await this.planRewrite(other, rewriteText, boardNodes, options);
        if (!apply) continue;
      }
      try {
        await apply(folders);
      } catch (error) {
        // #bajn9rna: a read-only page keeps its link (it's never replaced); the others still get theirs,
        // as N9's batches skip a page whose write fails. Any other error stops the pass as before.
        if (error instanceof VaultError && error.status === 423) {
          console.warn(`[gumply] links in ${other.id} not rewritten: the file is read-only`);
          this.notRewritten?.push(other.id);
          continue;
        }
        throw error;
      }
      rewritten.push(other.id);
    }
  }

  /** One page's or board's link rewrite, computed from its current text: the write to do, or null when nothing changes. */
  private async planRewrite(
    other: PageRecord,
    rewriteText: (markdown: string, source: PageId) => { content: string; count: number },
    boardNodes: Omit<CanvasRewrite, "text">,
    options: { frontmatter?: boolean },
  ): Promise<((folders?: FolderSyncs) => Promise<void>) | null> {
    if (other.board) {
      const result = rewriteCanvas(other.board, { ...boardNodes, text: (markdown) => rewriteText(markdown, other.id).content });
      if (result.count === 0) return null;
      // A match whose new form is what's already there writes nothing (D37).
      if (JSON.stringify(result.board) === JSON.stringify(other.board)) return null;
      return async (folders) => {
        await this.saveBoardRecord(other, result.board, { minimal: true, folders });
      };
    }
    const result = rewriteText(other.content, other.id);
    const yaml = options.frontmatter ? await this.rewrittenFrontmatter(other, rewriteText) : null;
    if (result.count === 0 && yaml === null) return null;
    // Links matched but their new form is what's already written: nothing to write (D37).
    if (result.content === other.content && yaml === null) return null;
    return (folders) => this.writeRewrittenBody(other, result.content, yaml ?? undefined, folders);
  }

  /**
   * #xgnvipyd: one page's rename rewrite; a write error is logged and skipped, so the other pages still
   * get theirs. #gnfwib93: the folder's sync is left to the batch's `folders` (`flushRenameFolders`).
   */
  private async applyRenameRewrite(
    job: RenameRewrite,
    other: PageRecord,
    apply: (folders?: FolderSyncs) => Promise<void>,
    folders: FolderSyncs,
  ): Promise<boolean> {
    const before = other.kind === "page" ? other.content : null;
    const versionBefore = other.updated;
    try {
      await apply(folders);
      const after = this.pages.get(other.id);
      if (before !== null && after && after.content !== before) this.rememberRenameRewrite(other.id, before, after.content, versionBefore, after.updated, job.newTitle);
      return true;
    } catch (error) {
      job.failed.push(other.id);
      console.warn(`[gumply] rename: links in ${other.id} not rewritten:`, error instanceof Error ? error.message : error);
      return false;
    }
  }

  /**
   * N10: the version a rename's next recorded rewrite of `record` chains from, so a Keep mine from the
   * editor's version before the rename walks every step. If a rewrite was already recorded up to the
   * page's current version (another phase-A pass of the same rename), continue from there; otherwise
   * skip the rename's own write (the version it replaced, as `versionMatches` does).
   */
  private renameChainStart(record: PageRecord): string {
    const recorded = this.renameRewrites.get(record.id) ?? [];
    if (recorded.some((entry) => entry.versionAfter === record.updated)) return record.updated;
    const own = record.ownWrite;
    return own && own.version === record.updated ? own.replaced : record.updated;
  }

  /** #e3mwuspu: drop a rename's recorded step for `id` (the step from `versionBefore` to `versionAfter`). */
  private forgetRenameRewrite(id: PageId, versionBefore: string, versionAfter: string): void {
    const list = this.renameRewrites.get(id);
    if (!list) return;
    const kept = list.filter((entry) => !(entry.versionBefore === versionBefore && entry.versionAfter === versionAfter));
    if (kept.length === 0) this.renameRewrites.delete(id);
    else this.renameRewrites.set(id, kept);
  }

  /** N10: remember a rename's rewrite of page `id` (pruned by age). */
  private rememberRenameRewrite(id: PageId, before: string, after: string, versionBefore: string, versionAfter: string, title: string): void {
    const now = Date.now();
    for (const [key, list] of this.renameRewrites) {
      const kept = list.filter((entry) => now - entry.at <= RENAME_MERGE_WINDOW_MS);
      if (kept.length === 0) this.renameRewrites.delete(key);
      else if (kept.length !== list.length) this.renameRewrites.set(key, kept);
    }
    const list = this.renameRewrites.get(id) ?? [];
    list.push({ before, after, versionBefore, versionAfter, at: now, title });
    this.renameRewrites.set(id, list);
  }

  /**
   * N10 (#5pgmziyc): a Keep mine of page `id` from an editor whose version (`expected`) is one a
   * recent rename rewrote: the rename's link changes (and any later rename's, in order) applied to
   * the forced text on the lines the user didn't touch. Anything else is the user's text as sent.
   */
  private mergeRecentRenames(
    id: PageId,
    expected: string | undefined,
    content: string,
  ): { content: string; links: number; complete: boolean; pairs: RenameMergePair[]; reached: string | undefined } {
    const list = this.renameRewrites.get(id);
    if (!list || expected === undefined) return { content, links: 0, complete: true, pairs: [], reached: expected };
    const now = Date.now();
    let version = expected;
    const pairs: RenameMergePair[] = [];
    for (const entry of list) {
      if (now - entry.at > RENAME_MERGE_WINDOW_MS || entry.versionBefore !== version) continue;
      pairs.push({ before: entry.before, after: entry.after, title: entry.title });
      version = entry.versionAfter;
    }
    // #z9hufufn: `reached` is the version the chain ends at; the page's current one means nothing but
    // renames' link rewrites happened since `expected`.
    return { ...applyRenameMerges(pairs, content), pairs, reached: version };
  }

  /**
   * #xgnvipyd: the rename's last pass, in its final queued task: pages and
   * boards that weren't there when it started (a duplicate or a restore of a
   * page not rewritten yet, a new page) get their links to the renamed page
   * rewritten too, resolved against the page list as it is now (the alias still
   * on, so `[[Old]]` means the renamed page unless a real page took that name).
   */
  private async rewriteLatePages(job: RenameRewrite, renamedId: PageId, rewritten: PageId[]): Promise<void> {
    // Only a link that still means the old page counts: one resolving to its old id through the
    // alias. A link already to the new name is left alone, and so is the old id once a real page
    // holds it (that page won the name; @opus-editor's review).
    if (!job.aliasKey || !this.renameAliases.has(job.aliasKey) || this.oldIdTakenOver(job)) return;
    const known = new Set(job.ids.map((id) => this.resolveId(id)));
    // N9-1: a known page touched mid-rename may have gained `[[Old]]` after its batch: plan it again.
    for (const id of job.touched) known.delete(this.resolveId(id));
    const skip = new Set([...job.skip, renamedId].map((id) => this.resolveId(id)));
    const copies = this.copyIds();
    const late = job.rewriteWith(this.linkMetas(), new Set([job.oldId]));
    const folders = new FolderSyncs();
    const reason = this.historyReason;
    this.historyReason = reason ?? "rename";
    this.inRenameRewrite += 1;
    try {
      for (const other of [...this.pages.values()]) {
        if (known.has(other.id) || skip.has(other.id) || copies.has(other.id)) continue;
        const apply = await this.planRewrite(other, late, {}, { frontmatter: true });
        if (apply && (await this.applyRenameRewrite(job, other, apply, folders)) && !rewritten.includes(other.id)) rewritten.push(other.id);
      }
    } finally {
      await this.flushRenameFolders(job, folders, rewritten);
      this.inRenameRewrite -= 1;
      this.historyReason = reason;
    }
  }

  /**
   * #gnfwib93: a rename batch's folder syncs, once per folder, before the batch counts as done (the
   * next batch, the rename's answer). A page in a folder that couldn't be synced is named as not
   * rewritten, as when its own write's folder sync failed (§1.2); `flush` logs the code.
   */
  private async flushRenameFolders(job: RenameRewrite, folders: FolderSyncs, rewritten: PageId[]): Promise<void> {
    const dropped = await this.flushFolders(folders, rewritten);
    job.failed.push(...dropped);
  }

  /**
   * #gnfwib93/#dqdr487c: sync the folders a pass wrote into, once each; the pages in a folder that
   * couldn't be synced are taken out of `written` and returned (`flush` logs the code).
   */
  private async flushFolders(folders: FolderSyncs, written: PageId[]): Promise<PageId[]> {
    const failed = new Set(await folders.flush());
    if (failed.size === 0) return [];
    const dropped = new Set([...this.pages.values()].filter((record) => failed.has(record.filePath)).map((record) => record.id));
    written.splice(0, written.length, ...written.filter((id) => !dropped.has(id)));
    return [...dropped];
  }

  /**
   * #dqdr487c: a multi-file pass (`run`, its writes given `folders`) whose folders are synced once
   * each before it counts as done. A page in a folder that couldn't be synced is named as not
   * rewritten in the operation's answer (`linksNotRewritten`, as a read-only page is); an operation
   * with no such list fails, as the write's own folder sync failing did before (§1.2). If `run`
   * throws, its folders are still synced and its error is the one thrown.
   */
  private async inFolderBatch(run: (folders: FolderSyncs) => Promise<PageId[]>): Promise<PageId[]> {
    const folders = new FolderSyncs();
    let written: PageId[];
    try {
      written = await run(folders);
    } catch (error) {
      await folders.flush();
      throw error;
    }
    const dropped = await this.flushFolders(folders, written);
    if (dropped.length > 0) {
      if (!this.notRewritten) throw new Error(`fs_folder_sync: ${dropped.length} written file(s) not made durable`);
      this.notRewritten.push(...dropped);
    }
    return written;
  }

  /**
   * #xgnvipyd: one batch of a title rename's link rewrite, as its own queued
   * task: from `start`, pages and boards until RENAME_BATCH_PAGES or
   * RENAME_BATCH_MS. Each one is looked up again (a rename meanwhile is
   * followed through the redirects) and rewritten from its current text, so a
   * save that landed between batches is kept. A file changed on disk since it
   * was read (an outside edit not yet rescanned) is re-read first, never
   * overwritten (D22/D37). Returns where the next batch starts.
   */
  private async rewriteBatch(job: RenameRewrite, start: number, rewritten: PageId[]): Promise<number> {
    const started = performance.now();
    const reason = this.historyReason;
    // The rewrite's versions say "rename"; a save between batches is an ordinary edit.
    this.historyReason = reason ?? "rename";
    const copies = this.copyIds();
    // The renamed page's ids as they are now (an outside rename of it is followed too).
    const skip = new Set([...job.skip].map((id) => this.resolveId(id)));
    // N9-2 (@opus-hunter's review): another, real page took the old id meanwhile. A page untouched
    // since the capture still says what it said then (its `[[Old]]` meant the renamed page: the
    // snapshot rule, as before). A page touched mid-rename may hold a `[[Old]]` written for the new
    // page: it is left as it is, resolving against the page list as it is now.
    const takenOver = this.oldIdTakenOver(job);
    const touched = takenOver ? new Set([...job.touched].map((id) => this.resolveId(id))) : null;
    let at = start;
    const folders = new FolderSyncs();
    this.inRenameRewrite += 1;
    try {
      for (let visited = 0; at < job.ids.length; at++, visited++) {
        if (visited >= RENAME_BATCH_PAGES || performance.now() - started > RENAME_BATCH_MS) break;
        const id = this.resolveId(job.ids[at]!);
        if (skip.has(id) || copies.has(id) || touched?.has(id)) continue;
        let other = this.pages.get(id);
        if (!other) continue;
        let apply = await this.planRewrite(other, job.rewriteText, {}, { frontmatter: true });
        if (!apply) continue;
        const info = await stat(other.filePath).catch(() => null);
        if (!info) continue;
        // #y5k39njn: also other bytes under the same file time (@graph-dev's review).
        if (await this.changedOnDiskSince(other, info)) {
          // Changed outside since it was read: take the file as it is now, then rewrite that.
          await this.refreshFromDisk({ kind: "paths", paths: new Set([other.filePath]) });
          other = this.pages.get(this.resolveId(id));
          // N9-2: changed outside after a takeover: like a page touched mid-rename, left as it is.
          if (!other || copies.has(other.id) || takenOver) continue;
          apply = await this.planRewrite(other, job.rewriteText, {}, { frontmatter: true });
          if (!apply) continue;
        }
        if (await this.applyRenameRewrite(job, other, apply, folders) && !rewritten.includes(other.id)) rewritten.push(other.id);
      }
    } finally {
      await this.flushRenameFolders(job, folders, rewritten);
      this.inRenameRewrite -= 1;
      this.historyReason = reason;
    }
    return at;
  }

  /**
   * #3c86ify2: the page's frontmatter YAML with `[[links]]` in its values
   * rewritten, or null when no value has a matching link. Only pages whose
   * properties hold `[[` (the cached property read) are read from disk.
   */
  private async rewrittenFrontmatter(
    record: PageRecord,
    rewriteText: (markdown: string, source: PageId) => { content: string; count: number },
  ): Promise<string | null> {
    if (record.kind !== "page") return null;
    const properties = await this.rawPropertiesOf(record);
    if (!properties.some((property) => JSON.stringify(property.value).includes("[["))) return null;
    let yaml: string | null;
    try {
      yaml = parseNoteTemplate(await readFile(record.filePath, "utf8")).yaml;
    } catch {
      return null;
    }
    if (yaml === null) return null;
    // The same check as the body next to it, from the same note (#35e42m7v).
    const result = rewritePropertyLinks(yaml, (text) => rewriteText(text, record.id));
    return result.count === 0 ? null : result.yaml;
  }

  /** Write a page body changed by a rewrite (D12, C1, C2): header keys and every untouched byte kept. */
  private async writeRewrittenBody(other: PageRecord, content: string, frontmatterYaml?: string, folders?: FolderSyncs): Promise<void> {
    const rewrittenAt = new Date().toISOString();
    const otherWritten = await this.writePage(
      other.filePath,
      {
        title: other.title,
        ...(other.icon ? { icon: other.icon } : {}),
        tags: other.fmTags,
        created: other.created,
        updated: rewrittenAt,
      },
      content,
      ["updated"],
      titleFromId(other.id),
      undefined,
      undefined,
      frontmatterYaml,
      folders,
    );
    other.content = noteBody(content);
    other.updated = otherWritten.frontmatter
      ? writtenVersion(rewrittenAt, otherWritten.mtimeMs)
      : mtimeVersion(otherWritten.mtimeMs);
    other.fileMtimeMs = otherWritten.mtimeMs;
    // #6iqdzmnp: this edits a page body in place without going through
    // `updateNow`; the gallery's version must move with it.
    this.pageRevision += 1;
    this.setPropertyLinks(other, otherWritten.text);
    this.refreshTags(other);
  }

  // --- unlinked mentions (v0.8 C1, #sipu2nxn, spec/api-mentions) ----------

  /** Each page's mentionable words, cached until its content changes. */
  private readonly mentionWordsByPage = new Map<PageId, { content: string; words: Set<string> }>();
  /** Inverted index: word → pages whose mentionable text has it. */
  private readonly mentionPostings = new Map<string, Set<PageId>>();

  /**
   * Bring the word index up to date: only pages whose content changed since
   * the last request are tokenised again (one identity check per page).
   */
  private syncMentionIndex(): void {
    const drop = (id: PageId, words: Set<string>) => {
      for (const word of words) {
        const pages = this.mentionPostings.get(word);
        if (!pages) continue;
        pages.delete(id);
        if (pages.size === 0) this.mentionPostings.delete(word);
      }
    };
    const copies = this.copyIds();
    for (const [id, entry] of this.mentionWordsByPage) {
      const record = this.pages.get(id);
      if (!record || record.kind !== "page" || copies.has(id)) {
        drop(id, entry.words);
        this.mentionWordsByPage.delete(id);
      }
    }
    for (const record of this.pages.values()) {
      if (record.kind !== "page" || copies.has(record.id)) continue;
      this.mentionWordsOf(record);
    }
  }

  /** One page's mention words in the postings, unless they're already there for this content. */
  private mentionWordsOf(record: PageRecord): void {
    const cached = this.mentionWordsByPage.get(record.id);
    if (cached && cached.content === record.content) return;
    if (cached) {
      for (const word of cached.words) {
        const pages = this.mentionPostings.get(word);
        if (!pages) continue;
        pages.delete(record.id);
        if (pages.size === 0) this.mentionPostings.delete(word);
      }
    }
    const words = new Set(mentionWords(mentionableText(record.content)));
    for (const word of words) {
      let pages = this.mentionPostings.get(word);
      if (!pages) this.mentionPostings.set(word, (pages = new Set()));
      pages.add(record.id);
    }
    this.mentionWordsByPage.set(record.id, { content: record.content, words });
  }

  /** The terms page `id` is mentioned by: its title and frontmatter `aliases` (decision 4). */
  private async mentionTermsOf(id: PageId): Promise<string[]> {
    const record = this.pages.get(id);
    if (!record) return [];
    const raw = await this.rawPropertiesOf(record);
    const properties = typedProperties(raw, await this.typeOfKeys(raw.map((property) => property.key)));
    // `aliases` in any case, the first in file order (#ippqkgus), as Obsidian reads it.
    const aliasKey = frontmatterKey(properties.map((property) => property.key), "aliases");
    const aliases = properties.find((property) => property.key === aliasKey)?.value;
    const list = Array.isArray(aliases) ? aliases : typeof aliases === "string" ? [aliases] : [];
    return mentionTerms(record.title, list.map(String));
  }

  /** `GET /pages/:id/mentions`: pages that mention this one as plain text. */
  mentions(id: PageId): Promise<PageMentions[]> {
    return this.enqueue(async () => {
      const target = this.require(this.resolveId(id));
      if (target.kind !== "page") throw badRequest("Unlinked mentions are for pages");
      const terms = await this.mentionTermsOf(target.id);
      const out: PageMentions[] = [];
      let counts: Map<PageId, number> | undefined;
      if (this.lazyIndex) {
        // B2: no inverted word index on the heap. Scan the pages' text (the
        // mentionable check is `findMentions` anyway), in page order.
        for (const record of this.pages.values()) {
          if (record.id === target.id || record.kind !== "page") continue;
          const found = findMentions(record.content, terms);
          if (found.length === 0) continue;
          out.push({
            page: metaOf(record, (counts ??= this.childCounts()).get(record.id) ?? 0),
            updated: record.updated,
            mentions: found.map((mention) => ({ ...mention, snippet: mentionSnippet(record.content, mention) })),
          });
        }
        // The store's copies are excluded (they are not pages of the tree).
        return out
          .filter((entry) => !this.copyIds().has(entry.page.id))
          .sort((a, b) => a.page.title.localeCompare(b.page.title) || a.page.id.localeCompare(b.page.id));
      }
      this.syncMentionIndex();
      // Candidates: pages holding every word of some term (posting lists intersected).
      const candidates = new Set<PageId>();
      for (const term of terms) {
        const lists = mentionWords(term).map((word) => this.mentionPostings.get(word) ?? new Set<PageId>());
        lists.sort((a, b) => a.size - b.size);
        const [first, ...rest] = lists;
        for (const page of first ?? []) if (rest.every((list) => list.has(page))) candidates.add(page);
      }
      candidates.delete(target.id);
      for (const pageId of candidates) {
        const record = this.pages.get(pageId);
        if (!record) continue;
        const found = findMentions(record.content, terms);
        if (found.length === 0) continue;
        out.push({
          page: metaOf(record, (counts ??= this.childCounts()).get(record.id) ?? 0),
          updated: record.updated,
          mentions: found.map((mention) => ({ ...mention, snippet: mentionSnippet(record.content, mention) })),
        });
      }
      return out.sort((a, b) => a.page.title.localeCompare(b.page.title) || a.page.id.localeCompare(b.page.id));
    });
  }

  /**
   * `POST /pages/:id/mentions/link`: turn mentions of page `id` in `source`
   * into links. Conditional (D22): a changed file, a stale version, or a
   * position that is no longer a mention is a 409 and nothing is written.
   */
  linkMentions(id: PageId, input: LinkMentionsInput): Promise<LinkMentionsResult> {
    return this.enqueue(async () => {
      const target = this.require(this.resolveId(id));
      if (target.kind !== "page") throw badRequest("Unlinked mentions are for pages");
      if (typeof input.source !== "string") throw badRequest("source is required");
      const source = this.require(this.resolveId(input.source));
      if (source.kind !== "page" || source.id === target.id) throw badRequest("source must be another page");
      if (input.all !== true && (!Array.isArray(input.positions) || input.positions.length === 0 || !input.positions.every((position) => Number.isInteger(position)))) {
        throw badRequest("Pass positions (mention offsets) or all: true");
      }
      let info;
      try {
        info = await stat(source.filePath);
      } catch {
        info = null;
      }
      // #y5k39njn: other bytes under the same file time are a change too (@graph-dev's review).
      if ((await this.changedOnDiskSince(source, info)) || (input.expectedUpdated !== undefined && input.expectedUpdated !== source.updated)) {
        throw conflict("This page changed on disk.");
      }
      const found = findMentions(source.content, await this.mentionTermsOf(target.id));
      let chosen = found;
      if (input.all !== true) {
        const byIndex = new Map(found.map((mention) => [mention.index, mention]));
        chosen = [];
        for (const position of new Set(input.positions)) {
          const mention = byIndex.get(position);
          if (!mention) throw conflict("That mention changed; reload the mentions.");
          chosen.push(mention);
        }
      }
      if (chosen.length === 0) return { linked: 0, rewrittenPages: [] };
      // As Obsidian 1.14.4 writes it: the text as written when that bare text
      // resolves to the page (a title match), else `[[target|text]]` (an alias,
      // or a title that isn't the file name).
      const metas = this.pageMetas();
      const { target: linkTarget, alias: autoAlias } = linkTargetFor(metaOf(target, this.directChildCount(target.id)), metas);
      // The bare text must resolve in both apps: in Obsidian a link names the
      // file, so a title that isn't the file name (autoAlias) always gets a target.
      const linkFor = (mention: { text: string }) =>
        mentionLink(linkTarget, mention.text, autoAlias === "" && resolveWikilink(mention.text, metas, source.id)?.id === target.id);
      await this.writeRewrittenBody(source, linkMentionsIn(source.content, chosen, linkFor));
      this.recomputeSource(source.id);
      return { linked: chosen.length, rewrittenPages: [source.id] };
    });
  }

  /** D20: the id (and therefore file path) follows the title. Boards keep `.canvas`. */
  private async renameTarget(
    id: PageId,
    parentId: PageId | null,
    title: string,
    kind: PageKind = "page",
    exact = false,
  ): Promise<PageId> {
    const folder = parentOf(id) ?? parentId;
    const stem = childPageId(folder, title);
    const desired = `${stem}${idExtension(kind)}`;
    if (desired === id) return id;
    // Case-only change: same file on case-insensitive file systems.
    if (desired.toLowerCase() === id.toLowerCase()) return desired;
    const taken = new Set(
      [...this.pages.keys(), ...this.folders.keys()].filter((key) => key !== id).map(collisionKey),
    );
    const target = await this.freeTarget(stem, await this.hasFolderOnDisk(id), taken, kind);
    // #5q4vaacm, #hazfav7a: `exact` takes this name or nothing (checked here, in the store's queue, before any write).
    if (exact && target !== desired) throw nameTaken(title);
    return target;
  }

  /**
   * #7prbquxu: the rows folder this base owns: the marker and its filter agree, the folder
   * is a plain folder, and it sits next to the base under the same name. Else null.
   */
  private ownedRowsOf(record: PageRecord, id: PageId): PageId | null {
    let rows: string | null;
    try {
      rows = ownedRowsFolder(parseBase(record.baseSource ?? ""));
    } catch {
      return null;
    }
    if (rows === null || rows !== id.slice(0, -idExtension("base").length)) return null;
    return this.folders.has(rows) ? rows : null;
  }

  /** #zy9dqwwz: the database that owns folder `id` (`<id>.base` next to it, its marker naming it), if any. */
  private ownerOfRowsFolder(id: PageId): PageId | null {
    const baseId = `${id}${idExtension("base")}`;
    const record = this.pages.get(baseId);
    return record?.kind === "base" && this.ownedRowsOf(record, baseId) === id ? baseId : null;
  }

  /**
   * #zy9dqwwz (@lead): move a database and its own rows folder together, in one queued job: both places are
   * checked free first; the base moves, then the folder (the base goes back if the folder can't), then the
   * marker and filter name the folder's new id. Links follow each, as for any move.
   */
  private async moveDatabaseNow(baseId: PageId, rows: PageId, parentId: PageId | null): Promise<Page> {
    const segment = rows.split("/").pop() ?? rows;
    const newRows = parentId ? `${parentId}/${segment}` : segment;
    if (newRows === rows) return this.getAny(baseId);
    if (parentId !== null && (parentId === rows || parentId.startsWith(`${rows}/`))) {
      throw badRequest("cannot move a database into its own rows folder");
    }
    const folderTaken =
      [...this.pages.keys(), ...this.folders.keys()].some((key) => key !== rows && collisionKey(key) === collisionKey(newRows)) ||
      (await pathExists(this.folderPathFor(newRows))) ||
      (await this.itemFileExists(newRows));
    // #pypzxe6i: the shared refusal, said in the user's language ("“Plants” is already used here").
    if (folderTaken) throw nameTaken(segment);
    const oldParent = parentOf(baseId);
    await this.moveNow(baseId, parentId, { alone: true });
    const newBase = `${newRows}${idExtension("base")}`;
    try {
      await this.relocateFolderNow(rows, newRows);
    } catch (error) {
      // The folder stayed: the database goes back next to it.
      await this.moveNow(newBase, oldParent, { alone: true }).catch(() => undefined);
      throw error;
    }
    const record = this.pages.get(newBase);
    if (record) {
      const source = record.baseSource ?? "";
      const text = updateBaseSource(source, withOwnedRows(parseBase(source), newRows));
      if (text !== source) await this.writeBaseFile(record, text);
    }
    this.reindexAll();
    return this.getAny(newBase);
  }

  /** A new name for an owned database: free as a base **and** as a folder (its rows move too). */
  private async renameOwnedTarget(id: PageId, parentId: PageId | null, title: string, rows: PageId, exact = true): Promise<PageId> {
    const folder = parentOf(id) ?? parentId;
    const stem = childPageId(folder, title);
    const desired = `${stem}${idExtension("base")}`;
    if (desired === id) return id;
    // Case-only change: the same file and folder on case-insensitive file systems.
    if (desired.toLowerCase() === id.toLowerCase()) return desired;
    const taken = new Set(
      [...this.pages.keys(), ...this.folders.keys()].filter((key) => key !== id && key !== rows).map(collisionKey),
    );
    const target = await this.freeTarget(stem, true, taken, "base");
    // #hazfav7a: a database that owns its rows renames exactly too (the base and its folder keep one name).
    if (exact && target !== desired) throw nameTaken(title);
    return target;
  }

  private hasChildren(id: PageId): boolean {
    const prefix = `${id}/`;
    for (const key of this.pages.keys()) if (key.startsWith(prefix)) return true;
    return false;
  }

  /**
   * Whether a page's sub-page folder goes along with a rename or move. The index
   * alone is not enough (#q3wp8gb2): `Plan/` may still exist on disk with no
   * indexed sub-page (the sub-page was deleted or moved out, or it holds only
   * plain folders/files like `Plan/a.png`). `removeNow` already checks the disk.
   */
  private async hasFolderOnDisk(id: PageId): Promise<boolean> {
    const record = this.pages.get(id);
    return record?.kind === "page" && (await pathExists(join(this.root, id)));
  }

  /**
   * First of `base`, `base 2`, `base 3`, … that no other page **or board**
   * uses (compared case-insensitively, v1.7) and that is free on disk as both
   * `.md` and `.canvas`. A page with sub-pages also needs its folder name free.
   * `base` is the id without extension; boards get `.canvas` appended.
   */
  private async freeTarget(
    base: PageId,
    withFolder: boolean,
    taken: ReadonlySet<string>,
    kind: PageKind = "page",
    /** First suffix to try: 1 = the bare `base`, 2 = `base 2`. */
    startAt = 1,
  ): Promise<PageId> {
    for (let suffix = startAt; ; suffix += 1) {
      const candidate = suffix === 1 ? base : `${base} ${suffix}`;
      if (taken.has(candidate.toLowerCase())) continue;
      // A page id ending in `.canvas` or `.base` would read as a board or base id.
      if (kind === "page" && keepsExtension(candidate)) continue;
      if (await this.itemFileExists(candidate)) continue;
      if (withFolder && (await pathExists(join(this.root, candidate)))) continue;
      return `${candidate}${idExtension(kind)}`;
    }
  }

  /** Where a record's file goes when its id becomes `newId` (same extension). */
  private movedFilePath(record: PageRecord, newId: PageId): string {
    const suffix = record.filePath.slice(resolve(this.root, record.id).length);
    const absolute = resolve(this.root, `${newId}${suffix}`);
    if (!absolute.startsWith(`${this.root}${sep}`)) throw badRequest("Page id escapes the vault");
    return absolute;
  }

  /** Move a page file and its child folder, remapping ids without rewriting content. */
  private async relocateNow(id: PageId, newId: PageId): Promise<PageId[]> {
    const record = this.pages.get(id);
    if (!record) throw notFound("Page not found");
    if (id === newId) return [];

    const oldDir = join(this.root, id);
    const newDir = join(this.root, newId);
    const takeFolder = await this.hasFolderOnDisk(id);
    // A rename of a dir onto an empty dir succeeds silently on Linux: refuse first, nothing moved.
    if (takeFolder && (await folderTargetTaken(oldDir, newDir))) throw nameTaken(titleFromId(newId));

    const newFile = this.movedFilePath(record, newId);
    await mkdir(dirname(newFile), { recursive: true });
    this.markOwnWrite(record.filePath, newFile, ...(takeFolder ? [oldDir, newDir] : []));
    if (takeFolder) {
      await mkdir(dirname(newDir), { recursive: true });
      await rename(oldDir, newDir);
    }

    try {
      await movePageFile(record.filePath, newFile);
    } catch (error) {
      if (takeFolder) await rename(newDir, oldDir).catch(() => undefined);
      // #e3mwuspu: another app made a file at the new name since the check: nothing moves, named.
      if (isEexist(error)) throw Object.assign(conflict(`“${newId.split("/").pop() ?? newId}” was just made in another app, so nothing was moved or renamed.`), { nameTaken: true });
      throw error;
    }

    const moved: Array<{ oldId: PageId; oldPath: string; record: PageRecord }> = [];
    for (const [key, value] of [...this.pages]) {
      if (key !== id && !key.startsWith(`${id}/`)) continue;
      this.pages.delete(key);
      const movedId = `${newId}${key.slice(id.length)}`;
      moved.push({
        oldId: key,
        oldPath: value.filePath,
        record: this.movedRecord(value, movedId, this.movedFilePath(value, movedId)),
      });
    }
    for (const { oldId, oldPath, record: value } of moved) {
      this.pages.set(value.id, value);
      this.redirects.delete(value.id);
      this.addRedirect(oldId, value.id);
      this.moveNotedBytes(oldPath, value.filePath);
      this.noteStoreMove(oldPath, value.filePath);
    }
    // D20: each page's history follows it.
    for (const { oldId, record: value } of moved) {
      if (hasHistory(value.kind)) await this.followHistory(oldId, value.id);
    }

    await this.syncFolders();

    const moves = moved.map(({ oldId, record: value }) => ({ from: oldId, to: value.id }));
    // D23: sub-pages now live in another folder; fix their attachment links.
    const relinked = await this.relinkMoved(moves);
    // D25: board cards pointing at moved pages/boards follow them.
    const boards = await this.rewriteBoardCards(moves);
    // #ekp8ns58: the page's folder moved with it, so other pages' links INTO it follow, as for a plain
    // folder move: path links to sub-pages (`[[P/Sub]]`), file embeds and links (`![[P/a.png]]`, the
    // table's `\|`) and Markdown links (`![](P/a.png)`), bytes kept. `[[P]]` itself is the title
    // rewrite's (rewriteLinksTo); this only matches the `P/` prefix.
    // #ber4hvce: during a rename (N9) the other pages' pass joins the rename's batches and journal. The
    // renamed page's own links into its folder (`[[P/Sub]]`) follow here, in the rename's first step, so
    // the page it answers with is the one on disk: an editor's next save carries that version and never
    // meets a conflict from its own rename. Before the rewrite is captured, so I/O may fail here.
    let folderLinks: PageId[] = [];
    if (takeFolder && this.deferRewrites) {
      const own = this.pages.get(newId);
      const before = own?.content ?? null;
      // N10: a Keep mine from the editor's version before its rename merges this change, so the chain
      // starts where the rename's own write began (the version that write replaced), as versionMatches does.
      const chainFrom = own ? this.renameChainStart(own) : null;
      const others = new Set([...this.pages.keys()].filter((key) => key !== newId));
      // Never let this one page drop the rename's batched rewrite of all the others (#xgnvipyd's rule for
      // phase A): a failure is logged, and the batches, whose folder part covers this page too, try it again.
      this.deferredFolder = { from: id, to: newId };
      try {
        folderLinks = await this.rewriteEverywhere(others, this.folderRewriteText(id, newId), {}, { frontmatter: true });
        const after = this.pages.get(newId);
        if (before !== null && chainFrom !== null && after && after.content !== before) {
          this.rememberRenameRewrite(newId, before, after.content, chainFrom, after.updated, newId.slice(newId.lastIndexOf("/") + 1));
        }
      } catch (error) {
        console.warn(`[gumply] rename: ${newId}'s own links into its folder not rewritten yet (the rename's batches try again):`, error instanceof Error ? error.message : error);
      }
    } else if (takeFolder) folderLinks = await this.rewriteFolderLinks(id, newId);
    return [...new Set([...relinked, ...boards, ...folderLinks])];
  }

  /**
   * D23 "On move": rewrite the attachment links of pages whose folder changed
   * so they stay note-relative. Returns the ids of pages whose file changed.
   */
  private async relinkMoved(
    moves: ReadonlyArray<{ from: PageId; to: PageId }>,
    options: RelinkOptions = {},
  ): Promise<PageId[]> {
    const relevant = moves.filter(({ from, to }) => noteFolder(from) !== noteFolder(to));
    if (relevant.length === 0) return [];
    const reason = this.historyReason;
    this.historyReason = reason ?? "move";
    try {
      return await this.inFolderBatch((folders) => this.relinkEach(relevant, options, folders));
    } finally {
      this.historyReason = reason;
    }
  }

  private async relinkEach(
    relevant: ReadonlyArray<{ from: PageId; to: PageId }>,
    options: RelinkOptions,
    folders: FolderSyncs,
  ): Promise<PageId[]> {
    const files = await this.attachmentFiles();
    // #sj5a2trb: relative links to any vault file follow the note, so `exists` sees the whole vault.
    const exists = (path: string) => files.has(path) || existsSync(join(this.root, path));
    const changed: PageId[] = [];
    const copies = this.copyIds();
    for (const { from, to } of relevant) {
      const record = this.pages.get(to);
      // Boards reference attachments vault-root (JSON Canvas), never relative. D43: copies are never rewritten.
      if (!record || record.kind !== "page" || copies.has(record.id)) continue;
      const next = relinkAttachments(record.content, from, to, exists, options);
      if (next === record.content) continue;
      const at = new Date().toISOString();
      const written = await this.writePage(
        record.filePath,
        {
          title: record.title,
          ...(record.icon ? { icon: record.icon } : {}),
          tags: record.fmTags,
          created: record.created,
          updated: at,
        },
        next,
        ["updated"],
        titleFromId(record.id),
        undefined,
        undefined,
        undefined,
        folders,
      );
      record.content = noteBody(next);
      record.updated = written.frontmatter ? writtenVersion(at, written.mtimeMs) : mtimeVersion(written.mtimeMs);
      record.fileMtimeMs = written.mtimeMs;
      changed.push(record.id);
    }
    // #6iqdzmnp: rewriting a note's attachment links edits its body in place.
    if (changed.length > 0) this.pageRevision += 1;
    return changed;
  }

  /** Vault paths of every file under `attachments/` (any depth). */
  private async attachmentFiles(): Promise<Set<string>> {
    const out = new Set<string>();
    const walk = async (dir: string, prefix: string) => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const path = `${prefix}/${entry.name}`;
        if (entry.isDirectory()) await walk(join(dir, entry.name), path);
        else out.add(path);
      }
    };
    await walk(join(this.root, ATTACHMENTS_DIR), ATTACHMENTS_DIR);
    return out;
  }

  private async removeNow(id: PageId): Promise<DeletePageResult> {
    if (this.folders.has(id)) return this.removeFolderNow(id);
    const record = this.require(id);
    const deleted = this.subtreeIds(id);
    const trashId = await this.freeTrashId();
    const trashDir = join(this.root, ".trash", trashId);
    const file = relative(this.root, record.filePath).split(sep).join("/");
    const pageInTrash = join(trashDir, file);
    const childDir = join(this.root, id);
    const childInTrash = join(trashDir, id);
    const pageExists = await pathExists(record.filePath);
    // Only pages have a sub-page folder; for a board `id` is the file itself.
    const childExists = record.kind === "page" && (await pathExists(childDir));

    // The in-memory index can briefly outlive the files (e.g. a late autosave
    // racing a delete, or a partially completed trash move). If the page and
    // its child folder are both gone, the delete already happened: drop the
    // stale index entries instead of failing with ENOENT (#fny35jmn).
    if (!pageExists && !childExists) {
      console.warn(
        `[gumply] delete ${id}: file already missing (${record.filePath}); dropping stale index entry`,
      );
      for (const deletedId of deleted) this.pages.delete(deletedId);
      this.reindexAll();
      return { trashId: "", deleted };
    }

    // §3: the last state of each page and board goes into history before the Trash.
    for (const deletedId of deleted) {
      const doomed = this.pages.get(deletedId);
      if (doomed) await this.snapshotRecord(doomed, this.historySource, "trash");
      this.forgetSessionBytes(deletedId);
    }

    const manifest: TrashManifest = {
      id,
      trashId,
      deleted,
      deletedAt: new Date().toISOString(),
      file,
    };

    try {
      await mkdir(dirname(pageInTrash), { recursive: true });
      await writeAtomic(join(trashDir, "meta.json"), JSON.stringify(manifest, null, 2));
      if (pageExists) await rename(record.filePath, pageInTrash);
      if (childExists) {
        await mkdir(dirname(childInTrash), { recursive: true });
        await rename(childDir, childInTrash);
      }
    } catch (error) {
      const code = (error as { code?: string }).code ?? "unknown";
      console.error(
        `[gumply] delete ${id} failed (path=${record.filePath}, code=${code}):`,
        error,
      );
      // Best-effort rollback so a failed delete never loses the page.
      await rename(pageInTrash, record.filePath).catch(() => undefined);
      await rename(childInTrash, childDir).catch(() => undefined);
      await rm(trashDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    // plan/page-ink: each deleted page's ink goes into the same Trash entry, so Restore brings it back.
    for (const deletedId of deleted) {
      await trashInk(this.root, trashDir, deletedId).catch((error) => console.warn(`[gumply] ink of ${deletedId} didn't go to the Trash:`, error));
    }

    for (const deletedId of deleted) this.pages.delete(deletedId);
    await this.syncFolders();
    this.reindexAll();
    return { trashId, deleted };
  }

  // --- trash (D11, #ppag3ugh) ---------------------------------------------

  private get trashRoot(): string {
    return join(this.root, ".trash");
  }

  /**
   * A Gumply trash entry, validated: a plain `[A-Za-z0-9-]` id, a real
   * directory directly in `.trash/` (no symlink), and a manifest whose ids are
   * valid and whose file stays inside the entry. Anything else is "not found".
   */
  private async openTrashEntry(trashId: string): Promise<TrashEntry> {
    if (typeof trashId !== "string" || !/^[A-Za-z0-9-]+$/.test(trashId)) throw badRequest("Invalid trash id");
    const entry = await this.readTrashEntry(trashId);
    if (!entry) throw notFound("Trash entry not found");
    return entry;
  }

  private async readTrashEntry(trashId: string): Promise<TrashEntry | null> {
    const dir = join(this.trashRoot, trashId);
    try {
      // Neither `.trash` nor the entry may be a symlink (to somewhere else).
      if (!(await lstat(this.trashRoot)).isDirectory() || !(await lstat(dir)).isDirectory()) return null;
      const manifest = JSON.parse(await readFile(join(dir, "meta.json"), "utf8")) as Partial<TrashManifest>;
      if (!manifest || typeof manifest.id !== "string" || !isValidPageId(manifest.id)) return null;
      const top = manifest.id;
      const rows = manifest.kind === "rows";
      const deleted = Array.isArray(manifest.deleted)
        ? manifest.deleted.filter(
            (id): id is PageId =>
              typeof id === "string" &&
              isValidPageId(id) &&
              // A group of rows: only pages directly in their folder (the folder itself isn't in the Trash).
              (rows ? parentOf(id) === top : id === top || id.startsWith(`${top}/`)),
          )
        : [];
      if (rows && deleted.length === 0) return null;
      if (!rows && !deleted.includes(top)) deleted.unshift(top);
      const folder = manifest.kind === "folder";
      // v1.7 manifests name the file (`.md` or `.canvas`); older ones mean `.md`.
      const file =
        typeof manifest.file === "string" && manifest.file.length > 0 ? manifest.file : folder ? top : `${top}.md`;
      if (!this.insideTrashEntry(dir, file)) return null;
      const deletedAt = typeof manifest.deletedAt === "string" ? manifest.deletedAt : (await stat(dir)).mtime.toISOString();
      const linked = (value: unknown) => (typeof value === "string" && /^[A-Za-z0-9-]+$/.test(value) ? value : undefined);
      const withId = linked(manifest.with);
      const partOf = linked(manifest.partOf);
      return {
        trashId,
        dir,
        id: top,
        file,
        deleted,
        deletedAt,
        folder,
        ...(withId ? { with: withId } : {}),
        ...(partOf ? { partOf } : {}),
        ...(rows ? { rows: true } : {}),
      };
    } catch {
      return null;
    }
  }

  /** Every valid Gumply entry in `.trash/` (other files there are ignored). */
  private async trashEntries(): Promise<TrashEntry[]> {
    let names: string[];
    try {
      names = await readdir(this.trashRoot);
    } catch {
      return [];
    }
    const entries: TrashEntry[] = [];
    for (const name of names) {
      if (!/^[A-Za-z0-9-]+$/.test(name)) continue;
      const entry = await this.readTrashEntry(name);
      if (entry) entries.push(entry);
    }
    return entries;
  }

  private insideTrashEntry(dir: string, file: string): boolean {
    const absolute = resolve(dir, file);
    return absolute.startsWith(`${resolve(dir)}${sep}`);
  }

  /** The trashed file of `id` within an entry (sub-pages: `<id>.md` / board id). */
  private trashedFileOf(entry: TrashEntry, id: PageId): string {
    if (id === entry.id) return entry.file;
    return keepsExtension(id) || id.toLowerCase().endsWith(".md") ? id : `${id}.md`;
  }

  /**
   * Read a trashed file as a record, only if it is a regular file whose real
   * path is inside the entry (a symlink planted in `.trash/` can't expose
   * anything outside it).
   */
  private async readTrashedRecord(entry: TrashEntry, id: PageId): Promise<PageRecord | null> {
    const rel = this.trashedFileOf(entry, id);
    if (!this.insideTrashEntry(entry.dir, rel)) return null;
    const absolute = resolve(entry.dir, rel);
    try {
      if (!(await lstat(absolute)).isFile()) return null;
      const [real, realDir] = await Promise.all([realpath(absolute), realpath(entry.dir)]);
      if (!real.startsWith(`${realDir}${sep}`)) return null;
      return await this.readRecord(absolute, id);
    } catch {
      return null;
    }
  }

  /**
   * A trashed plain folder (D33): a real directory whose real path is inside
   * the entry. Returns it, or null.
   */
  private async trashedFolderPath(entry: TrashEntry): Promise<string | null> {
    if (!entry.folder || !this.insideTrashEntry(entry.dir, entry.file)) return null;
    const absolute = resolve(entry.dir, entry.file);
    try {
      if (!(await lstat(absolute)).isDirectory()) return null;
      const [real, realDir] = await Promise.all([realpath(absolute), realpath(entry.dir)]);
      return real.startsWith(`${realDir}${sep}`) ? absolute : null;
    } catch {
      return null;
    }
  }

  /** Files in a trashed folder that aren't pages or boards (never follows links). */
  private async countOtherFiles(dir: string): Promise<number> {
    let count = 0;
    const walk = async (path: string) => {
      let entries;
      try {
        entries = await readdir(path, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of entries) {
        if (item.isDirectory()) await walk(join(path, item.name));
        else if (item.isFile() && !ITEM_FILE.test(item.name)) count += 1;
      }
    };
    await walk(dir);
    return count;
  }

  /** A folder page or a plain folder still at `id` (restore targets). */
  private async folderExists(id: PageId): Promise<boolean> {
    if (this.pages.get(id)?.kind === "page") return true;
    const absolute = resolve(this.root, id);
    if (!absolute.startsWith(`${this.root}${sep}`)) return false;
    return lstat(absolute).then((info) => info.isDirectory(), () => false);
  }

  private async trashItemFor(entry: TrashEntry): Promise<TrashItem | null> {
    const folderPath = entry.folder ? await this.trashedFolderPath(entry) : null;
    if (entry.folder && !folderPath) return null;
    const name = entry.id.split("/").pop() ?? entry.id;
    const top: { kind: TrashItem["kind"]; title: string; icon?: string } | null =
      folderPath || entry.rows ? { kind: "folder", title: name } : await this.readTrashedRecord(entry, entry.id);
    if (!top) return null;
    const children: TrashedPage[] = [];
    const ids = entry.deleted.filter((id) => id !== entry.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const present = new Set([entry.id]);
    for (const id of ids) {
      const record = await this.readTrashedRecord(entry, id);
      if (!record) continue;
      present.add(id);
      const parent = parentOf(id);
      children.push({
        id,
        kind: record.kind,
        title: record.title,
        ...(record.icon ? { icon: record.icon } : {}),
        parentId: parent !== null && present.has(parent) ? parent : entry.id,
      });
    }
    const originalParentId = parentOf(entry.id);
    const parent = originalParentId === null ? undefined : this.pages.get(originalParentId);
    // The folder it was in: a folder page by its title, a plain folder (D33) by its name.
    const originalParentTitle =
      originalParentId === null
        ? null
        : parent && parent.kind === "page"
          ? parent.title
          : (await this.folderExists(originalParentId))
            ? (originalParentId.split("/").pop() ?? originalParentId)
            : null;
    return {
      trashId: entry.trashId,
      id: entry.id,
      kind: top.kind,
      title: top.title,
      ...(top.icon ? { icon: top.icon } : {}),
      parentId: null,
      deletedAt: entry.deletedAt,
      originalParentId,
      originalParentTitle,
      children,
      ...(folderPath ? { otherFiles: await this.countOtherFiles(folderPath) } : {}),
      ...(await this.trashedRowsOf(entry)),
      ...(entry.rows ? { undoRows: children.length } : {}),
    };
  }

  /** #7prbquxu phase 4a (note c): a database deleted with its rows says how many rows (and other files) go with it. */
  private async trashedRowsOf(entry: TrashEntry): Promise<{ rows?: number; otherFiles?: number }> {
    const rows = entry.with ? await this.readTrashEntry(entry.with) : null;
    if (!rows) return {};
    const item = await this.trashItemFor(rows);
    if (!item) return {};
    const count = item.children.filter((child) => child.kind !== "folder").length;
    return { rows: count, ...(item.otherFiles ? { otherFiles: item.otherFiles } : {}) };
  }

  private async listTrashNow(): Promise<TrashItem[]> {
    const items: TrashItem[] = [];
    const entries = await this.trashEntries();
    const ids = new Set(entries.map((entry) => entry.trashId));
    for (const entry of entries) {
      // A database's rows folder is in the Trash with it: one item (restored together).
      if (entry.partOf && ids.has(entry.partOf)) continue;
      const item = await this.trashItemFor(entry);
      if (item) items.push(item);
    }
    return items.sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : a.deletedAt > b.deletedAt ? -1 : 0));
  }

  private async getTrashedNow(trashId: string, id?: PageId): Promise<TrashedDocument> {
    const entry = await this.openTrashEntry(trashId);
    const item = await this.trashItemFor(entry);
    if (!item) throw notFound("Trash entry not found");
    const target = id ?? entry.id;
    // A group of rows (#7prbquxu): like a folder, the item itself has no document.
    if (entry.rows && target === entry.id) return { item, page: null };
    if (typeof target !== "string" || !entry.deleted.includes(target)) throw notFound("Page not found in this trash entry");
    // A folder has no document of its own: the client shows its children.
    if (entry.folder && target === entry.id) return { item, page: null };
    const record = await this.readTrashedRecord(entry, target);
    if (!record) throw notFound("Page not found in this trash entry");
    const childCount = entry.deleted.filter((other) => parentOf(other) === target).length;
    const meta = metaOf({ ...record, parentId: parentOf(target) }, childCount);
    if (record.kind === "whiteboard" && record.board) {
      return { item, page: { ...meta, content: "" }, board: record.board };
    }
    if (record.kind === "base") return { item, page: { ...meta, content: "" } };
    return { item, page: { ...meta, content: record.content } };
  }

  /**
   * Where a restored item goes (#ppag3ugh): its own name when free, else the
   * next free ` N` of that name without any ` N` it already had ("Alpha 2"
   * taken → "Alpha 3", never "Alpha 2 2"). Compared like D20 collisions.
   */
  private async restoreTarget(
    folder: PageId | null,
    stem: string,
    withFolder: boolean,
    taken: ReadonlySet<string>,
    kind: PageKind,
  ): Promise<PageId> {
    const prefix = folder ? `${folder}/` : "";
    const own = `${prefix}${stem}${idExtension(kind)}`;
    const first = await this.freeTarget(`${prefix}${stem}`, withFolder, taken, kind);
    if (first === own) return own;
    // "Sprint 12" stays a name of its own; only a D20 sibling of an
    // existing "Alpha" counts as "Alpha" + a number.
    const bare = stem.replace(/ \d+$/, "");
    const bareId = `${prefix}${bare}`;
    const family =
      bare !== stem &&
      bare.length > 0 &&
      (taken.has(bareId.toLowerCase()) ||
        (await this.itemFileExists(bareId)) ||
        (await this.folderExists(bareId)));
    return this.freeTarget(`${prefix}${family ? bare : stem}`, withFolder, taken, kind, 2);
  }

  /**
   * A restored page or board that got a new name: its title follows it
   * (D20), so the tree, search and links can tell the two apart. A page only
   * changes a `title:` it already had (a plain note's title is its file name);
   * a board drops a `gumply.title` the new name replaces.
   */
  private async retitleRestored(id: PageId): Promise<void> {
    const record = this.pages.get(id);
    if (!record) return;
    if (record.kind === "whiteboard" && record.board) {
      const stem = boardStem(id);
      if (record.title === stem) return;
      await this.saveBoardRecord(record, withBoardTitle(record.board, stem, stem));
      record.title = stem;
      return;
    }
    const name = titleFromId(id);
    if (!record.explicitTitle || record.title === name) return;
    const written = await this.writePage(
      record.filePath,
      {
        title: name,
        ...(record.icon ? { icon: record.icon } : {}),
        tags: record.fmTags,
        created: record.created,
        updated: record.updated,
      },
      record.content,
      ["title"],
      name,
    );
    record.title = name;
    record.fileMtimeMs = written.mtimeMs;
    // #2xx3uae4: `updated:` is kept, but the file's time moved; a later read reports the newer.
    record.updated = written.frontmatter ? writtenVersion(record.updated, written.mtimeMs) : mtimeVersion(written.mtimeMs);
  }

  /**
   * Put an entry back (#ppag3ugh): where it was when its folder page still
   * exists, otherwise at the top level; a taken name gets ` 2`, ` 3`, … (D20).
   * Sub-pages come back inside it. Attachment links and board cards follow a
   * changed location (D23, D25).
   */
  private async restoreNow(trashId: string, targetId?: PageId): Promise<RestoreResult> {
    const entry = await this.openTrashEntry(trashId);
    if (entry.folder) return this.restoreFolderNow(entry, targetId);
    if (entry.rows) return this.restoreRowsNow(entry);
    if (entry.with && targetId === undefined) {
      const rows = await this.readTrashEntry(entry.with);
      if (rows) return this.restoreWithRowsNow(entry, rows);
    }
    const pageSource = resolve(entry.dir, entry.file);
    // Only a real file comes back (never a symlink planted in `.trash/`).
    if (!(await this.readTrashedRecord(entry, entry.id))) throw notFound("Trash entry not found");

    const kind: PageKind = kindOfFile(entry.file);
    // Boards (`.canvas`) have no sub-page folder; a page's must be a real one.
    const childSource = join(entry.dir, entry.id);
    const hasFolder = kind === "page" && (await lstat(childSource).then((info) => info.isDirectory(), () => false));

    const originalParent = parentOf(entry.id);
    // Its folder: a folder page, or a plain folder (D33) that still exists.
    const parentAlive = originalParent === null || (await this.folderExists(originalParent));
    const folder = parentAlive ? originalParent : null;
    const name = entry.id.split("/").pop() ?? entry.id;
    const stem = name.slice(0, name.length - idExtension(kind).length);
    const taken = new Set([...this.pages.keys()].map(collisionKey));
    let newId = targetId ?? (await this.restoreTarget(folder, stem, hasFolder, taken, kind));
    let pageTarget = "";
    let childTarget = "";
    // #bfy92cu6: the file never replaces one another app made at its name since the check; then the next " 2".
    for (let attempt = 0; ; attempt += 1) {
      pageTarget = newId === entry.id ? resolve(this.root, entry.file) : this.filePathFor(newId);
      childTarget = join(this.root, newId);
      if (!pageTarget.startsWith(`${this.root}${sep}`) || !childTarget.startsWith(`${this.root}${sep}`)) {
        throw notFound("Trash entry not found");
      }
      await mkdir(dirname(pageTarget), { recursive: true });
      try {
        await moveFileNoReplace(pageSource, pageTarget);
        break;
      } catch (error) {
        if (!isEexist(error) || targetId !== undefined || attempt >= 20) {
          if (isEexist(error)) throw conflict(`“${newId}” was made in another app meanwhile; nothing was restored.`);
          throw error;
        }
        taken.add(collisionKey(newId));
        newId = await this.restoreTarget(folder, stem, hasFolder, taken, kind);
      }
    }
    if (hasFolder) {
      await mkdir(dirname(childTarget), { recursive: true });
      try {
        await rename(childSource, childTarget);
      } catch (error) {
        await rename(pageTarget, pageSource).catch(() => undefined);
        throw error;
      }
    }
    const remap = (id: PageId) => (id === entry.id || id.startsWith(`${entry.id}/`) ? `${newId}${id.slice(entry.id.length)}` : id);
    // plan/page-ink: the pages' ink comes out of the entry before it goes.
    for (const deletedId of entry.deleted) {
      await restoreInk(entry.dir, this.root, deletedId, remap(deletedId)).catch((error) => console.warn(`[gumply] ink of ${deletedId} didn't come back:`, error));
    }
    await rm(entry.dir, { recursive: true, force: true });
    await this.rebuild();

    if (newId !== entry.id) {
      const moves = entry.deleted.map((id) => ({ from: id, to: remap(id) })).filter(({ to }) => this.pages.has(to));
      // D20: the history comes back with it, unless another page has that place (and history) now.
      for (const { from, to } of moves) {
        if (!this.pages.has(from)) {
          await this.followHistory(from, to);
          continue;
        }
        // #4n2j4irt: the new item there set this one's history aside when it was created; take it back.
        const aside = await trashedItemHistory(this.root, from, entry.deletedAt);
        if (aside) await moveHistoryDir(this.root, aside, from, to, parentOf(from) === parentOf(to) ? "rename" : "move", new Date(), this.noteMove);
      }
      // D23: in another folder now, so attachment links are rewritten.
      await this.relinkMoved(moves);
      // D25: board cards that pointed at its old place follow it, unless
      // another page lives there now.
      await this.rewriteBoardCards(moves.filter(({ from }) => !this.pages.has(from)));
      this.reindexAll();
    } else {
      // #cyd7kxip: a newer page of this name may have set this item's history aside when it was
      // created and then moved or been renamed away, so the restore lands on the old id again:
      // take the set-aside versions back. If a newer page of the name was deleted too, its history
      // is still at the id; set it aside first (its newest version is that page's trash, so its own
      // restore finds it again) and then bring this item's back. Never merge two pages' histories.
      for (const id of entry.deleted) {
        if (!this.pages.has(id)) continue;
        const aside = await trashedItemHistory(this.root, id, entry.deletedAt);
        if (!aside) continue;
        if (existsSync(historyDir(this.root, id))) await setAsideHistory(this.root, id);
        await moveHistoryDir(this.root, aside, id, id, "move", new Date(), this.noteMove);
      }
    }

    const renamed = (newId.split("/").pop() ?? newId) !== name;
    if (renamed) {
      await this.retitleRestored(newId);
      this.reindexAll();
    }
    const restoredIds = new Set(entry.deleted.map(remap));
    return {
      // Pages and boards (v1.9); a restored folder itself is in the tree list (D33).
      restored: this.pageMetas({ withCopies: true }).filter((meta) => restoredIds.has(meta.id)),
      id: newId,
      movedToTopLevel: !parentAlive,
      renamed,
    };
  }

  /**
   * #7prbquxu phase 4 (@lead): the rows one table undo took out come back together, into their folder (made again
   * if it's gone), each at its own name or, when that's taken now, the usual " 2"; their History follows.
   */
  private async restoreRowsNow(entry: TrashEntry): Promise<RestoreResult> {
    const folder = entry.id;
    await mkdir(join(this.root, folder), { recursive: true });
    const taken = new Set([...this.pages.keys(), ...this.folders.keys()].map(collisionKey));
    const moved: Array<{ from: PageId; to: PageId }> = [];
    // Listed rows no longer in the entry (back some other way): taken out too once the loop has finished.
    const skipped: PageId[] = [];
    let finished = false;
    try {
      for (const id of entry.deleted) {
        const record = await this.readTrashedRecord(entry, id);
        if (!record) {
          skipped.push(id);
          continue;
        }
        const name = id.split("/").pop() ?? id;
        const kind = record.kind;
        const stem = name.slice(0, name.length - idExtension(kind).length);
        const source = resolve(entry.dir, this.trashedFileOf(entry, id));
        // #bfy92cu6: never over a file another app made at the name since the check; then the next " 2".
        for (let attempt = 0; ; attempt += 1) {
          const to = await this.restoreTarget(folder, stem, false, taken, kind);
          taken.add(collisionKey(to));
          const target = this.filePathFor(to);
          this.markOwnWrite(target);
          try {
            await moveFileNoReplace(source, target);
            moved.push({ from: id, to });
            break;
          } catch (error) {
            if (!isEexist(error) || attempt >= 20) throw error;
          }
        }
      }
      finished = true;
    } finally {
      // plan/page-ink: the rows' ink comes out of the entry before it can go.
      for (const { from, to } of moved) {
        await restoreInk(entry.dir, this.root, from, to).catch((error) => console.warn(`[gumply] ink of ${from} didn't come back:`, error));
      }
      // Also when a row fails part way (@opus-hunter's nit i): the rows already back are in the store at once,
      // and the item lists only what's still in it (it goes when nothing is).
      await this.takeRowsOutOfTrashEntry(entry, new Set([...moved.map((move) => move.from), ...(finished ? skipped : [])]));
      await this.rebuild();
      for (const { from, to } of moved) if (from !== to) await this.followHistory(from, to);
    }
    const restoredIds = new Set(moved.map((move) => move.to));
    return {
      restored: this.pageMetas({ withCopies: true }).filter((meta) => restoredIds.has(meta.id)),
      id: folder,
      movedToTopLevel: false,
      renamed: moved.some(({ from, to }) => from !== to),
    };
  }

  /**
   * #7prbquxu phase 4: a database deleted with its rows comes back with them, at a name free as both a base and a
   * folder (as New database picks one); when that isn't the old name, its marker and filter follow the folder.
   */
  private async restoreWithRowsNow(entry: TrashEntry, rows: TrashEntry): Promise<RestoreResult> {
    const parent = parentOf(entry.id);
    const parentAlive = parent === null || (await this.folderExists(parent));
    const stem = childPageId(parentAlive ? parent : null, (entry.id.split("/").pop() ?? entry.id).slice(0, -idExtension("base").length));
    const taken = new Set([...this.pages.keys(), ...this.folders.keys()].map(collisionKey));
    const baseId = await this.freeTarget(stem, true, taken, "base");
    const rowsId = baseId.slice(0, -idExtension("base").length);
    const folderResult = await this.restoreFolderNow(rows, rowsId);
    let result: RestoreResult;
    try {
      result = await this.restoreNow(entry.trashId, baseId);
    } catch (error) {
      // @opus-hunter's note d: the rows are back, the database stays in the Trash; say so where it can be found.
      console.error(`[gumply] restoring ${entry.id}: its rows came back to ${rowsId}, but the database stayed in the Trash (${entry.trashId}):`, error);
      throw error;
    }
    const record = this.pages.get(result.id);
    if (record && rowsId !== rows.id) {
      try {
        const text = updateBaseSource(record.baseSource ?? "", withOwnedRows(parseBase(record.baseSource ?? ""), rowsId));
        if (text !== record.baseSource) await this.writeBaseFile(record, text);
      } catch (error) {
        console.warn(`[gumply] restoring ${result.id}: its rows folder is ${rowsId}, but the base couldn't follow:`, error);
      }
    }
    const restoredIds = new Set([...result.restored, ...folderResult.restored].map((meta) => meta.id));
    return { ...result, restored: this.pageMetas({ withCopies: true }).filter((meta) => restoredIds.has(meta.id)) };
  }

  /**
   * Put a plain folder (D33) back: the directory with everything in it, where
   * it was if its parent folder still exists (else at the top level), with
   * ` 2` when the name is taken by a page, board or folder.
   */
  private async restoreFolderNow(entry: TrashEntry, targetId?: PageId): Promise<RestoreResult> {
    const source = await this.trashedFolderPath(entry);
    if (!source) throw notFound("Trash entry not found");
    const originalParent = parentOf(entry.id);
    const parentAlive = originalParent === null || (await this.folderExists(originalParent));
    const folder = parentAlive ? originalParent : null;
    const name = entry.id.split("/").pop() ?? entry.id;
    const taken = new Set([...this.pages.keys()].map(collisionKey));
    const newId = targetId ?? (await this.restoreTarget(folder, name, true, taken, "page"));
    const target = join(this.root, newId);
    if (!target.startsWith(`${this.root}${sep}`)) throw notFound("Trash entry not found");

    await mkdir(dirname(target), { recursive: true });
    await rename(source, target);
    const remap = (id: PageId) => (id === entry.id || id.startsWith(`${entry.id}/`) ? `${newId}${id.slice(entry.id.length)}` : id);
    // plan/page-ink: the pages' ink comes out of the entry before it goes.
    for (const deletedId of entry.deleted) {
      await restoreInk(entry.dir, this.root, deletedId, remap(deletedId)).catch((error) => console.warn(`[gumply] ink of ${deletedId} didn't come back:`, error));
    }
    await rm(entry.dir, { recursive: true, force: true });
    await this.rebuild();

    if (newId !== entry.id) {
      const moves = entry.deleted.map((id) => ({ from: id, to: remap(id) })).filter(({ to }) => this.pages.has(to));
      // D20: the history comes back with it, unless another page has that place (and history) now.
      for (const { from, to } of moves) {
        if (!this.pages.has(from)) {
          await this.followHistory(from, to);
          continue;
        }
        // #4n2j4irt: the new item there set this one's history aside when it was created; take it back.
        const aside = await trashedItemHistory(this.root, from, entry.deletedAt);
        if (aside) await moveHistoryDir(this.root, aside, from, to, parentOf(from) === parentOf(to) ? "rename" : "move", new Date(), this.noteMove);
      }
      await this.relinkMoved(moves);
      await this.rewriteBoardCards(moves.filter(({ from }) => !this.pages.has(from)));
      this.reindexAll();
    }
    const restoredIds = new Set(entry.deleted.map(remap));
    return {
      // Pages and boards (v1.9); a restored folder itself is in the tree list (D33).
      restored: this.pageMetas({ withCopies: true }).filter((meta) => restoredIds.has(meta.id)),
      id: newId,
      movedToTopLevel: !parentAlive,
      renamed: (newId.split("/").pop() ?? newId) !== name,
    };
  }

  private async moveNow(id: PageId, parentId: PageId | null, options: { alone?: boolean } = {}): Promise<Page> {
    if (this.folders.has(id)) return this.moveFolderNow(id, parentId);
    const record = this.require(id);
    // #zy9dqwwz: a database that owns its rows folder takes it along, as its rename does.
    const rows = record.kind === "base" && !options.alone ? this.ownedRowsOf(record, id) : null;
    if (rows) return this.moveDatabaseNow(id, rows, parentId);

    if (parentId !== null) {
      if (typeof parentId !== "string" || !isValidPageId(parentId)) {
        throw badRequest("parentId must be a valid page id or null");
      }
      this.requireParent(parentId);
      if (parentId === id || parentId.startsWith(`${id}/`)) {
        throw badRequest("cannot move a page into itself or one of its children");
      }
    }

    const segment = id.split("/").pop() ?? id;
    const newId = parentId ? `${parentId}/${segment}` : segment;
    if (newId === id) return this.getAny(id);

    const newFile = this.movedFilePath(record, newId);
    const clash = [...this.pages.keys()].some(
      (key) => key !== id && collisionKey(key) === collisionKey(newId),
    );
    if (this.pages.has(newId) || clash || (await pathExists(newFile))) {
      // #hazfav7a: the same refusal as a rename, so the client says it in the user's language.
      throw nameTaken(record.title);
    }

    const oldDir = join(this.root, id);
    const newDir = join(this.root, newId);
    const takeFolder = await this.hasFolderOnDisk(id);
    // A rename of a dir onto an empty dir succeeds silently on Linux: refuse first, nothing moved.
    if (takeFolder && (await folderTargetTaken(oldDir, newDir))) throw nameTaken(record.title);

    await mkdir(dirname(newFile), { recursive: true });
    this.markOwnWrite(record.filePath, newFile, ...(takeFolder ? [oldDir, newDir] : []));
    if (takeFolder) {
      await mkdir(dirname(newDir), { recursive: true });
      await rename(oldDir, newDir);
    }

    try {
      await movePageFile(record.filePath, newFile);
    } catch (error) {
      if (takeFolder) await rename(newDir, oldDir).catch(() => undefined);
      // #e3mwuspu: another app made a file at the new name since the check: nothing moves, named.
      if (isEexist(error)) throw Object.assign(conflict(`“${newId.split("/").pop() ?? newId}” was just made in another app, so nothing was moved or renamed.`), { nameTaken: true });
      throw error;
    }

    const moved: PageRecord[] = [];
    for (const [key, value] of [...this.pages]) {
      if (key !== id && !key.startsWith(`${id}/`)) continue;
      this.pages.delete(key);
      const suffix = key.slice(id.length);
      const movedId = `${newId}${suffix}`;
      const filePath = this.movedFilePath(value, movedId);
      // #rfgpvrdb: the same-bytes hashes move with the file (a move keeps its bytes and mtime).
      this.moveNotedBytes(value.filePath, filePath);
      this.noteStoreMove(value.filePath, filePath);
      moved.push(this.movedRecord(value, movedId, filePath));
    }
    for (const value of moved) this.pages.set(value.id, value);

    const movedRoot = this.pages.get(newId);
    if (movedRoot) movedRoot.parentId = parentId;

    await this.syncFolders();

    const moves = moved.map((value) => ({ from: `${id}${value.id.slice(newId.length)}`, to: value.id }));
    // D20: each page's history follows it.
    for (const { from, to } of moves) {
      const record = this.pages.get(to);
      if (record && hasHistory(record.kind)) await this.followHistory(from, to);
    }
    // D23: the moved page and its sub-pages are in another folder now.
    await this.relinkMoved(moves);
    // D25: board cards pointing at them follow.
    await this.rewriteBoardCards(moves);
    // #ekp8ns58: its folder moved too, so other pages' links into it follow (as in relocateNow).
    if (takeFolder) await this.rewriteFolderLinks(id, newId);
    // #idmfvvkg: Markdown links to the moved page's own file (`[x](P.md)`) follow it, each in its own form.
    // (Its sub-pages' files are inside the folder: the folder pass above covers them.)
    if (record.kind === "page") {
      const isPage = (pageId: PageId) => this.pages.get(pageId)?.kind === "page";
      await this.rewriteEverywhere(new Set([newId]), (markdown, source) => relinkPageFile(markdown, source, `${id}.md`, `${newId}.md`, isPage));
    }

    this.reindexAll();
    return this.getAny(newId);
  }

  // --- templates and daily notes (v0.7 C, #5hrsrqsj) ------------------------

  /** The templates folder and the pages in it (Obsidian's Templates plugin settings). */
  async listTemplates(): Promise<{ folder: string; templates: PageMeta[] }> {
    const { folder } = await readTemplateSettings(this.root);
    const prefix = `${folder}/`.toLowerCase();
    const templates = this.pageMetas()
      .filter((meta) => meta.kind !== "whiteboard" && meta.id.toLowerCase().startsWith(prefix))
      .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }));
    return { folder, templates };
  }

  dailySettings(): Promise<DailyNoteSettings> {
    return readDailySettings(this.root).then(({ source: _source, ...settings }) => settings);
  }

  /** A template's body with its variables filled, to insert at the caret (`/template` in a page with text). */
  async renderTemplateBody(template: string, title: string): Promise<{ content: string }> {
    const seed = await this.renderTemplateFile(template, title, new Date());
    return { content: parseFrontmatter(seed).content };
  }

  applyTemplate(id: PageId, template: string): Promise<Page> {
    return this.enqueue(() => this.applyTemplateNow(this.resolveId(id), template));
  }

  dailyNote(day: string): Promise<DailyNoteResult> {
    return this.enqueue(() => this.dailyNoteNow(day));
  }

  /**
   * A template page's file with its variables filled (whole file, frontmatter
   * included). `dateFormat` overrides the Templates setting: Obsidian's Daily
   * notes plugin fills a bare `{{date}}` with the daily-note format.
   */
  private async renderTemplateFile(templateId: string, title: string, now: Date, dateFormat?: string): Promise<string> {
    const record = this.pages.get(this.resolveId(templateId));
    if (!record || record.kind !== "page") throw notFound(`Template not found: ${templateId}`);
    const settings = await readTemplateSettings(this.root);
    const raw = (await readFile(record.filePath, "utf8")).replace(/^\uFEFF/, "");
    return renderTemplate(raw, { title, now, dateFormat: dateFormat ?? settings.dateFormat, timeFormat: settings.timeFormat });
  }

  /**
   * `/template` in an empty page: the body becomes the template's, and the
   * template's frontmatter keys the page doesn't have yet are added (tags are
   * merged). Keys the page already has are never changed.
   */
  private async applyTemplateNow(id: PageId, templateId: string): Promise<Page> {
    const record = this.require(id);
    if (record.kind !== "page") throw badRequest("Templates apply to pages");
    if (record.content.trim().length > 0) throw conflict("Templates fill empty pages only.");
    const seed = await this.renderTemplateFile(templateId, record.title, new Date());
    const parsed = parseFrontmatter(seed);
    const existing = parseFrontmatter(await readFile(record.filePath, "utf8")).frontmatter;
    const added: Frontmatter = {};
    for (const [key, value] of Object.entries(parsed.frontmatter)) {
      if (key === "title" || isTagsKey(key) || key in existing) continue;
      added[key] = value;
    }
    const changes = Object.keys(added);
    const templateTagValue = frontmatterValue(parsed.frontmatter, "tags");
    const templateTags = Array.isArray(templateTagValue) ? (templateTagValue as string[]) : [];
    const tags = normalizeTags([...record.fmTags, ...templateTags]);
    if (JSON.stringify(tags) !== JSON.stringify(record.fmTags)) {
      added.tags = tags;
      changes.push("tags");
    }
    // The template's keys are properties the user asked for (e.g. its own
    // `created:`), not Gumply's header: written as given (#vi74zw3s).
    await this.writePage(record.filePath, added, parsed.content, [], undefined, undefined, {
      values: added,
      changed: changes,
      renames: [],
    });
    const fresh = await this.readRecord(record.filePath, id);
    fresh.parentId = record.parentId;
    this.pages.set(id, fresh);
    this.refreshTags(fresh);
    this.reindexAll();
    return this.get(id);
  }

  /**
   * Open or make a day's note (Obsidian's Daily notes plugin settings). A new
   * note is a plain file, like Obsidian's, filled from the daily template if
   * one is set. Asking again for the same day returns the same note.
   */
  private async dailyNoteNow(day: string): Promise<DailyNoteResult> {
    const date = typeof day === "string" ? dateFromDay(day) : null;
    if (!date) throw badRequest("date must be YYYY-MM-DD");
    const settings = await readDailySettings(this.root);
    const id = dailyNoteId(date, settings);
    if (!isValidPageId(id) || isBoardId(id)) throw badRequest("The daily note format doesn't give a valid file name");
    const key = id.toLowerCase();
    const existing = [...this.pages.values()].find((record) => record.kind === "page" && record.id.toLowerCase() === key);
    if (existing) return { page: this.pageMetas().find((meta) => meta.id === existing.id)!, created: false };

    const now = new Date();
    const at = new Date(date.getFullYear(), date.getMonth(), date.getDate(), now.getHours(), now.getMinutes(), now.getSeconds());
    const name = id.slice(id.lastIndexOf("/") + 1);
    let text = "";
    if (settings.template) {
      try {
        // As Obsidian's Daily notes plugin: a bare {{date}} uses the daily-note format.
        text = await this.renderTemplateFile(settings.template, name, at, settings.format);
      } catch {
        // A missing daily template makes an empty note, as in Obsidian.
      }
    }
    const filePath = this.filePathFor(id);
    await mkdir(dirname(filePath), { recursive: true });
    try {
      await writeFile(filePath, text, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      // Made outside Gumply a moment ago: index it and open it.
      if ((error as { code?: string }).code !== "EEXIST") throw error;
    }
    const record = await this.readRecord(filePath, id);
    this.pages.set(id, record);
    this.redirects.delete(id);
    await this.syncFolders();
    this.refreshTags(record);
    this.reindexAll();
    return { page: this.pageMetas().find((meta) => meta.id === id)!, created: true };
  }

  // --- plain folders (D33) ------------------------------------------------

  private folderPage(id: PageId): Page {
    const meta = this.list().find((item) => item.id === id && item.kind === "folder");
    if (!meta) throw notFound(`Folder not found: ${id}`);
    return { ...meta, content: "" };
  }

  /** First of `base`, `base 2`, … free as a folder, page and board (`self` may keep its own). */
  private async freeFolderTarget(base: PageId, self: PageId): Promise<PageId> {
    const taken = new Set(
      [...this.pages.keys(), ...this.folders.keys()].filter((key) => key !== self).map(collisionKey),
    );
    for (let suffix = 1; ; suffix += 1) {
      const candidate = suffix === 1 ? base : `${base} ${suffix}`;
      if (candidate.toLowerCase() === self.toLowerCase()) return candidate;
      if (taken.has(collisionKey(candidate))) continue;
      if (await pathExists(this.folderPathFor(candidate))) continue;
      if (await this.itemFileExists(candidate)) continue;
      return candidate;
    }
  }

  private folderPathFor(id: PageId): string {
    if (!isValidPageId(id) || keepsExtension(id)) throw badRequest("Invalid folder id");
    const absolute = resolve(this.root, id);
    if (!absolute.startsWith(`${this.root}${sep}`)) throw badRequest("Folder id escapes the vault");
    return absolute;
  }

  /** Rename a plain folder: the directory moves, everything inside follows. */
  private async renameFolderNow(id: PageId, patch: UpdatePageInput): Promise<Page & { rewrittenPages: PageId[] }> {
    if (patch.content !== undefined || patch.icon !== undefined || patch.tags !== undefined) {
      throw badRequest("A folder only has a name");
    }
    const title = typeof patch.title === "string" ? patch.title.trim() : "";
    if (title.length === 0) throw badRequest("title must not be empty");
    if (title.length > MAX_TITLE_LENGTH) throw badRequest(`title is too long (max ${MAX_TITLE_LENGTH} characters)`);
    // #zy9dqwwz (@lead): a database's own rows folder is renamed through its database, which takes the folder
    // along and rewrites its marker and filter, so the two keep one name and the table keeps its rows.
    const owner = this.ownerOfRowsFolder(id);
    if (owner) {
      const renamed = await this.updateBaseNow(owner, { title }, { exact: false });
      const rows = renamed.meta.id.slice(0, -idExtension("base").length);
      return { ...this.folderPage(this.folders.has(rows) ? rows : id), rewrittenPages: renamed.rewrittenPages };
    }
    const parent = parentOf(id);
    const base = parent ? `${parent}/${pageSegment(title)}` : pageSegment(title);
    if (base === id) return { ...this.folderPage(id), rewrittenPages: [] };
    const newId = await this.freeFolderTarget(base, id);
    const rewrittenPages = await this.relocateFolderNow(id, newId);
    return { ...this.folderPage(newId), rewrittenPages };
  }

  private async moveFolderNow(id: PageId, parentId: PageId | null): Promise<Page> {
    // #zy9dqwwz: a database's own rows folder moves with its database (see moveDatabaseNow).
    const owner = this.ownerOfRowsFolder(id);
    if (owner) {
      await this.moveDatabaseNow(owner, id, parentId);
      const segment = id.split("/").pop() ?? id;
      return this.folderPage(parentId ? `${parentId}/${segment}` : segment);
    }
    if (parentId !== null) {
      if (typeof parentId !== "string" || !isValidPageId(parentId)) {
        throw badRequest("parentId must be a valid page id or null");
      }
      if (parentId === id || parentId.startsWith(`${id}/`)) {
        throw badRequest("cannot move a folder into itself or one of its children");
      }
      this.requireParent(parentId);
    }
    const segment = id.split("/").pop() ?? id;
    const newId = parentId ? `${parentId}/${segment}` : segment;
    if (newId === id) return this.folderPage(id);
    const clash = [...this.pages.keys(), ...this.folders.keys()].some(
      (key) => key !== id && collisionKey(key) === collisionKey(newId),
    );
    if (
      clash ||
      (await pathExists(this.folderPathFor(newId))) ||
      (await this.itemFileExists(newId))
    ) {
      // #pypzxe6i: the shared refusal, as for a page, board or database.
      throw nameTaken(segment);
    }
    await this.relocateFolderNow(id, newId);
    return this.folderPage(newId);
  }

  /**
   * Move a plain folder's directory to `newId` and remap what's inside, like
   * `relocateNow` does for a page's sub-page folder. Path-qualified links into
   * it (`[[Work/Ideas]]`) follow; title links still resolve unchanged.
   */
  private async relocateFolderNow(id: PageId, newId: PageId): Promise<PageId[]> {
    const oldDir = this.folderPathFor(id);
    const newDir = this.folderPathFor(newId);
    await mkdir(dirname(newDir), { recursive: true });
    await rename(oldDir, newDir);

    const moved: Array<{ oldId: PageId; oldPath: string; record: PageRecord }> = [];
    for (const [key, value] of [...this.pages]) {
      if (!key.startsWith(`${id}/`)) continue;
      this.pages.delete(key);
      const movedId = `${newId}${key.slice(id.length)}`;
      moved.push({ oldId: key, oldPath: value.filePath, record: this.movedRecord(value, movedId, this.movedFilePath(value, movedId)) });
    }
    for (const { oldId, oldPath, record: value } of moved) {
      this.pages.set(value.id, value);
      this.redirects.delete(value.id);
      this.addRedirect(oldId, value.id);
      this.moveNotedBytes(oldPath, value.filePath);
      this.noteStoreMove(oldPath, value.filePath);
    }
    // D20: each page's history follows it.
    for (const { oldId, record: value } of moved) {
      if (hasHistory(value.kind)) await this.followHistory(oldId, value.id);
    }
    await this.syncFolders();

    const moves = moved.map(({ oldId, record: value }) => ({ from: oldId, to: value.id }));
    const relinked = await this.relinkMoved(moves);
    const boards = await this.rewriteBoardCards(moves);
    const linked = await this.rewriteFolderLinks(id, newId);
    this.reindexAll();
    return [...new Set([...relinked, ...boards, ...linked])].sort((a, b) => a.localeCompare(b));
  }

  /** Rewrite `[[from/…]]` links to `[[to/…]]` in every page and board (D33), frontmatter values included (#3c86ify2). */
  private async rewriteFolderLinks(from: PageId, to: PageId): Promise<PageId[]> {
    // #x8awsxev: Markdown links to files in the folder too. A note that moved with it resolves its
    // links from where it was (its id before the move).
    // Frontmatter: wikilink values only. `{ frontmatter: true }` hands this only the `[[…]]` spans of
    // property values (rewritePropertyLinks), so a Markdown-form value (`source: "[doc](Files/doc.pdf)"`)
    // is left as text, as Obsidian reads it; D38 `banner:` paths are never written.
    return this.rewriteEverywhere(new Set(), this.folderRewriteText(from, to), {}, { frontmatter: true });
  }

  /** The text rewrite for folder `from` moved to `to`: path wikilinks, file embeds and Markdown links into it. */
  private folderRewriteText(from: PageId, to: PageId): (markdown: string, source: PageId) => { content: string; count: number } {
    const before = (id: PageId) => (id.startsWith(`${to}/`) ? `${from}${id.slice(to.length)}` : id);
    const exists = (path: string) => existsSync(join(this.root, path));
    return (markdown, source) => {
      const wiki = rewriteWikilinkFolder(markdown, from, to);
      const files = relinkFolderFiles(wiki.content, before(source), source, from, to, exists);
      return { content: files.content, count: wiki.count + files.count };
    };
  }

  /**
   * #ber4hvce: a rename's batched job that also rewrites links into the page's moved folder. The title
   * rewrite still leaves out the pages it skipped (the renamed page itself); the folder rewrite covers
   * every page, the renamed one too (its own `[[P/Sub]]`). Both are idempotent, so a resumed job may
   * pass a page twice.
   */
  private withFolderRewrite(job: RenameRewrite, from: PageId, to: PageId): RenameRewrite {
    const folder = this.folderRewriteText(from, to);
    const titleSkip = job.skip;
    const skipped = (source: PageId) => [...titleSkip].some((id) => this.resolveId(id) === source);
    const both =
      (title: (markdown: string, source: PageId) => { content: string; count: number }) =>
      (markdown: string, source: PageId) => {
        const first = skipped(source) ? { content: markdown, count: 0 } : title(markdown, source);
        const second = folder(first.content, source);
        return { content: second.content, count: first.count + second.count };
      };
    return {
      ...job,
      skip: new Set<PageId>(),
      rewriteText: both(job.rewriteText),
      rewriteWith: (metas, targets) => both(job.rewriteWith(metas, targets)),
    };
  }

  private async renameTagNow(fromInput: string, toInput: string, skip: readonly PageId[]): Promise<TagRenameResult> {
    const from = fromInput.trim().replace(/^#/, "");
    const to = toInput.trim().replace(/^#/, "");
    if (!isValidTagName(from)) throw badRequest("Unknown tag");
    if (!isValidTagName(to)) throw badRequest("A tag is letters, digits, _, - and /, with at least one that isn't a digit");
    if (from === to) return { renamed: 0, rewrittenPages: [], skippedPages: [] };
    // What other apps wrote since the last scan is read first.
    await this.refreshFromDisk();

    const rewrittenPages: PageId[] = [];
    const skippedPages: PageId[] = [];
    const copies = this.copyIds();
    // #dqdr487c: each folder written is synced once, before the rename answers.
    await this.inFolderBatch(async (folders) => {
      for (const record of [...this.pages.values()]) {
        // D37/D43: a conflict copy keeps its tags as written until the user resolves it.
        if (copies.has(record.id)) continue;
        const changed = record.board ? this.boardWithTagRenamed(record.board, from, to) : null;
        const fmTags = record.board ? null : renameTagList(record.fmTags, from, to);
        const body = record.board ? null : renameInlineTag(record.content, from, to);
        if (!changed && !fmTags && !(body && body.count > 0)) continue;

        // An open editor with unsaved edits: its file is left alone, never overwritten.
        if (skip.includes(record.id)) {
          skippedPages.push(record.id);
          continue;
        }
        // D22: never write over a change this store hasn't seen (#y5k39njn: other bytes under the same file time too).
        const info = await stat(record.filePath).catch(() => null);
        if (await this.changedOnDiskSince(record, info)) {
          skippedPages.push(record.id);
          continue;
        }

        if (changed) {
          await this.saveBoardRecord(record, changed, { folders });
        } else {
          const at = new Date().toISOString();
          const content = body?.content ?? record.content;
          const tags = fmTags ?? record.fmTags;
          // Only what the rename changes: the `tags` line when the list
          // changed, and `updated:` only in a file that already has it. An
          // Obsidian note never gains Gumply's keys; a plain note changes only
          // its body bytes (#9bx3aznb, @opus-hunter's P2).
          const raw = await readFile(record.filePath, "utf8").catch(() => null);
          const hasUpdated = raw !== null && frontmatterKeys(parseNoteTemplate(raw).yaml).includes("updated");
          const written = await this.writePage(
            record.filePath,
            { title: record.title, ...(record.icon ? { icon: record.icon } : {}), tags, created: record.created, updated: at },
            content,
            [...(fmTags ? ["tags"] : []), ...(hasUpdated ? ["updated"] : [])],
            titleFromId(record.id),
            undefined,
            undefined,
            undefined,
            folders,
          );
          record.content = content;
          record.fmTags = tags;
          record.updated = hasUpdated && written.frontmatter ? writtenVersion(at, written.mtimeMs) : mtimeVersion(written.mtimeMs);
          record.fileMtimeMs = written.mtimeMs;
          this.refreshTags(record);
        }
        rewrittenPages.push(record.id);
      }
      // #6iqdzmnp: a tag rename edits page bodies and frontmatter in place
      // (neither `updateNow` nor the watcher runs), so move the gallery's version
      // (here, before the folder syncs: the records changed even if one fails).
      if (rewrittenPages.length > 0) this.pageRevision += 1;
      return rewrittenPages;
    });
    return { renamed: rewrittenPages.length, rewrittenPages, skippedPages };
  }

  /** The board with the tag renamed in its tags, cards, frame labels and connector labels; null if none. */
  private boardWithTagRenamed(board: CanvasBoard, from: string, to: string): CanvasBoard | null {
    let changed = false;
    const text = (value: string): string => {
      const result = renameInlineTag(value, from, to);
      if (result.count > 0) changed = true;
      return result.content;
    };
    let next = rewriteCanvas(board, { text }).board;
    const nodes = next.nodes.map((node) =>
      node.type === "group" && typeof node.label === "string" && text(node.label) !== node.label
        ? { ...node, label: text(node.label) }
        : node,
    );
    const edges = next.edges.map((edge) =>
      typeof edge.label === "string" && text(edge.label) !== edge.label ? { ...edge, label: text(edge.label) } : edge,
    );
    if (changed) next = { ...next, nodes, edges };
    const tags = renameTagList(canvasMeta(next).tags, from, to);
    if (tags) {
      next = withCanvasMeta(next, { tags });
      changed = true;
    }
    return changed ? next : null;
  }

  /** D11/D33: a plain folder goes to the trash as a whole directory. */
  private async removeFolderNow(id: PageId): Promise<DeletePageResult> {
    const dir = this.folderPathFor(id);
    // Trash view (v1.9): the folder, then the pages and boards inside.
    const deleted = [
      id,
      ...[...this.pages.keys()].filter((key) => key.startsWith(`${id}/`)).sort((a, b) => a.localeCompare(b)),
    ];
    const trashId = await this.freeTrashId();
    const trashDir = join(this.root, ".trash", trashId);
    const inTrash = join(trashDir, id);
    // §3: the last state of each page and board goes into history before the Trash.
    for (const deletedId of deleted) {
      const doomed = this.pages.get(deletedId);
      if (doomed) await this.snapshotRecord(doomed, this.historySource, "trash");
      this.forgetSessionBytes(deletedId);
    }

    const manifest: TrashManifest = {
      id,
      trashId,
      deleted,
      deletedAt: new Date().toISOString(),
      file: id,
      kind: "folder",
    };
    try {
      await mkdir(dirname(inTrash), { recursive: true });
      await writeAtomic(join(trashDir, "meta.json"), JSON.stringify(manifest, null, 2));
      await rename(dir, inTrash);
    } catch (error) {
      await rename(inTrash, dir).catch(() => undefined);
      await rm(trashDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    // plan/page-ink: every page inside the folder keeps its ink in the entry.
    for (const deletedId of deleted) {
      await trashInk(this.root, trashDir, deletedId).catch((error) => console.warn(`[gumply] ink of ${deletedId} didn't go to the Trash:`, error));
    }
    for (const key of deleted) this.pages.delete(key);
    await this.syncFolders();
    this.reindexAll();
    return { trashId, deleted };
  }

  /** A page, or a board's meta with empty content (shared endpoints: move). */
  private getAny(id: PageId): Page {
    const record = this.require(id);
    if (record.kind === "whiteboard" || record.kind === "base") return { ...metaOf(record, 0), content: "" };
    return this.get(id);
  }

  // --- index -------------------------------------------------------------

  private async rebuild(): Promise<void> {
    await this.readAll();
    this.reindexAll();
  }

  /** Read every file into the index's records (no links yet). */
  private async readAll(): Promise<void> {
    const { pages: next, folders } = await this.scanRecords();
    this.folders = folders;
    this.pages.clear();
    this.edgesBySource.clear();
    for (const [id, record] of next) this.pages.set(id, record);
  }

  /** True while the links of a vault just opened are being indexed (#g95wkd9y). */
  get indexing(): boolean {
    return this.indexingNow;
  }

  /** Resolves once the link index is complete (at once unless the vault is still being indexed). */
  whenIndexed(): Promise<void> {
    return this.indexDone;
  }

  /**
   * #g95wkd9y: fill the mention and search caches in small batches between
   * other work (never in the queue, so a save never waits for it). Both are
   * caches keyed on a page's content: a page that changes meanwhile is simply
   * refreshed when it's next used. #rz3iukrp: batches are time slices
   * (`indexSliceMs`, as the link index's), not 200 pages: a 200-page batch
   * took ~60 ms on the 10k vault, and a request's every I/O step waited one,
   * so the first page open after the index still took ~0.4 s.
   */
  private warmCaches(): Promise<void> {
    const ids = [...this.pages.keys()];
    let at = 0;
    return new Promise((resolve) => {
      const batch = () => {
        if (this.stopped) return resolve();
        const copies = this.copyIds();
        const until = performance.now() + this.indexSliceMs;
        do {
          const record = this.pages.get(ids[at]!);
          at += 1;
          if (!record) continue;
          this.searchText(record);
          if (record.kind === "page" && !copies.has(record.id)) {
            this.mentionWordsOf(record);
            // #kguq5bc5: the properties index's input, from the scan's YAML (no file read).
            this.rawPropertiesFromScan(record);
          }
        } while (at < ids.length && performance.now() < until);
        if (at < ids.length) setImmediate(batch);
        else resolve();
      };
      setImmediate(batch);
    });
  }

  /**
   * #rz3iukrp: the background index after a cold open, in slices of about
   * `indexSliceMs`, yielding between them. It gives exactly `reindexAll()`'s
   * index:
   * - each page is indexed from its record as it is at its slice, against the
   *   link page list of the start (`linkMetas()`, as `reindexAll()` uses: during
   *   a rename's batches it also names the old title; link resolution reads only
   *   ids and titles);
   * - a save meanwhile recomputes its own links with the current list, the
   *   same result as its slice, in either order;
   * - anything that moves link targets (a create, delete, rename, an outside
   *   title change or move, a new linkable file) runs a full `reindexAll()`,
   *   complete for the new list: this loop then stops (`indexGeneration`).
   */
  private async indexInSlices(): Promise<void> {
    const generation = this.indexGeneration;
    const metas = this.linkMetas();
    const pages = this.pageMetas();
    let at = 0;
    while (at < pages.length) {
      if (this.stopped || this.indexGeneration !== generation) return;
      const until = performance.now() + this.indexSliceMs;
      do {
        const record = this.pages.get(pages[at]!.id);
        if (record) this.edgesBySource.set(record.id, this.edgesFor(record, metas));
        at += 1;
      } while (at < pages.length && performance.now() < until);
      if (at < pages.length) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /** #twbqsbhp: the link edges, rebuilt first when a refresh marked them stale. */
  private linkEdges(): Map<PageId, LinkEdge[]> {
    if (this.linksStale) this.reindexAll();
    return this.edgesBySource;
  }

  /**
   * #twbqsbhp: link targets moved; the links are rebuilt on their next read (`linkEdges`). Until
   * then nothing reads them, so what a partial update or a running background index writes into
   * them meanwhile is replaced by that rebuild.
   */
  private markLinksStale(): void {
    this.linksStale = true;
  }

  /**
   * The page list links resolve against: `pageMetas()`, plus, while a rename's
   * batches run, its old title as another name of the renamed page (after the
   * real pages, so a page really called that still wins).
   */
  private linkMetas(): PageMeta[] {
    const metas = this.pageMetas();
    if (this.renameAliases.size === 0) return metas;
    const aliases: PageMeta[] = [];
    for (const [to, alias] of this.renameAliases) {
      // A real page that now has the old id keeps it; otherwise the old id and title stand for the page.
      if (this.pages.has(alias.fromId)) continue;
      const meta = metas.find((candidate) => candidate.id === this.resolveId(to));
      if (meta) aliases.push({ ...meta, id: alias.fromId, title: alias.fromTitle });
    }
    return [...metas, ...aliases];
  }

  /** #xgnvipyd: an edge to a running rename's old id is an edge to the page (its id now). */
  private aliasedEdges(edges: LinkEdge[]): LinkEdge[] {
    if (this.renameAliases.size === 0) return edges;
    const remap = new Map<PageId, PageId>();
    for (const [to, alias] of this.renameAliases) if (!this.pages.has(alias.fromId)) remap.set(alias.fromId, this.resolveId(to));
    return edges.map((edge) => (edge.target !== null && remap.has(edge.target) ? { ...edge, target: remap.get(edge.target)! } : edge));
  }

  private reindexAll(): void {
    this.linksStale = false;
    this.indexGeneration += 1;
    const metas = this.linkMetas();
    this.edgesBySource.clear();
    for (const meta of this.pageMetas()) {
      const record = this.pages.get(meta.id);
      if (!record) continue;
      this.edgesBySource.set(meta.id, this.edgesFor(record, metas));
    }
  }

  /**
   * #6pyunynv: the link index right after a title rename's own step. A full rebuild here cost ~1.3 s on
   * the 10k vault before the first linking page was written, and the rename's last step rebuilds it anyway.
   * In the batched path (`deferRewrites`) only these sources can differ from a full rebuild, so only they
   * are recomputed, exactly as the rebuild would (`edgesFor` with `linkMetas`, which carries the alias):
   * - the renamed page itself (its own links and self-links);
   * - a source with an edge to the old id (now the renamed page, through the alias);
   * - a source with any link the renamed page can match now, by the resolver's own rules (its new title
   *   or id, its old title through the alias; case, NFC and spacing, slug forms, the `.md` fallback):
   *   such a link may resolve to it now, from another page or from nothing (`[[New name]]` written before).
   * A rename that moved sub-pages (a folder moved with it), runs unbatched, or comes while the cold-open
   * index is still running (`indexingNow`), keeps the full rebuild.
   */
  private reindexAfterRename(oldId: PageId, record: PageRecord): void {
    // Its folder: sub-pages, or a database's owned rows (`People.base` with `People/`, #7prbquxu).
    const folder = `${record.id.replace(/\.(base|canvas)$/, "")}/`;
    const movedChildren = oldId !== record.id && [...this.pages.keys()].some((key) => key.startsWith(folder));
    // @opus-hunter's review: while the cold-open index still runs (`indexInSlices`), the pages it hasn't
    // reached have no edges yet, and bumping the generation stops it; only a full rebuild leaves no holes.
    if (!this.deferRewrites || movedChildren || this.indexingNow) {
      this.reindexAll();
      return;
    }
    // Like a full rebuild, this stops a running background index (`indexInSlices`); it never runs during one.
    this.indexGeneration += 1;
    const metas = this.linkMetas();
    // @opus-hunter's review: which links the renamed page can match now, by the resolver's own rules
    // (case, NFC and spacing, slug forms, the `.md` fallback), not a name list. A link can only change
    // if it now matches the page (its id, or its old title through the alias); one that matched it before
    // has `target === oldId`. Asked once per link text and source folder (the resolver prefers nearby pages).
    const own = metas.filter((meta) => meta.id === record.id || meta.id === oldId);
    const canMatch = new Map<string, boolean>();
    const matches = (title: string, source: PageId) => {
      const key = `${noteFolder(source)}\u0000${title}`;
      let found = canMatch.get(key);
      if (found === undefined) {
        found = resolveWikilink(title, own, source) !== null;
        canMatch.set(key, found);
      }
      return found;
    };
    const affected = new Set<PageId>([record.id]);
    for (const [source, edges] of this.edgesBySource) {
      if (edges.some((edge) => edge.target === oldId || matches(edge.targetTitle, source))) affected.add(source);
    }
    if (oldId !== record.id) this.edgesBySource.delete(oldId);
    for (const id of affected) {
      const page = this.pages.get(id);
      if (page) this.edgesBySource.set(id, this.edgesFor(page, metas));
      else this.edgesBySource.delete(id);
    }
  }

  /** Recompute the link edges of these sources only (one page list for all of them). */
  /**
   * N9-2: another, real page holds the renamed page's old id now (created, or renamed to that
   * name, mid-rename). The renamed page's own id is `aliasKey` (its new id); a title-only rename
   * keeps its id, and then the page at the old id is the renamed one itself.
   */
  private oldIdTakenOver(job: RenameRewrite): boolean {
    if (!this.pages.has(job.oldId)) return false;
    const renamedNow = job.aliasKey === null ? job.oldId : this.resolveId(job.aliasKey);
    return renamedNow !== job.oldId;
  }

  /** N9-1: a page's links recomputed outside a running rename's own rewrite. */
  private noteTouched(ids: readonly PageId[]): void {
    if (this.activeRenameJobs.size === 0 || this.inRenameRewrite > 0) return;
    for (const job of this.activeRenameJobs) for (const id of ids) job.touched.add(id);
  }

  private recomputeSources(ids: readonly PageId[]): void {
    if (ids.length === 0) return;
    this.noteTouched(ids);
    const metas = this.linkMetas();
    // D43: a conflict copy beside its original holds no links (as recomputeSource).
    const copies = this.copyIds();
    for (const id of ids) {
      const record = this.pages.get(id);
      if (record && !copies.has(id)) this.edgesBySource.set(id, this.edgesFor(record, metas));
      else this.edgesBySource.delete(id);
    }
  }

  private recomputeSource(id: PageId): void {
    this.noteTouched([id]);
    const record = this.pages.get(id);
    if (!record || this.copyIds().has(id)) {
      this.edgesBySource.delete(id);
      return;
    }
    this.edgesBySource.set(id, this.edgesFor(record, this.linkMetas()));
  }

  /**
   * Link edges from a page (`[[links]]`) or a board (D25: `[[links]]` in its
   * text plus page/board cards, i.e. file nodes).
   */
  private edgesFor(record: PageRecord, metas: readonly PageMeta[]): LinkEdge[] {
    const fromProperties = record.propertyLinks?.pages.map((entry) => entry.link) ?? [];
    const edges = this.aliasedEdges(collectLinkEdges(record.id, record.content, metas, fromProperties));
    if (!record.board) {
      // #idmfvvkg: `[x](Note.md)` links a page too (Obsidian), once per target, next to its `[[links]]`.
      let seen: Set<PageId> | null = null;
      for (const id of markdownPageLinks(record.id, record.content, (candidate) => this.pages.get(candidate)?.kind === "page")) {
        if (id === record.id) continue;
        seen ??= new Set(edges.map((edge) => edge.target).filter((target): target is PageId => target !== null));
        if (seen.has(id)) continue;
        seen.add(id);
        edges.push({ source: record.id, target: id, targetTitle: this.pages.get(id)!.title });
      }
      return edges;
    }
    const seen = new Set(edges.map((edge) => edge.target ?? `?${edge.targetTitle.toLowerCase()}`));
    for (const link of canvasLinks(record.board)) {
      if (link.kind !== "file") continue;
      const id = this.idForFile(link.path);
      if (id === record.id) continue;
      const target = id === null ? null : (this.pages.get(id) ?? null);
      const name = link.path.split("/").pop() ?? link.path;
      const targetTitle = target?.title ?? name.replace(ITEM_FILE, "");
      const key = target?.id ?? `?${targetTitle.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ source: record.id, target: target?.id ?? null, targetTitle });
    }
    return edges;
  }

  /** Page/board id for a vault file path on a board card (`Projects/Q1 plan.md`). */
  private idForFile(path: string): PageId | null {
    const clean = path.replace(/^\/+/, "");
    const candidates = keepsExtension(clean) ? [clean] : [clean.replace(/\.md$/i, ""), clean];
    for (const candidate of candidates) {
      if (this.pages.has(candidate)) return candidate;
    }
    const lower = candidates.map((candidate) => candidate.toLowerCase());
    for (const id of this.pages.keys()) if (lower.includes(id.toLowerCase())) return id;
    return null;
  }

  /** The vault path a board card uses for a page/board (JSON Canvas: vault-root). */
  private fileForId(id: PageId): string {
    const record = this.pages.get(id);
    return record ? relative(this.root, record.filePath).split(sep).join("/") : `${id}.md`;
  }

  /**
   * After pages/boards moved (rename, Move to…, a parent's rename), point
   * board cards at their new files. Returns the boards that changed.
   */
  private async rewriteBoardCards(moves: ReadonlyArray<{ from: PageId; to: PageId }>): Promise<PageId[]> {
    if (moves.length === 0) return [];
    const byOldFile = new Map<string, string>();
    for (const { from, to } of moves) {
      const record = this.pages.get(to);
      if (!record) continue;
      const newFile = relative(this.root, record.filePath).split(sep).join("/");
      const suffix = newFile.slice(to.length);
      byOldFile.set(`${from}${suffix}`.toLowerCase(), newFile);
    }
    const copies = this.copyIds();
    return this.inFolderBatch(async (folders) => {
      const changed: PageId[] = [];
      for (const board of [...this.pages.values()]) {
        if (!board.board || copies.has(board.id)) continue;
        const result = rewriteCanvas(board.board, {
          file: (path) => byOldFile.get(path.replace(/^\/+/, "").toLowerCase()) ?? null,
        });
        if (result.count === 0) continue;
        await this.saveBoardRecord(board, result.board, { minimal: true, folders });
        changed.push(board.id);
      }
      return changed;
    });
  }

  private allEdges(): LinkEdge[] {
    return [...this.linkEdges().values()].flat();
  }

  private adjacency(): Map<PageId, Set<PageId>> {
    const map = new Map<PageId, Set<PageId>>();
    const link = (from: PageId, to: PageId): void => {
      const set = map.get(from) ?? new Set<PageId>();
      set.add(to);
      map.set(from, set);
    };

    for (const edge of this.allEdges()) {
      if (!edge.target) continue;
      link(edge.source, edge.target);
      link(edge.target, edge.source);
    }
    return map;
  }

  private refreshTags(record: PageRecord): void {
    record.tags = normalizeTags([...record.fmTags, ...extractTags(record.content)]).slice(0, MAX_TAGS);
  }

  /**
   * #rpugpydh: the frontmatter's links, re-read after a write or a read of the
   * file (`raw`: the whole note). Only a note with `[[` in it is parsed.
   */
  private setPropertyLinks(record: PageRecord, raw: string): void {
    const links = raw.includes("[[") ? propertyLinks(parseNoteTemplate(raw).yaml) : null;
    if (links) record.propertyLinks = links;
    else delete record.propertyLinks;
  }

  private linkSnippet(record: PageRecord, edge: LinkEdge): string {
    const { targetTitle } = edge;
    if (edge.via === "property") {
      // A link only in the frontmatter: its key and the link (`related: [[Alpha]]`; the panel shows `related: Alpha`, the link highlighted).
      const entry = record.propertyLinks?.pages.find((candidate) => candidate.link.targetTitle === targetTitle);
      if (entry) return `${entry.key}: ${entry.link.raw}`;
    }
    const link = extractWikilinks(record.content).find(
      (candidate) => candidate.targetTitle.toLowerCase() === targetTitle.toLowerCase(),
    );
    // Plain text around the raw link, as Cmd+K shows it (#zrxjbn6e).
    if (!link) return makeSnippet(plainText(record.content), targetTitle, 60);
    return linkSnippet(record.content, link.index, link.raw.length, 60);
  }

  // --- files -------------------------------------------------------------

  private async readRecord(absolute: string, id: PageId): Promise<PageRecord> {
    if (isBoardId(absolute)) return this.readBoardRecord(absolute, id);
    if (isBaseId(absolute)) return this.readBaseRecord(absolute, id);
    const { raw, stats } = await readConsistent(absolute);
    const readHash = this.noteBytes(absolute, stats.mtimeMs, raw);
    const { frontmatter, content } = parseFrontmatter(raw);

    const created = toIso(frontmatter.created) ?? stats.birthtime.toISOString();
    const mtime = mtimeVersion(stats.mtimeMs);
    const fmUpdated = toIso(frontmatter.updated);
    // External editors don't rewrite frontmatter. The newer of frontmatter and
    // file mtime is the version clients use for conditional saves.
    const updated = fmUpdated !== undefined && fmUpdated > mtime ? fmUpdated : mtime;
    const explicitTitle =
      typeof frontmatter.title === "string" && frontmatter.title.trim().length > 0;
    const title = explicitTitle ? (frontmatter.title as string).trim() : titleFromId(id);
    const icon =
      typeof frontmatter.icon === "string" && frontmatter.icon.trim().length > 0
        ? frontmatter.icon.trim()
        : undefined;

    const record: PageRecord = {
      id,
      title,
      tags: [],
      parentId: null,
      created,
      updated,
      content,
      filePath: absolute,
      fileMtimeMs: stats.mtimeMs,
      fmTags: normalizeTags(frontmatterValue(frontmatter, "tags")),
      explicitTitle,
      kind: "page",
    };
    if (toIso(frontmatter.created) !== undefined) record.createdInFile = true;
    if (icon) record.icon = icon;
    this.setPropertyLinks(record, raw);
    this.setCoverLink(record, frontmatter);
    // #kguq5bc5: the frontmatter for the properties index, so nothing reads this file again for it.
    // #y5k39njn: this read may hold other bytes under the same file time as the cached properties
    // (a tool that keeps the mtime): what was cached for this file goes, and this read's YAML is kept.
    this.rawPropertyCache.delete(absolute);
    this.scanYaml.set(absolute, { mtimeMs: stats.mtimeMs, yaml: frontmatterYaml(raw) });
    return this.noteReadHash(record, readHash);
  }

  /**
   * A `.canvas` file (D25). Title = file name; icon/tags from the top-level
   * `gumply` object; dates from the file. A file that isn't valid JSON Canvas
   * still shows in the tree (as an empty board) and is never overwritten
   * without a backup: saving it backs up the original first.
   */
  private async readBoardRecord(absolute: string, id: PageId): Promise<PageRecord> {
    const { raw, stats } = await readConsistent(absolute);
    const readHash = this.noteBytes(absolute, stats.mtimeMs, raw);
    let board: CanvasBoard;
    let repaired = false;
    try {
      board = parseCanvas(raw);
      repaired = droppedCanvasEntries(raw, board) > 0;
    } catch (error) {
      if (!(error instanceof CanvasParseError)) throw error;
      console.warn(`[gumply] ${id}: ${error.message}; shown as an empty board`);
      board = emptyCanvas();
      repaired = true;
    }
    if (repaired) console.warn(`[gumply] ${id}: has entries a whiteboard can't keep; the first save backs up the original`);
    const meta = canvasMeta(board);
    const name = id.split("/").pop() ?? id;
    const record: PageRecord = {
      id,
      title: boardDisplayTitle(board, name.slice(0, -BOARD_EXTENSION.length)),
      tags: [],
      parentId: null,
      created: stats.birthtime.toISOString(),
      updated: mtimeVersion(stats.mtimeMs),
      content: canvasText(board),
      filePath: absolute,
      fileMtimeMs: stats.mtimeMs,
      fmTags: normalizeTags(meta.tags),
      explicitTitle: true,
      kind: "whiteboard",
      board,
      boardRepaired: repaired,
    };
    if (meta.icon) record.icon = meta.icon;
    return this.noteReadHash(record, readHash);
  }

  // --- page ink (#u5biwz4b, plan/page-ink) -------------------------------

  /** A note page's ink; a missing sidecar means no strokes. */
  readInk(id: PageId): Promise<PageInkDocument> {
    return this.enqueue(async () => {
      const record = this.requireInkPage(id);
      return readInkFile(this.root, record.id);
    });
  }

  /** Replace a note page's ink. The note file is never touched. */
  writeInk(id: PageId, ink: unknown): Promise<PageInkDocument> {
    return this.enqueue(async () => {
      const record = this.requireInkPage(id);
      return writeInkFile(this.root, record.id, ink);
    });
  }

  private requireInkPage(id: PageId): PageRecord {
    const record = this.require(this.resolveId(id));
    if (record.kind !== "page") throw badRequest("Ink is only for note pages");
    return record;
  }

  // --- Gumply Sync's local executor (spec/sync-manifest §7.4) -------------

  /** E8/E7: the hash of the bytes Gumply last wrote at this path, if any. */
  ownBytesHash(relPath: string): string | undefined {
    return this.ownBytes.get(resolve(this.root, relPath));
  }

  /**
   * L-E3b: a file's bytes now, with the hash of our own last write to it. Queued behind the writes
   * in progress: between a write's rename and its note, our own bytes would look like someone else's.
   */
  readWithOwnHash(relPath: string): Promise<{ bytes: Uint8Array; hash: string; ownHash: string | undefined } | null> {
    return this.enqueue(
      async () => {
        const bytes = await readFile(resolve(this.root, relPath)).catch(() => null);
        return bytes && { bytes, hash: bytesHash(bytes), ownHash: this.ownBytesHash(relPath) };
      },
      { rescan: true },
    );
  }

  /**
   * L-E3b: the page version that stands for exactly these bytes; null when the file holds others by
   * now. An editor that has taken the bytes in may save from this version, and from no later one.
   */
  versionOfBytes(relPath: string, hash: string): Promise<string | null> {
    return this.enqueue(
      async () => {
        const filePath = resolve(this.root, relPath);
        await this.refreshFromDisk({ kind: "paths", paths: new Set([filePath]) });
        const record = this.syncRecordAt(filePath);
        return record && this.standsFor(record) === hash ? record.updated : null;
      },
      { rescan: true },
    );
  }

  /** The store's content hash, so E7 hashes the same bytes it puts in the commit. */
  contentHash(bytes: Uint8Array): string {
    return bytesHash(Buffer.from(bytes));
  }

  /**
   * E8's non-racy rule: `hash` is of the exact bytes going into the commit.
   * A replace is Gumply's only if it last wrote them here; a move also counts
   * Gumply having moved/renamed the bytes here.
   */
  isGumplysBytes(relPath: string, hash: string, action: "replace" | "move"): boolean {
    const path = resolve(this.root, relPath);
    if (this.ownBytes.get(path) === hash) return true;
    return action === "move" && this.movedByUs.get(path) === hash;
  }

  /** E5's port: does a vault-relative path exist? */
  async syncExists(relPath: string): Promise<boolean> {
    return pathExists(resolve(this.root, relPath));
  }

  /** Every sync write/move goes through the store's queue, like an app write. */
  syncWrite(input: {
    path: string;
    bytes: Uint8Array;
    kind: string;
    history: "none" | "sync-before" | "sync-new" | "merge";
    client: string;
  }): Promise<void> {
    return this.enqueue(() => this.syncWriteNow(input));
  }

  /** E9b: the same write, but the new bytes are staged in a temp file beside the vault and renamed in. */
  syncWriteFromFile(input: {
    path: string;
    sourcePath: string;
    kind: string;
    history: "none" | "sync-before" | "sync-new" | "merge";
    client: string;
  }): Promise<void> {
    return this.enqueue(() => this.syncWriteFromFileNow(input));
  }

  /** #rf6fcmj9: the store's own renames and moves a round hasn't taken yet (old → new vault-relative path). */
  syncStoreMoves(): ReadonlyMap<string, string> {
    return new Map(this.storeMoves);
  }

  /** #rf6fcmj9: a round is done with these hints. */
  syncForgetStoreMoves(done: Iterable<readonly [string, string]>): void {
    for (const [from] of done) this.storeMoves.delete(from);
  }

  /**
   * #rf6fcmj9: note a file this store moved, for the next round. Every earlier name points at the
   * newest: the index may know the file by any of them (a rename while a round runs records the one
   * it saw).
   */
  private noteStoreMove(oldPath: string, newPath: string): void {
    const rel = (path: string) => relative(this.root, path).split(sep).join("/");
    const from = rel(oldPath);
    const to = rel(newPath);
    for (const [key, value] of this.storeMoves) if (value === from) this.storeMoves.set(key, to);
    this.storeMoves.set(from, to);
  }

  syncMove(from: string, to: string, event: "rename" | "move"): Promise<void> {
    return this.enqueue(() => this.syncMoveNow(from, to, event));
  }

  /** #kzkvfbg7: read and rewrite a file in the queue, so no save of the page lands in between. */
  syncRewrite(path: string, kind: string, next: (bytes: Uint8Array) => Uint8Array | null): Promise<void> {
    return this.enqueue(async () => {
      const filePath = resolve(this.root, path);
      if (!filePath.startsWith(`${this.root}${sep}`)) throw badRequest("Path escapes the vault");
      const bytes = next(new Uint8Array(await readFile(filePath)));
      if (bytes) await this.syncWriteNow({ path, bytes, kind, history: "none", client: "sync" });
    });
  }

  syncTrash(input: { from: string; to: string; fileId: string; client: string }): Promise<void> {
    return this.enqueue(() => this.syncTrashNow(input));
  }

  /** Write bytes into a Trash entry without a source file (E7e outside deletes). */
  syncTrashWrite(input: { to: string; bytes: Uint8Array; fileId: string; client: string }): Promise<void> {
    return this.enqueue(() => this.syncTrashWriteNow(input));
  }

  syncMkdir(relPath: string): Promise<void> {
    return this.enqueue(async () => {
      const dir = resolve(this.root, relPath);
      if (!dir.startsWith(`${this.root}${sep}`)) throw badRequest("Path escapes the vault");
      this.markOwnWrite(dir);
      this.markSyncWrite(dir);
      await mkdir(dir, { recursive: true });
      await this.settleSyncWrite(dir);
      await this.refreshFromDisk({ kind: "paths", paths: new Set([dir]) });
    });
  }

  syncRmdir(relPath: string): Promise<void> {
    return this.enqueue(async () => {
      const dir = resolve(this.root, relPath);
      if (!dir.startsWith(`${this.root}${sep}`)) throw badRequest("Path escapes the vault");
      this.markOwnWrite(dir);
      this.markSyncWrite(dir);
      await rmdir(dir);
      await this.settleSyncWrite(dir);
      await this.refreshFromDisk({ kind: "paths", paths: new Set([dir]) });
    });
  }

  /** W2c: remove a Trash file this device wrote when a round stopped before its move. */
  syncRemoveTrash(relPath: string): Promise<void> {
    return this.enqueue(() => this.syncRemoveTrashNow(relPath));
  }

  private async syncRemoveTrashNow(relPath: string): Promise<void> {
    const filePath = resolve(this.root, relPath);
    const trashRoot = join(this.root, ".trash") + sep;
    if (!filePath.startsWith(trashRoot)) throw badRequest("Not a trash path");
    this.markOwnWrite(filePath); this.markSyncWrite(filePath);
    await rm(filePath, { force: true });
    let dir = dirname(filePath);
    while (dir.startsWith(trashRoot)) {
      try {
        await rmdir(dir);
      } catch {
        break;
      }
      dir = dirname(dir);
    }
    await this.settleSyncWrite(filePath);
    await this.refreshFromDisk({ kind: "paths", paths: new Set([filePath]) });
  }

  syncRemove(relPath: string): Promise<void> {
    return this.enqueue(() => this.syncRemoveNow(relPath));
  }

  syncWriteConflictCopy(relPath: string, bytes: Uint8Array): Promise<void> {
    return this.enqueue(() => this.syncWriteConflictCopyNow(relPath, bytes));
  }

  syncWriteConflictBackup(path: string, kind: string, bytes: Uint8Array, now = new Date()): Promise<string> {
    return this.enqueue(() => this.syncWriteConflictBackupNow(path, kind, bytes, now));
  }

  /**
   * #8f59xcxa: a live session this device took part in is over. Save the page's bytes now as a
   * `sync` version with reason `live` and `client` = the other devices (already formatted, e.g.
   * "Desktop" or "Laptop (Ann)"), so History says who it was edited with. The bytes are usually
   * equal to the newest "You" version (autosave wrote them), so this is the one case
   * `saveVersion` keeps an equal-bytes version. A page that isn't there any more is skipped.
   */
  saveLiveVersion(input: { path: string; client: string }): Promise<boolean> {
    return this.enqueue(async () => {
      const filePath = resolve(this.root, input.path);
      if (!filePath.startsWith(`${this.root}${sep}`)) throw badRequest("Path escapes the vault");
      const record = this.syncRecordAt(filePath);
      const bytes = await readFile(filePath).catch(() => null);
      if (!record || !bytes) return false;
      await saveVersion(this.root, {
        id: record.id,
        ext: historyExt(record.kind),
        bytes,
        version: record.updated,
        source: "sync",
        reason: "live",
        client: input.client,
      });
      return true;
    });
  }


  private syncRecordAt(filePath: string): PageRecord | undefined {
    for (const record of this.pages.values()) if (record.filePath === filePath) return record;
    return undefined;
  }

  private syncIdFor(relPath: string, record: PageRecord | undefined, kind: string): string {
    if (record) return record.id;
    return kind === "page" && relPath.toLowerCase().endsWith(".md") ? relPath.slice(0, -3) : relPath;
  }

  /**
   * E5's write: the same atomic temp+rename as `writePage`/`writeBaseFile`,
   * with `markOwnWrite` before the rename, and §7.4's History: before-sync
   * (unless those bytes are already the newest version), then a sync/merge
   * version (sync coalesces with the same client within 5 minutes).
   */

  private async syncWriteNow(input: {
    path: string;
    bytes: Uint8Array;
    kind: string;
    history: "none" | "sync-before" | "sync-new" | "merge";
    client: string;
  }): Promise<void> {
    const filePath = resolve(this.root, input.path);
    if (!filePath.startsWith(`${this.root}${sep}`)) throw badRequest("Path escapes the vault");
    await assertWritable(filePath);
    await mkdir(dirname(filePath), { recursive: true });
    const before = this.syncRecordAt(filePath);
    const old = await readFile(filePath).catch(() => null);
    const mode = input.history;
    if (mode !== "none" && before && old && mode !== "sync-new") {
      const ext = historyExt(before.kind);
      if (ext) {
        const newest = await newestVersion(this.root, before.id);
        if (!newest || newest.sha256 !== sha256(old)) {
          await saveVersion(this.root, {
            id: before.id,
            ext,
            bytes: old,
            version: before.updated,
            source: "sync",
            reason: "before-sync",
          });
        }
      }
    }

    await writeAtomic(filePath, input.bytes, {
      beforeRename: async () => {
        this.markOwnWrite(filePath); this.markSyncWrite(filePath);
      },
    });
    // The new bytes are ours (not an outside edit), and the index/links/serve
    // path see them now rather than on the next watcher tick.
    const stats = await stat(filePath);
    const wrote = this.noteBytes(filePath, stats.mtimeMs, Buffer.from(input.bytes), true);
    await this.settleSyncWrite(filePath, wrote);
    await this.refreshFromDisk({ kind: "paths", paths: new Set([filePath]) });
    const after = this.syncRecordAt(filePath);
    const ext = after ? historyExt(after.kind) : undefined;
    if (mode !== "none" && after && ext) {
      const reason = mode === "merge" ? "merge" : "sync";
      const newest = await newestVersion(this.root, after.id);
      const coalesce =
        reason === "sync" &&
        newest !== undefined &&
        newest.source === "sync" &&
        newest.client === input.client &&
        Date.now() - Date.parse(newest.at) < HISTORY_COALESCE_MS;
      if (!coalesce) {
        await saveVersion(this.root, {
          id: after.id,
          ext,
          bytes: Buffer.from(input.bytes),
          version: after.updated,
          source: "sync",
          reason,
          client: input.client,
        });
      }
    }
  }

  /**
   * E9b: the streaming-download write. Identical to `syncWriteNow` except the
   * new bytes are already on disk (the caller's temp file) and are renamed onto
   * the target atomically. The new bytes are never read wholly into memory: the
   * content hash is computed by streaming the temp file for `noteBytes`.
   */
  private async syncWriteFromFileNow(input: {
    path: string;
    sourcePath: string;
    kind: string;
    history: "none" | "sync-before" | "sync-new" | "merge";
    client: string;
  }): Promise<void> {
    const filePath = resolve(this.root, input.path);
    if (!filePath.startsWith(`${this.root}${sep}`)) {
      await rm(input.sourcePath, { force: true }).catch(() => undefined);
      throw badRequest("Path escapes the vault");
    }
    try {
      await assertWritable(filePath);
      await mkdir(dirname(filePath), { recursive: true });
      const before = this.syncRecordAt(filePath);
      const historyExtOfBefore = before ? historyExt(before.kind) : undefined;
      const old = historyExtOfBefore ? await readFile(filePath).catch(() => null) : null;
      this.syncReadOldBytes += old?.length ?? 0;
      const mode = input.history;
      if (mode !== "none" && before && old && mode !== "sync-new") {
        const ext = historyExtOfBefore;
        if (ext) {
          const newest = await newestVersion(this.root, before.id);
          if (!newest || newest.sha256 !== sha256(old)) {
            await saveVersion(this.root, {
              id: before.id,
              ext,
              bytes: old,
              version: before.updated,
              source: "sync",
              reason: "before-sync",
            });
          }
        }
      }
      const hash = await hashFile(input.sourcePath);
      // A text kind could reach here via a future caller; only then do we need
      // the new version's bytes, and it is small enough to hold for History.
      const newBytes = mode !== "none" && input.kind !== "file" ? await readFile(input.sourcePath) : null;
      this.markOwnWrite(filePath); this.markSyncWrite(filePath);
      await rename(input.sourcePath, filePath);
      const stats = await stat(filePath);
      this.noteBytesHash(filePath, stats.mtimeMs, hash, true);
      await this.settleSyncWrite(filePath, hash);
      await this.refreshFromDisk({ kind: "paths", paths: new Set([filePath]) });
      const after = this.syncRecordAt(filePath);
      const ext = after ? historyExt(after.kind) : undefined;
      if (mode !== "none" && after && ext && newBytes) {
        const reason = mode === "merge" ? "merge" : "sync";
        const newest = await newestVersion(this.root, after.id);
        const coalesce =
          reason === "sync" &&
          newest !== undefined &&
          newest.source === "sync" &&
          newest.client === input.client &&
          Date.now() - Date.parse(newest.at) < HISTORY_COALESCE_MS;
        if (!coalesce) {
          await saveVersion(this.root, {
            id: after.id,
            ext,
            bytes: newBytes,
            version: after.updated,
            source: "sync",
            reason,
            client: input.client,
          });
        }
      }
    } catch (error) {
      await rm(input.sourcePath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** E5's rename/move: the file, the existing History move/rename line. */
  private async syncMoveNow(fromRel: string, toRel: string, event: "rename" | "move"): Promise<void> {
    const from = resolve(this.root, fromRel);
    const to = resolve(this.root, toRel);
    if (!from.startsWith(`${this.root}${sep}`) || !to.startsWith(`${this.root}${sep}`)) throw badRequest("Path escapes the vault");
    await mkdir(dirname(to), { recursive: true });
    this.markOwnWrite(from, to); this.markSyncWrite(from, to);
    await moveFileNoReplace(from, to);
    this.moveNotedBytes(from, to);
    await this.settleSyncWrite([from, to]);
    // The re-read writes the existing History move/rename line and moves the
    // history folder with the page's id.
    await this.refreshFromDisk({ kind: "paths", paths: new Set([from, to]) });
  }

  /** E5's delete: move into `.trash/<id>/<original path>`, History trash, delete log sync. */
  private async syncTrashNow(input: { from: string; to: string; fileId: string; client: string }): Promise<void> {
    const from = resolve(this.root, input.from);
    const to = resolve(this.root, input.to);
    if (!from.startsWith(`${this.root}${sep}`) || !to.startsWith(`${this.root}${sep}`)) throw badRequest("Path escapes the vault");
    const trash = input.to.match(/^\.trash\/([^/]+)\/(.+)$/);
    if (!trash) throw badRequest("Not a Trash path");
    const [, trashId, original] = trash;
    const record = this.syncRecordAt(from);
    const bytes = await readFile(from).catch(() => null);
    if (record && bytes && historyExt(record.kind)) {
      await saveVersion(this.root, {
        id: record.id,
        ext: historyExt(record.kind),
        bytes,
        version: record.updated,
        source: "sync",
        reason: "trash",
        client: input.client,
      });
    }
    await mkdir(dirname(to), { recursive: true });
    this.markOwnWrite(from, to); this.markSyncWrite(from, to);
    await moveFileNoReplace(from, to);
    this.moveNotedBytes(from, to);
    await this.settleSyncWrite([from, to]);
    await appendDeleteLog(this.root, { id: input.fileId, file: original!, trashId: trashId!, source: "sync" });
    await this.refreshFromDisk({ kind: "paths", paths: new Set([from, to]) });
  }


  private async syncTrashWriteNow(input: { to: string; bytes: Uint8Array; fileId: string; client: string }): Promise<void> {
    const trash = input.to.match(/^\.trash\/([^/]+)\/(.+)$/);
    if (!trash) throw badRequest("Not a Trash path");
    const [, trashId, original] = trash;
    const to = resolve(this.root, input.to);
    if (!to.startsWith(`${this.root}${sep}`)) throw badRequest("Path escapes the vault");
    await mkdir(dirname(to), { recursive: true });
    this.markOwnWrite(to);
    await writeAtomic(to, Buffer.from(input.bytes));
    const now = new Date().toISOString();
    const kind = original!.endsWith(".canvas") ? "board" : original!.endsWith(".base") ? "base" : "page";
    const pageId = this.syncIdFor(original!, this.syncRecordAt(resolve(this.root, original!)), kind);
    await writeAtomic(
      join(this.root, ".trash", trashId!, "meta.json"),
      Buffer.from(JSON.stringify({ id: pageId, trashId, deleted: [pageId], deletedAt: now, file: original })),
    );
    const ext = original!.endsWith(".md") ? "md" : original!.endsWith(".canvas") ? "canvas" : original!.endsWith(".base") ? "base" : null;
    if (ext) {
      await saveVersion(this.root, {
        id: pageId,
        ext,
        bytes: Buffer.from(input.bytes),
        version: now,
        source: "sync",
        reason: "trash",
        client: input.client,
      });
    }
    await appendDeleteLog(this.root, { id: input.fileId, file: original!, trashId: trashId!, source: "sync" });
    await this.refreshFromDisk({ kind: "paths", paths: new Set([to]) });
  }

  private async syncRemoveNow(relPath: string): Promise<void> {
    const filePath = resolve(this.root, relPath);
    if (!filePath.startsWith(`${this.root}${sep}`)) throw badRequest("Path escapes the vault");
    this.markOwnWrite(filePath); this.markSyncWrite(filePath);
    await rm(filePath, { force: true });
    await this.settleSyncWrite(filePath);
    await this.refreshFromDisk({ kind: "paths", paths: new Set([filePath]) });
  }

  private async syncWriteConflictCopyNow(relPath: string, bytes: Uint8Array): Promise<void> {
    const filePath = resolve(this.root, relPath);
    if (!filePath.startsWith(`${this.root}${sep}`)) throw badRequest("Path escapes the vault");
    await mkdir(dirname(filePath), { recursive: true });
    this.markOwnWrite(filePath); this.markSyncWrite(filePath);
    await writeAtomic(filePath, Buffer.from(bytes));
    const stats = await stat(filePath);
    const wrote = this.noteBytes(filePath, stats.mtimeMs, Buffer.from(bytes), true);
    await this.settleSyncWrite(filePath, wrote);
    await this.refreshFromDisk({ kind: "paths", paths: new Set([filePath]) });
  }

  /** `.gumply/conflicts/` with the store's existing naming (#reynggre). */
  private async syncWriteConflictBackupNow(relPath: string, kind: string, bytes: Uint8Array, now = new Date()): Promise<string> {
    const pageKind: PageKind = kind === "board" ? "whiteboard" : kind === "base" ? "base" : "page";
    const dir = join(this.root, ".gumply", "conflicts");
    await mkdir(dir, { recursive: true });
    const ownsExtension = kind === "page" || kind === "board" || kind === "base";
    const base = relPath.slice(relPath.lastIndexOf("/") + 1);
    const idForName = ownsExtension && kind === "page" && base.endsWith(".md") ? base.slice(0, -3) : base;
    const extension = ownsExtension ? "" : (/\.([A-Za-z0-9]+)$/.exec(base)?.[0] ?? "");
    const stem = conflictBackupName(idForName, pageKind, now.getTime()).replace(/\.md$/, "");
    let file = join(dir, `${stem}${extension}`);
    for (let attempt = 2; existsSync(file); attempt += 1) file = join(dir, `${stem}-${attempt}${extension}`);
    await writeAtomic(file, Buffer.from(bytes));
    this.markOwnWrite(file);
    return relative(this.root, file).split(sep).join("/");
  }

  // --- version history (spec/version-history, D41) -----------------------

  /** A page's or board's versions, newest first (§7). `:id` is the current id. */
  listHistory(id: PageId, options: { limit?: number; cursor?: string } = {}): Promise<HistoryList> {
    return this.enqueue(async () => {
      const record = this.historyRecord(id);
      const { entries, moves } = await readHistory(historyDir(this.root, record.id));
      // #fw5rrgsd: a page's drawings have their own versions beside its own, under `<key>/ink/`.
      const inkEntries = record.kind === "page" ? (await readHistory(inkHistoryDir(this.root, record.id))).entries : [];
      const inkItems = await Promise.all(
        [...inkEntries].reverse().map(async (entry) => ({ ...this.historyItem(entry, record), strokes: await this.inkStrokeCount(record.id, entry) })),
      );
      const current = await readFile(record.filePath).catch(() => null);
      const newestFirst = [...entries].reverse();
      const start = options.cursor ? newestFirst.findIndex((entry) => entry.file === options.cursor) + 1 : 0;
      const limit = Math.min(Math.max(Math.floor(options.limit ?? 200), 1), 1000);
      const page = newestFirst.slice(Math.max(start, 0), Math.max(start, 0) + limit);
      const last = page[page.length - 1];
      const more = last !== undefined && newestFirst.indexOf(last) < newestFirst.length - 1;
      return {
        items: page.map((entry) => this.historyItem(entry, record)),
        ink: inkItems,
        ...(more && last ? { nextCursor: last.file } : {}),
        current: { version: record.updated, sha256: current ? sha256(current) : null },
        moves,
      };
    });
  }

  /**
   * A version's exact bytes. N1 (#kw8th869): `current` is the file as it is now (a database view's
   * API answer is its parsed config, so the History dialog reads its text here). Version names are
   * always `<stamp>.<ext>`, so `current` can't be one.
   */
  readVersion(id: PageId, file: string): Promise<{ bytes: Buffer; kind: "page" | "whiteboard" | "base" | "ink" }> {
    return this.enqueue(async () => {
      const record = this.historyRecord(id);
      if (isInkVersion(file)) {
        const dir = inkHistoryDir(this.root, record.id);
        const { entries } = await readHistory(dir);
        const entry = entries.find((item) => item.file === file);
        if (!entry) throw notFound("No such version");
        return { bytes: await readFile(join(dir, entry.file)), kind: "ink" };
      }
      const kind = record.kind as "page" | "whiteboard" | "base";
      if (file === "current") return { bytes: await readFile(record.filePath), kind };
      const entry = await this.historyEntry(record, file);
      return { bytes: await this.versionBytes(record, entry), kind };
    });
  }

  /** #fw5rrgsd: restore a page's drawings from ink History; the current drawings are kept first. */
  restoreInkVersion(id: PageId, file: string): Promise<PageInkDocument> {
    return this.enqueue(async () => {
      const record = this.requireInkPage(id);
      const dir = inkHistoryDir(this.root, record.id);
      const { entries } = await readHistory(dir);
      const entry = entries.find((item) => item.file === file && isInkVersion(item.file));
      if (!entry) throw notFound("No such version");
      return restoreInkBytes(this.root, record.id, await readFile(join(dir, entry.file)));
    });
  }

  /** A version against the current file (or another version): lines for pages, cards for boards. */
  diffVersion(id: PageId, file: string, against = "current"): Promise<HistoryDiff> {
    return this.enqueue(async () => {
      const record = this.historyRecord(id);
      const before = (await this.versionBytes(record, await this.historyEntry(record, file))).toString("utf8");
      const after =
        against === "current"
          ? await readFile(record.filePath, "utf8").catch(() => "")
          : (await this.versionBytes(record, await this.historyEntry(record, against))).toString("utf8");
      if (record.kind === "whiteboard") return { kind: "whiteboard", ...boardDiff(before, after) };
      return { kind: "page", lines: lineDiff(before, after) };
    });
  }

  /**
   * Restore a version (§4): the current bytes are saved first
   * (`before-restore`, so it's undoable), then the version's bytes are
   * written exactly into the current file. Never renames. 409 when the file
   * changed since `expectedUpdated`.
   */
  restoreVersion(id: PageId, file: string, input: { expectedUpdated?: string; writer?: string; undid?: HistoryUndid } = {}): Promise<Page | BoardDocument | BaseDocument> {
    return this.enqueue(async () => {
      const record = this.historyRecord(id);
      const entry = await this.historyEntry(record, file);
      const bytes = await this.versionBytes(record, entry);
      const info = await stat(record.filePath).catch(() => null);
      const mtimeChanged = await this.changedOnDiskSince(record, info);
      if (mtimeChanged || !versionMatches(record, input.expectedUpdated, input.writer)) {
        throw conflict("This page changed on disk.");
      }
      const ext = historyExt(record.kind);
      const current = await readFile(record.filePath);
      if (!current.equals(bytes)) {
        // #bajn9rna (@graph-dev's review): a read-only file is never replaced by a restore either,
        // and nothing is recorded first (no before-restore version).
        await assertWritable(record.filePath);
        await saveVersion(this.root, { id: record.id, ext, bytes: current, version: record.updated, source: "restore", reason: "before-restore" });
        await writeAtomic(record.filePath, bytes, { beforeRename: async () => this.markOwnWrite(record.filePath) });
        const fresh = await this.readRecord(record.filePath, record.id);
        // #eq2ug2vr: a re-read record has no parent (that comes from the tree); keep its place.
        fresh.parentId = record.parentId;
        this.pages.set(record.id, fresh);
        // The bytes Gumply wrote before are the `before-restore` version now.
        this.forgetSessionBytes(record.id);
        this.reindexAll();
        await saveVersion(this.root, { id: record.id, ext, bytes, version: fresh.updated, source: "app", restoredFrom: entry.file, ...(input.undid ? { undid: input.undid } : {}) });
      }
      if (record.kind === "base") return this.getBase(record.id);
      return record.kind === "whiteboard" ? this.getBoard(record.id) : this.get(record.id);
    });
  }

  /**
   * spec/api v1.34 (#chbpc9yb): keep text that is about to be dropped (a save
   * conflict's Reload) as a `before-reload` version. The bytes are those a save
   * of it would have written: the file's frontmatter as it is on disk with this
   * body, or the board serialized. The page file is never written (D37). Same
   * input limits as a save. Returns the new entry, or null when the bytes
   * equal the newest version.
   */
  saveUnsavedVersion(id: PageId, input: { content?: unknown; board?: unknown }): Promise<HistoryItem | null> {
    return this.enqueue(async () => {
      const record = this.historyRecord(id);
      // A database view has no editor text to keep before a reload (N1: its history is its saves).
      if (record.kind === "base") throw badRequest("A database view has no unsaved text to keep");
      let bytes: Buffer;
      if (record.kind === "whiteboard") {
        if (typeof input.board !== "object" || input.board === null || Array.isArray(input.board)) throw badRequest("board must be a JSON Canvas object");
        const text = JSON.stringify(input.board);
        if (text.length > MAX_CONTENT_LENGTH) throw payloadTooLarge("board is too large");
        let board: CanvasBoard;
        try {
          board = parseCanvas(text);
        } catch (error) {
          throw badRequest(error instanceof Error ? error.message : "Invalid board");
        }
        bytes = Buffer.from(serializeCanvas(board), "utf8");
      } else {
        if (typeof input.content !== "string") throw badRequest("content must be a string");
        if (input.content.length > MAX_CONTENT_LENGTH) throw payloadTooLarge("content is too large");
        const onDisk = await readFile(record.filePath, "utf8").catch(() => null);
        // The frontmatter as on disk (none for a plain note), with this body: no header key is touched.
        bytes = Buffer.from(serializeNoteLike(onDisk === null ? null : parseNoteTemplate(onDisk), {}, input.content, []), "utf8");
      }
      const newest = await newestVersion(this.root, record.id);
      if (newest && newest.sha256 === sha256(bytes)) return null;
      const entry = await saveVersion(this.root, {
        id: record.id,
        ext: historyExt(record.kind),
        bytes,
        version: record.updated,
        source: "app",
        reason: "before-reload",
      });
      return this.historyItem(entry, record);
    });
  }

  /** Keep (pin) a version, or let it go again. */
  pinVersion(id: PageId, file: string, pinned: boolean): Promise<HistoryItem> {
    return this.enqueue(async () => {
      const record = this.historyRecord(id);
      const entry = await this.historyEntry(record, file);
      await setPinned(this.root, record.id, entry.file, pinned);
      return this.historyItem({ ...entry, pinned }, record);
    });
  }

  /** Histories of pages that no longer exist (§2.3), newest first. Pages in Gumply's Trash aren't listed (D41). */
  historyOrphans(): Promise<HistoryOrphan[]> {
    return this.enqueue(() => this.historyOrphansNow());
  }

  /** Bring an orphan's version back as a new page at its old path (or `<name> 2`), never over another page. */
  restoreOrphan(key: string, file?: string): Promise<Page | BoardDocument | BaseDocument> {
    return this.enqueue(async () => {
      const orphan = (await this.historyOrphansNow()).find((item) => item.key === key);
      if (!orphan) throw notFound("No such history");
      const dir = join(this.root, HISTORY_DIR, key);
      const { entries } = await readHistory(dir);
      const inkDir = join(dir, INK_HISTORY_SUBDIR);
      const { entries: inkEntries } = await readHistory(inkDir);
      const requested = file ?? orphan.newest;
      // #fw5rrgsd: `file` may be an ink version; otherwise the newest one comes along with the page.
      const pageEntry = requested !== undefined && !isInkVersion(requested) ? entries.find((item) => item.file === requested) : entries[entries.length - 1];
      // A named page version that no longer exists is an error, not a reason to bring back the newest.
      if (requested !== undefined && !isInkVersion(requested) && !pageEntry) throw notFound("No such version");
      const inkEntry = requested !== undefined && isInkVersion(requested) ? inkEntries.find((item) => item.file === requested) : inkEntries[inkEntries.length - 1];
      if (!pageEntry && !inkEntry) throw notFound("No such version");
      const bytes = pageEntry ? await readFile(join(dir, pageEntry.file)) : Buffer.from("", "utf8");
      const inkBytes = inkEntry ? await readFile(join(inkDir, inkEntry.file)) : null;
      const kind: PageKind = pageEntry?.file.endsWith(".canvas") ? "whiteboard" : pageEntry?.file.endsWith(".base") ? "base" : "page";
      const parent = parentOf(orphan.lastId);
      const folder = parent !== null && (await this.folderExists(parent)) ? parent : null;
      const name = orphan.lastId.split("/").pop() ?? orphan.lastId;
      const stem = kind === "whiteboard" ? name.replace(/\.canvas$/i, "") : kind === "base" ? name.replace(/\.base$/i, "") : name;
      const taken = new Set([...this.pages.keys()].map(collisionKey));
      const newId = await this.restoreTarget(folder, stem, false, taken, kind);
      const target = this.filePathFor(newId);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: "wx" });
      await moveHistoryDir(this.root, dir, orphan.lastId, newId, parentOf(newId) === parent ? "rename" : "move", new Date(), this.noteMove);
      await this.rebuild();
      const record = this.require(newId);
      if (pageEntry) await saveVersion(this.root, { id: newId, ext: historyExt(kind), bytes, version: record.updated, source: "app", restoredFrom: pageEntry.file });
      if (inkBytes && kind === "page") {
        await restoreInkBytes(this.root, newId, inkBytes).catch((error) => console.warn(`[gumply] drawings of ${key} didn't come back:`, error));
      }
      if (kind === "base") return this.getBase(newId);
      return kind === "whiteboard" ? this.getBoard(newId) : this.get(newId);
    });
  }

  /** How much space history takes. */
  historyUsage(): Promise<HistoryUsage> {
    return this.enqueue(() => usage(this.root));
  }

  /** "Clear history older than…": every unpinned version older than that, except each page's newest. */
  clearHistory(olderThanMs: number): Promise<HistoryUsage> {
    return this.enqueue(async () => pruneVault(this.root, { budget: budgetFor(await this.vaultBytes()), olderThanMs }));
  }

  // --- sync conflict copies (spec/sync-conflicts, D43; spec/api v1.29) -------

  /**
   * plan/sync §13.3 U6: the non-page conflicts the sidebar counts — attachment
   * copies plus `.gumply/conflicts/` backups. Cheap enough for the `/pages`
   * poll: the attachment count is cached per file-index generation, and the
   * backups are a small readdir. It never runs `possibleCopiesNow`.
   */
  async conflictFileCount(): Promise<number> {
    let backups = 0;
    try {
      for (const name of await readdir(join(this.root, ".gumply", "conflicts"))) if (conflictBackupOf(name)) backups += 1;
    } catch {
      // No backups folder yet.
    }
    const epoch = this.fileIndexEpoch;
    if (this.conflictAttachmentCountCache?.epoch === epoch) return this.conflictAttachmentCountCache.count + backups;
    const files = new Set([...this.linkIndex.files(), ...(await this.attachmentFiles())]);
    let attachments = 0;
    for (const path of files) {
      if (!existsSync(join(this.root, path))) continue;
      if (conflictCopyOf(path.slice(path.lastIndexOf("/") + 1))) attachments += 1;
    }
    this.conflictAttachmentCountCache = { epoch, count: attachments };
    return attachments + backups;
  }

  /** Every conflict copy, attachment copy and possible copy in the vault. Reads only (D37). */
  conflicts(): Promise<ConflictsList> {
    return this.enqueue(async () => {
      const copies: ConflictCopy[] = [];
      for (const [copyId, { of, name }] of this.conflictNames()) {
        const copy = this.pages.get(copyId)!;
        const original = of === null ? undefined : this.pages.get(of);
        const same = original ? await sameBytes(copy.filePath, original.filePath) : false;
        copies.push({
          copyId,
          originalId: of,
          tool: name.tool,
          ...(name.device ? { device: name.device } : {}),
          ...(name.at ? { at: name.at } : {}),
          kind: copy.kind,
          same,
          copyUpdated: copy.updated,
          ...(original ? { originalUpdated: original.updated } : {}),
        });
      }
      const files = new Set([...this.linkIndex.files(), ...(await this.attachmentFiles())]);
      const attachments: ConflictAttachment[] = [];
      for (const path of [...files].sort()) {
        // A path the last index walk knew may be gone (a copy trashed a moment ago): ask the disk.
        if (!existsSync(join(this.root, path))) continue;
        const slash = path.lastIndexOf("/");
        const name = conflictCopyOf(path.slice(slash + 1));
        if (!name) continue;
        const originalPath = `${path.slice(0, slash + 1)}${name.originalName}`;
        attachments.push({
          path,
          originalPath: files.has(originalPath) ? originalPath : null,
          tool: name.tool,
          ...(name.device ? { device: name.device } : {}),
          ...(name.at ? { at: name.at } : {}),
        });
      }
      // `.gumply/conflicts/` backups: settings, ink, or a file sync replaced.
      const backups: import("@gumply/core").ConflictBackup[] = [];
      const backupDir = join(this.root, ".gumply", "conflicts");
      try {
        for (const name of await readdir(backupDir)) {
          const parsed = conflictBackupOf(name);
          if (!parsed) continue;
          backups.push({ path: `.gumply/conflicts/${name}`, kind: parsed.kind, originalName: parsed.originalName, ...(parsed.at ? { at: parsed.at } : {}) });
        }
      } catch {
        // No backups folder yet.
      }
      return {
        copies: copies.sort((a, b) => a.copyId.localeCompare(b.copyId)),
        attachments,
        possible: await this.possibleCopiesNow(),
        backups: backups.sort((a, b) => a.path.localeCompare(b.path)),
      };
    });
  }

  /**
   * A file inside the vault, for "Show in folder" (plan/sync §13.3 U6): the
   * path is vault-relative and may name a conflict copy anywhere, or a backup
   * in `.gumply/conflicts/`. Everything else is refused: `..`, absolute paths,
   * a dot-folder other than the backups' own, and symlinks or real paths that
   * leave the vault (the real path is checked, not just the spelling).
   */
  async revealableVaultFile(vaultPath: unknown): Promise<string> {
    if (typeof vaultPath !== "string" || vaultPath.length === 0 || vaultPath.length > 1024) throw badRequest("path is required");
    if (vaultPath.includes("\0") || vaultPath.includes("\\")) throw badRequest("Invalid path");
    if (vaultPath.startsWith("/")) throw badRequest("Path must be vault-relative");
    const segments = vaultPath.split("/");
    if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) throw badRequest("Invalid path");
    const firstDot = segments.findIndex((segment) => segment.startsWith("."));
    if (firstDot !== -1) {
      const isBackup = firstDot === 0 && segments[0] === ".gumply" && segments[1] === "conflicts" && segments.length >= 3;
      if (!isBackup) throw badRequest("Path is outside the vault's files");
    }
    const root = await realpath(this.root);
    const absolute = resolve(root, ...segments);
    if (!absolute.startsWith(`${root}${sep}`)) throw badRequest("Path is outside the vault");
    let info;
    try {
      info = await lstat(absolute);
    } catch {
      throw notFound("File not found");
    }
    // Never follow a link out of the vault (or reveal one): only a plain file.
    if (info.isSymbolicLink() || !info.isFile()) throw badRequest("Not a file");
    const real = await realpath(absolute);
    if (!real.startsWith(`${root}${sep}`)) throw badRequest("Path is outside the vault");
    return real;
  }

  /**
   * Delete a conflict copy or a backup by moving it through Gumply's Trash
   * (D11, plan/sync §13.3 U6): never a raw unlink. It gets a `meta.json` and a
   * `source: "conflict-copy"` delete-log line, as a page copy does.
   */
  trashVaultFile(vaultPath: unknown): Promise<{ path: string; trashId: string }> {
    return this.enqueue(async () => {
      const real = await this.revealableVaultFile(vaultPath);
      const root = await realpath(this.root);
      const file = relative(root, real).split(sep).join("/");
      if (!file || file.startsWith("../") || file === "..") throw badRequest("Path is outside the vault");
      // Only a copy the Conflicts view may delete: an attachment's conflict
      // copy, or a backup exactly one level inside `.gumply/conflicts/`.
      // Pages, boards and bases go through `/conflicts/:id/resolve` instead
      // (Keep page/copy/both), so this route can never bypass removeNow.
      const segments = file.split("/");
      const backup = segments.length === 3 && segments[0] === ".gumply" && segments[1] === "conflicts" && conflictBackupOf(segments[2]!) !== null;
      if (!backup) {
        if (!conflictCopyOf(segments[segments.length - 1]!)) throw badRequest("Only a conflict copy or a backup can be deleted here");
        const id = file.toLowerCase().endsWith(".md") ? file.slice(0, -3) : file;
        if (this.pages.has(id) || this.pages.has(file)) throw badRequest("Resolve a page or board copy from the Conflicts view");
        if (/\.(md|canvas|base)$/i.test(file)) throw badRequest("Resolve a page or board copy from the Conflicts view");
      }
      const name = basename(file).replace(/^\.+/, "") || "file";
      const id = isValidPageId(name) ? name : "file";
      const trashId = await this.freeTrashId();
      const trashDir = join(this.trashRoot, trashId);
      const target = join(trashDir, file);
      const manifest: TrashManifest = {
        id,
        trashId,
        deleted: [id],
        deletedAt: new Date().toISOString(),
        file,
        kind: "file",
      };
      try {
        await mkdir(dirname(target), { recursive: true });
        await writeAtomic(join(trashDir, "meta.json"), JSON.stringify(manifest, null, 2));
        // The move is Gumply's own: the watcher must not report it as an outside
        // delete. Mark both spellings: the real path and `this.root` as opened
        // (a symlinked vault puts the watcher's paths on the latter).
        this.markOwnWrite(real, join(this.root, file));
        await rename(real, target);
        // The page-list header's cached attachment count is stale now.
        this.conflictAttachmentCountCache = null;
      } catch (error) {
        await rm(trashDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      await this.logDelete(id, file, trashId, "conflict-copy");
      return { path: file, trashId };
    });
  }

  /** The copy against its original: a line diff (pages, bases) or cards added/removed/changed (boards). */
  conflictDiff(copyId: PageId): Promise<ConflictDiff> {
    return this.enqueue(async () => {
      const { copy, original } = this.conflictPair(copyId, { possible: true });
      if (!original) throw badRequest("This copy's original is gone; there is nothing to compare with");
      const [before, after] = await Promise.all([readFile(original.filePath, "utf8"), readFile(copy.filePath, "utf8")]);
      if (copy.kind === "whiteboard") return { kind: "board", ...boardDiff(before, after) };
      return { kind: "text", lines: lineDiff(before, after) };
    });
  }

  /**
   * Resolve a conflict copy (§4.4). Conditional on both files: a file that
   * changed since Compare (the sync tool may still be at work) is a 409.
   * Nothing is deleted: the losing side goes to the Trash, and its bytes into
   * the original's history.
   */
  resolveConflict(copyId: PageId, input: ConflictResolveInput): Promise<ConflictResolveResult> {
    return this.enqueue(async () => {
      if (!input || typeof input !== "object" || typeof input.expected !== "object" || input.expected === null) throw badRequest("expected is required");
      const keep = input.keep;
      if (!["page", "copy", "both", "delete", "as-original"].includes(keep)) throw badRequest("keep must be page, copy, both, delete or as-original");
      await this.refreshFromDisk();
      const { copy, original, name } = this.conflictPair(copyId);
      if (!["page", "whiteboard", "base"].includes(copy.kind)) throw badRequest("Only pages, boards and bases are resolved here");
      await this.assertUnchanged(copy, input.expected.copy);
      if (original) await this.assertUnchanged(original, input.expected.page);
      const client = `${name.tool}${name.device ? ` ${name.device}` : ""}`;
      const versioned = (record: PageRecord) => hasHistory(record.kind);
      const extOf = (record: PageRecord): "md" | "canvas" | "base" => historyExt(record.kind);

      if (keep === "page" || keep === "delete") {
        if (keep === "page" && !original) throw badRequest("This copy's original is gone");
        if (keep === "delete" && original && !(await sameBytes(copy.filePath, original.filePath))) {
          throw badRequest("Delete copy is for an orphan copy or one that's the same as its page");
        }
        if (original && versioned(original)) {
          await saveVersion(this.root, { id: original.id, ext: extOf(original), bytes: await readFile(copy.filePath), version: copy.updated, source: "external", reason: "conflict", client });
        }
        const removed = await this.removeNow(copy.id);
        await this.logDelete(copy.id, relative(this.root, copy.filePath).split(sep).join("/"), removed.trashId, "conflict-copy");
        return { keep, ...(original ? { page: this.metaFor(original.id) } : {}), trashId: removed.trashId };
      }

      if (keep === "copy") {
        if (!original) throw badRequest("This copy's original is gone; use as-original");
        const bytes = await readFile(copy.filePath);
        const current = await readFile(original.filePath);
        let beforeVersion: string | undefined;
        if (versioned(original) && !current.equals(bytes)) {
          beforeVersion = (await saveVersion(this.root, { id: original.id, ext: extOf(original), bytes: current, version: original.updated, source: "restore", reason: "before-restore" })).file;
        }
        if (!current.equals(bytes)) {
          await writeAtomic(original.filePath, bytes);
          const fresh = original.kind === "base" ? await this.readBaseRecord(original.filePath, original.id) : await this.readRecord(original.filePath, original.id);
          this.pages.set(original.id, fresh);
          if (versioned(fresh)) {
            await saveVersion(this.root, { id: fresh.id, ext: extOf(fresh), bytes, version: fresh.updated, source: "external", reason: "conflict", client });
          }
        }
        const removed = await this.removeNow(copy.id);
        await this.logDelete(copy.id, relative(this.root, copy.filePath).split(sep).join("/"), removed.trashId, "conflict-copy");
        this.reindexAll();
        return { keep, page: this.metaFor(original.id), trashId: removed.trashId, ...(beforeVersion ? { beforeVersion } : {}) };
      }

      // both / as-original: the copy becomes an ordinary page under a new name; its bytes are untouched.
      let title: string;
      if (keep === "as-original") {
        if (original) throw badRequest("The original is still there; use both");
        title = name.originalName.replace(/\.(md|canvas|base)$/i, "");
      } else {
        if (!original) throw badRequest("This copy's original is gone; use as-original");
        const date = (name.at ?? new Date().toISOString()).slice(0, 10);
        title = `${original.title} (copy ${date})`;
      }
      const folder = copy.id.includes("/") ? copy.id.slice(0, copy.id.lastIndexOf("/") + 1) : "";
      const extension = copy.kind === "whiteboard" ? ".canvas" : copy.kind === "base" ? ".base" : "";
      const targetId = await this.freeId(`${folder}${pageSegment(title)}${extension}`, copy.kind);
      await this.relocateNow(copy.id, targetId);
      this.reindexAll();
      return { keep, renamedTo: targetId, ...(original ? { page: this.metaFor(original.id) } : {}) };
    });
  }

  /**
   * Undo of Keep both / as-original: rename the page back to the conflict-copy
   * name it had. `previousId` must be a conflict-copy name in the same folder.
   */
  undoConflictRename(currentId: PageId, previousId: PageId): Promise<PageMeta> {
    return this.enqueue(async () => {
      const record = this.require(this.resolveId(currentId));
      const folderOf = (id: string) => (id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : "");
      const previousName = previousId.slice(previousId.lastIndexOf("/") + 1);
      const fileName = record.kind === "page" ? `${previousName}.md` : previousName;
      if (folderOf(previousId) !== folderOf(record.id) || !conflictCopyOf(fileName)) throw badRequest("Not the conflict copy this page was");
      if (this.pages.has(previousId)) throw badRequest("That name is taken again");
      await this.relocateNow(record.id, previousId);
      this.reindexAll();
      return this.metaFor(previousId, { withCopies: true });
    });
  }

  /** "Not a copy": a possible copy (§3) is left alone from now on, in `.gumply/sync-dismissed.json`. */
  dismissPossibleCopy(copyId: PageId, dismissed: boolean): Promise<void> {
    return this.enqueue(async () => {
      const list = await this.readDismissed();
      const key = this.resolveId(copyId);
      const next = dismissed ? [...new Set([...list, key])] : list.filter((id) => id !== key);
      await mkdir(join(this.root, ".gumply"), { recursive: true });
      const file = join(this.root, ".gumply", "sync-dismissed.json");
      await writeAtomic(file, `${JSON.stringify({ notACopy: next.sort() }, null, 2)}\n`);
    });
  }

  private async readDismissed(): Promise<string[]> {
    try {
      const data = JSON.parse(await readFile(join(this.root, ".gumply", "sync-dismissed.json"), "utf8")) as { notACopy?: unknown };
      return Array.isArray(data.notACopy) ? data.notACopy.filter((id): id is string => typeof id === "string") : [];
    } catch {
      return [];
    }
  }

  /** §3's possible copies: the name pattern, the original beside it, ≥60% shared, not dismissed. */
  private async possibleCopiesNow(): Promise<PossibleCopy[]> {
    const dismissed = new Set(await this.readDismissed());
    const byPath = new Map<string, PageRecord>();
    for (const record of this.pages.values()) byPath.set(record.filePath, record);
    const out: PossibleCopy[] = [];
    for (const record of this.pages.values()) {
      if (dismissed.has(record.id) || !["page", "whiteboard", "base"].includes(record.kind)) continue;
      const name = possibleCopyOf(basename(record.filePath));
      if (!name) continue;
      const original = byPath.get(join(dirname(record.filePath), name.originalName));
      if (!original || original.id === record.id) continue;
      const similarity = await this.sharedContent(record, original);
      if (similarity >= POSSIBLE_COPY_MIN_SHARED) out.push({ copyId: record.id, originalId: original.id, similarity: Math.round(similarity * 100) / 100 });
    }
    return out.sort((a, b) => a.copyId.localeCompare(b.copyId));
  }

  private async sharedContent(a: PageRecord, b: PageRecord): Promise<number> {
    if (a.board && b.board) return sharedRatio(a.board.nodes.map((node) => node.id), b.board.nodes.map((node) => node.id));
    const [left, right] = await Promise.all([readFile(a.filePath, "utf8").catch(() => ""), readFile(b.filePath, "utf8").catch(() => "")]);
    return sharedRatio(left.split(/\r?\n/), right.split(/\r?\n/));
  }

  /** A conflict copy (or, for Compare, a possible copy) and its original. */
  private conflictPair(copyId: PageId, options: { possible?: boolean } = {}): { copy: PageRecord; original: PageRecord | undefined; name: ConflictCopyName } {
    const id = this.resolveId(copyId);
    const copy = this.pages.get(id);
    if (!copy) throw notFound("Page not found");
    const entry = this.conflictNames().get(id);
    if (entry) return { copy, original: entry.of === null ? undefined : this.pages.get(entry.of), name: entry.name };
    if (options.possible) {
      const possible = possibleCopyOf(basename(copy.filePath));
      const original = possible ? [...this.pages.values()].find((record) => record.filePath === join(dirname(copy.filePath), possible.originalName)) : undefined;
      if (possible && original) return { copy, original, name: { tool: "syncthing", originalName: possible.originalName } };
    }
    throw badRequest("Not a conflict copy");
  }

  /** D22 for a resolve: the file must be as Compare saw it. */
  private async assertUnchanged(record: PageRecord, expected: string | undefined): Promise<void> {
    if (typeof expected !== "string") throw badRequest("expected versions are required");
    const info = await stat(record.filePath).catch(() => null);
    const mtimeChanged = await this.changedOnDiskSince(record, info);
    if (mtimeChanged || !versionMatches(record, expected, undefined)) {
      throw conflict("This changed while you were comparing. Check again.");
    }
  }

  private metaFor(id: PageId, options: { withCopies?: boolean } = { withCopies: true }): PageMeta {
    const meta = this.pageMetas(options).find((item) => item.id === id);
    if (!meta) throw notFound("Page not found");
    return meta;
  }

  private async historyOrphansNow(): Promise<HistoryOrphan[]> {
    const live = new Set([...this.pages.keys()].map(pageKey));
    const trashed = new Set<string>();
    for (const entry of await this.trashEntries().catch(() => [] as TrashEntry[])) {
      for (const id of entry.deleted) trashed.add(pageKey(id));
    }
    const out: HistoryOrphan[] = [];
    for (const key of await historyKeys(this.root)) {
      if (live.has(key) || trashed.has(key)) continue;
      const dir = join(this.root, HISTORY_DIR, key);
      const { entries } = await readHistory(dir);
      // #fw5rrgsd: a key may hold only ink versions (an outside delete's drawings kept by dropInk).
      const inkEntries = (await readHistory(join(dir, INK_HISTORY_SUBDIR))).entries;
      const newestPage = entries[entries.length - 1];
      const newestInk = inkEntries[inkEntries.length - 1];
      if (!newestPage && !newestInk) continue;
      const newest = newestPage && (!newestInk || newestPage.at >= newestInk.at) ? newestPage : newestInk!;
      // The directory's name is the page's last id (renames move it), even when no version was saved since.
      const lastId = keyToId(key);
      out.push({ key, lastId, title: titleFromId(lastId).replace(/\.canvas$/i, ""), lastAt: newest.at, versions: entries.length + inkEntries.length, newest: newest.file });
    }
    return out.sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
  }

  /** The page or board whose history is asked for (no `.base`, no folder, D41). */
  private historyRecord(id: PageId): PageRecord {
    const resolved = this.resolveId(id);
    const record = this.require(resolved);
    if (!hasHistory(record.kind)) throw notFound("Only pages, boards and database views have history");
    return record;
  }

  /** `file` must be an index entry's exact file name: never a path. */
  private async historyEntry(record: PageRecord, file: string): Promise<HistoryEntry> {
    const { entries } = await readHistory(historyDir(this.root, record.id));
    const entry = typeof file === "string" ? entries.find((item) => item.file === file) : undefined;
    if (!entry) throw notFound("No such version");
    return entry;
  }

  private async versionBytes(record: PageRecord, entry: HistoryEntry): Promise<Buffer> {
    try {
      return await readFile(join(historyDir(this.root, record.id), entry.file));
    } catch {
      throw notFound("No such version");
    }
  }

  /** #fw5rrgsd: how many strokes an ink version holds (undefined when unreadable). */
  private async inkStrokeCount(id: PageId, entry: HistoryEntry): Promise<number | undefined> {
    try {
      const parsed = JSON.parse(await readFile(join(inkHistoryDir(this.root, id), entry.file), "utf8")) as { strokes?: unknown };
      return Array.isArray(parsed.strokes) ? parsed.strokes.length : undefined;
    } catch {
      return undefined;
    }
  }

  private historyItem(entry: HistoryEntry, record: PageRecord): HistoryItem {
    const strip = (id: string) => titleFromId(id).replace(/\.canvas$/i, "");
    const title = entry.id && strip(entry.id) !== strip(record.id) ? strip(entry.id) : undefined;
    const then = entry.id ? (parentOf(entry.id) ?? "") : undefined;
    const folder = then !== undefined && then !== (parentOf(record.id) ?? "") ? then : undefined;
    return {
      file: entry.file,
      at: entry.at,
      source: entry.source,
      ...(entry.reason ? { reason: entry.reason } : {}),
      ...(entry.client ? { client: entry.client } : {}),
      ...(entry.tool ? { tool: entry.tool } : {}),
      bytes: entry.bytes,
      sha256: entry.sha256,
      version: entry.version,
      pinned: entry.pinned === true,
      ...(entry.restoredFrom ? { restoredFrom: entry.restoredFrom } : {}),
      ...(entry.undid ? { undid: entry.undid } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(folder !== undefined ? { folder } : {}),
    };
  }

  /** The page or board a file belongs to (pages and `.canvas` only: no `.base`, D41). */
  private historyRecordFor(filePath: string): PageRecord | undefined {
    for (const record of this.pages.values()) {
      if (record.filePath === filePath) return hasHistory(record.kind) ? record : undefined;
    }
    return undefined;
  }

  /**
   * The pre-write rule (§3): the bytes on disk go into history before a write
   * replaces them, unless they're the newest entry already, or an app edit
   * less than 5 min after the previous app version (coalescing). History
   * never blocks a save: a failure is logged and the save goes on.
   */
  private async versionBeforeWrite(filePath: string, raw: string | Buffer | null): Promise<void> {
    if (raw === null) return;
    const record = this.historyRecordFor(filePath);
    if (!record) return;
    const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
    const reason = this.historyReason ?? "edit";
    try {
      if (this.historySource === "app" && reason === "edit") {
        const newest = await newestVersion(this.root, record.id);
        if (newest && newest.source === "app" && Date.now() - Date.parse(newest.at) < HISTORY_COALESCE_MS && newest.sha256 !== sha256(bytes)) {
          this.armSession(record.id);
          return;
        }
      }
      await saveVersion(this.root, {
        id: record.id,
        ext: historyExt(record.kind),
        bytes,
        version: record.updated,
        source: this.historySource,
        reason,
      });
    } catch (error) {
      console.warn(`[gumply] history for ${record.id} not saved:`, error);
    }
    if (this.historySource === "app") this.armSession(record.id);
  }

  /** The editing session ends 10 min after the last app save: its result becomes a version. */
  private armSession(id: PageId): void {
    const previous = this.sessionTimers.get(id);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.sessionTimers.delete(id);
      void this.checkpoint(id).catch(() => undefined);
    }, HISTORY_SESSION_MS);
    timer.unref?.();
    this.sessionTimers.set(id, timer);
  }

  /**
   * End a page's editing session now (the page was closed, the app quits):
   * its current bytes become a version unless they're the newest already.
   */
  checkpoint(id: PageId): Promise<boolean> {
    return this.enqueue(async () => {
      let resolved: PageId;
      try {
        resolved = this.resolveId(id);
      } catch {
        return false;
      }
      // Only a page edited in this session: merely viewing a page never starts its history.
      const timer = this.sessionTimers.get(resolved);
      if (!timer) return false;
      clearTimeout(timer);
      this.sessionTimers.delete(resolved);
      let record: PageRecord | undefined;
      record = this.pages.get(resolved);
      if (!record || !hasHistory(record.kind)) return false;
      // What Gumply wrote (the file may already hold an outside change the watcher hasn't seen yet).
      if (this.sessionBytes.has(resolved)) return this.saveSessionBytes(resolved);
      return this.snapshotRecord(record, "app", "session");
    });
  }

  /** End every open editing session (shutdown). */
  async flushHistory(): Promise<void> {
    for (const id of [...this.sessionTimers.keys()]) await this.checkpoint(id).catch(() => undefined);
    if (this.pruneTimer) clearTimeout(this.pruneTimer);
    this.pruneTimer = null;
  }

  /** The record's file as it is now, as a version (deduplicated). True when one was written. */
  private async snapshotRecord(record: PageRecord, source: HistorySource, reason?: HistoryReason): Promise<boolean> {
    if (!hasHistory(record.kind)) return false;
    const bytes = await readFile(record.filePath).catch(() => null);
    if (!bytes) return false;
    try {
      const before = await newestVersion(this.root, record.id);
      const entry = await saveVersion(this.root, {
        id: record.id,
        ext: historyExt(record.kind),
        bytes,
        version: record.updated,
        source,
        ...(reason ? { reason } : {}),
      });
      return entry.file !== before?.file;
    } catch (error) {
      console.warn(`[gumply] history for ${record.id} not saved:`, error);
      return false;
    }
  }

  /**
   * A file changed outside Gumply: its new bytes become an `external`
   * version, at most one per 5 min. When an AI app (MCP, its own process)
   * saved a version of this page in the last 30 s, the change is its.
   */
  private async versionFromOutside(record: PageRecord): Promise<void> {
    if (!hasHistory(record.kind)) return;
    if (this.historySource !== "app") return;
    // #yikrbg7h: the user's last save first, then what the other program wrote.
    await this.saveSessionBytes(record.id);
    try {
      const newest = await newestVersion(this.root, record.id);
      const age = newest ? Date.now() - Date.parse(newest.at) : Infinity;
      if (newest?.source === "mcp" && age < 30_000) {
        await this.snapshotRecord(record, "mcp", "edit");
        return;
      }
      if (newest?.source === "external" && age < HISTORY_COALESCE_MS) return;
      await this.snapshotRecord(record, "external");
    } catch (error) {
      console.warn(`[gumply] history for ${record.id} not saved:`, error);
    }
  }

  /**
   * Keep the bytes a Gumply write just put in a page or board file (#yikrbg7h).
   * Past the cap, the pages written longest ago are saved as `session`
   * versions early and dropped from memory.
   */
  private async rememberWrite(filePath: string, text: string): Promise<void> {
    if (this.historySource !== "app") return;
    const path = relative(this.root, filePath).split(sep).join("/");
    if (!/\.(md|canvas|base)$/i.test(path)) return;
    const id = this.historyRecordFor(filePath)?.id ?? path.replace(/\.md$/i, "");
    this.forgetSessionBytes(id);
    const bytes = Buffer.from(text, "utf8");
    // Re-inserted, so the Map's order is "written longest ago" first.
    this.sessionBytes.set(id, bytes);
    this.sessionBytesTotal += bytes.length;
    for (const oldest of [...this.sessionBytes.keys()]) {
      if (this.sessionBytesTotal <= this.sessionBytesCap || oldest === id) break;
      await this.saveSessionBytes(oldest);
    }
  }

  private forgetSessionBytes(id: PageId): Buffer | undefined {
    const bytes = this.sessionBytes.get(id);
    if (bytes) {
      this.sessionBytes.delete(id);
      this.sessionBytesTotal -= bytes.length;
    }
    return bytes;
  }

  /**
   * The last bytes Gumply wrote to `id`, as an `app` / `session` version
   * (deduplicated), ending its editing session. True when a version was written.
   */
  private async saveSessionBytes(id: PageId): Promise<boolean> {
    const bytes = this.forgetSessionBytes(id);
    if (!bytes) return false;
    const timer = this.sessionTimers.get(id);
    if (timer) clearTimeout(timer);
    this.sessionTimers.delete(id);
    try {
      const before = await newestVersion(this.root, id);
      const entry = await saveVersion(this.root, {
        id,
        ext: /\.canvas$/i.test(id) ? "canvas" : /\.base$/i.test(id) ? "base" : "md",
        bytes,
        version: this.pages.get(id)?.updated ?? new Date().toISOString(),
        source: "app",
        reason: "session",
      });
      return entry.file !== before?.file;
    } catch (error) {
      console.warn(`[gumply] history for ${id} not saved:`, error);
      return false;
    }
  }

  /** A new page or board file: an older history under its id (a deleted page's) is set aside. */
  private async freshHistory(filePath: string): Promise<void> {
    const path = relative(this.root, filePath).split(sep).join("/");
    if (!/\.(md|canvas|base)$/i.test(path)) return;
    // A new page at an old path must not inherit ink left by an outside delete.
    // Only `.md` has ink: a board or base of the same name must not drop it.
    if (/\.md$/i.test(path)) {
      await dropInk(this.root, path.slice(0, -3)).catch((error) => console.warn(`[gumply] stale ink at ${path} not dropped:`, error));
    }
    try {
      await setAsideHistory(this.root, path.replace(/\.md$/i, ""));
    } catch (error) {
      console.warn(`[gumply] history at ${path} not set aside:`, error);
    }
  }

  /** A page moved (D20): its history directory follows it. */
  private async followHistory(from: PageId, to: PageId): Promise<void> {
    // An open editing session follows the page too.
    const timer = this.sessionTimers.get(from);
    if (timer) {
      this.sessionTimers.delete(from);
      this.sessionTimers.set(to, timer);
    }
    const written = this.forgetSessionBytes(from);
    if (written) {
      this.sessionBytes.set(to, written);
      this.sessionBytesTotal += written.length;
    }
    // plan/page-ink: a page's ink is keyed by its path, so it must follow a rename or move too.
    try {
      await moveInk(this.root, from, to);
    } catch (error) {
      console.warn(`[gumply] ink of ${from} didn't follow it to ${to}:`, error);
    }
    const event = parentOf(from) === parentOf(to) ? "rename" : "move";
    try {
      await moveHistory(this.root, from, to, event, new Date(), this.noteMove);
    } catch (error) {
      console.warn(`[gumply] history of ${from} didn't follow it to ${to}:`, error);
    }
  }

  /** #h6pzsd34: note a rename or move for `GET /api/moves` (the graph pins follow it). */
  private readonly noteMove = (move: HistoryMove): void => {
    this.movesFeed.note(move.from, move.id, move.at);
  };

  /** #h6pzsd34: the moves a client with this cursor hasn't seen. */
  movesSnapshot(query: { since?: number | undefined; epoch?: string | undefined } = {}): MovesFeedResponse {
    return this.movesFeed.snapshot(query);
  }

  /** The daily vault-wide prune (§2.4–2.5), a minute after start and then every day. */
  private schedulePrune(delay = 60_000): void {
    if (this.historySource !== "app" || this.pruneTimer) return;
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = null;
      void this.enqueue(async () => {
        await pruneVault(this.root, { budget: budgetFor(await this.vaultBytes()) });
      }).catch(() => undefined);
      this.schedulePrune(86_400_000);
    }, delay);
    this.pruneTimer.unref?.();
  }

  /** The vault's own size: every page and board file (for the history budget). */
  private async vaultBytes(): Promise<number> {
    let total = 0;
    for (const record of this.pages.values()) total += (await stat(record.filePath).catch(() => null))?.size ?? 0;
    return total;
  }

  private async backupConflict(record: PageRecord, options: { visible?: boolean } = {}): Promise<string | undefined> {
    let raw: Buffer;
    try {
      // The exact bytes on disk (#reynggre): no UTF-8 round trip.
      raw = await readFile(record.filePath);
    } catch {
      return undefined;
    }
    const now = Date.now();
    // Keep the local hidden backup as today's safety net.
    const dir = join(this.root, ".gumply", "conflicts");
    await mkdir(dir, { recursive: true });
    let file = join(dir, conflictBackupName(record.id, record.kind, now));
    for (let attempt = 2; ; attempt++) {
      try {
        await writeFile(file, raw, { flag: "wx" });
        break;
      } catch (error) {
        // Two backups of one page in the same millisecond: the next number.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 50) throw error;
        file = join(dir, conflictBackupName(record.id, record.kind, now).replace(/(\.[a-z]+)$/, `-${attempt}$1`));
      }
    }
    // §3: the other side of a conflict is a version too (pages and boards).
    await this.snapshotRecord(record, "external", "conflict");
    const hiddenPath = relative(this.root, file).split(sep).join("/");
    console.warn(`[gumply] conflict backup for ${record.id}: ${file}`);
    // #9gq4f5u7: only a real Keep-mine (force save) writes a visible sibling copy. A repaired
    // board's first save uses this same backup for the hidden repair backup and must stay hidden-only.
    if (!options.visible) return hiddenPath;

    // #9gq4f5u7: in a synced vault the other device's version must be visible and sync. Add a
    // normal synced conflict copy beside the page (no device token), keeping the hidden backup above.
    let visible: string;
    try {
      visible = await this.writeSyncedConflictCopy(record, raw, now);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code ?? (error instanceof Error ? error.name : "Error");
      console.warn(`[gumply] conflict_copy_keep_failed:${code}`);
      throw new VaultError(422, "conflict_copy_keep_failed", "conflict-copy-kept-failed");
    }
    return visible;
  }

  /**
   * #9gq4f5u7: write the overwritten disk bytes as an ordinary synced conflict copy beside the
   * original page/board/base (shared `conflictCopyName` format). It is a normal vault item, so the
   * next sync round uploads it; no overwrite of an existing file (exclusive atomic create).
   */
  private async writeSyncedConflictCopy(record: PageRecord, raw: Buffer, now: number): Promise<string> {
    const relFile = relative(this.root, record.filePath).split(sep).join("/");
    const folder = dirname(record.filePath);
    await mkdir(folder, { recursive: true });
    const taken = await readdir(folder).catch(() => [] as string[]);
    const stamp = new Date(now);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const relCopy = conflictCopyName(relFile, "", stamp, taken);
      const absCopy = join(this.root, relCopy);
      this.markOwnWrite(absCopy);
      this.markSyncWrite(absCopy);
      try {
        await writeAtomic(absCopy, raw, { exclusive: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          taken.push(basename(relCopy));
          continue;
        }
        throw error;
      }
      const stats = await stat(absCopy);
      const wrote = this.noteBytes(absCopy, stats.mtimeMs, raw, true);
      await this.settleSyncWrite(absCopy, wrote);
      // Do not re-scan inside the caller's save: replacing page records mid-save would make the
      // save's own record stale. Queue the copy for the next watcher rescan instead.
      if (this.watching) {
        this.pendingPaths.add(absCopy);
        this.scheduleRescan();
      }
      return relCopy;
    }
    throw Object.assign(new Error("conflict copy name exhausted"), { code: "EEXIST" });
  }

  private async writePage(
    filePath: string,
    frontmatter: Frontmatter,
    content: string,
    changes?: readonly string[],
    /** Title the file name gives (after any rename); enables plain-note mode. */
    implicitTitle?: string,
    /** v0.7 C: a new file's byte template (a rendered page template). */
    seed?: string,
    /** v1.12: a properties patch (values, changed keys, renames). */
    properties?: { values: Record<string, unknown>; changed: string[]; renames: Array<{ from: string; to: string }> },
    /** #3c86ify2: the existing frontmatter YAML with rewritten link values (used as the template's YAML). */
    frontmatterYaml?: string,
    /** #gnfwib93: the batch that syncs the folder (see `AtomicWriteOptions.folders`). */
    folders?: FolderSyncs,
  ): Promise<{ mtimeMs: number; frontmatter: boolean; titleKey: boolean; text: string }> {
    await assertWritable(filePath);
    await mkdir(dirname(filePath), { recursive: true });
    // Use the current file as the byte template so unknown frontmatter keys,
    // comments, key order, flow style, CRLF and the trailing newline survive
    // (#tterskg4). Only the keys in `changes` are touched.
    let template = null;
    // The file is already on disk (not a new page, not a template's seed).
    let existing = false;
    // The bytes this write replaces: they go into history first (§3).
    let previous: Buffer | null = null;
    try {
      previous = await readFile(filePath);
      template = parseNoteTemplate(previous.toString("utf8"));
      existing = true;
    } catch {
      // New file: write canonical frontmatter, or keep a template's layout.
      if (seed !== undefined) template = parseNoteTemplate(seed);
    }
    if (frontmatterYaml !== undefined && template !== null && template.yaml !== null) template = { ...template, yaml: frontmatterYaml };
    // A note without frontmatter (the Obsidian default) stays without it
    // unless it now needs a key: an icon, tags, or a title the file name
    // can't express.
    let plain = false;
    if (template !== null && template.yaml === null && implicitTitle !== undefined) {
      const tags = Array.isArray(frontmatter.tags) ? frontmatter.tags : [];
      plain = !frontmatter.icon && tags.length === 0 && frontmatter.title === implicitTitle;
    }
    // v1.12: a property edit on a note whose frontmatter has none of Gumply's
    // header keys (an Obsidian note, or a plain one getting its first
    // property) writes only the property lines: no title/created/updated are
    // added, and removing the last property removes the block again.
    const headerKeys = new Set(["title", "icon", "created", "updated"]);
    const bare =
      properties !== undefined &&
      template !== null &&
      implicitTitle !== undefined &&
      !frontmatterKeys(template.yaml).some((key) => headerKeys.has(key)) &&
      !frontmatter.icon &&
      frontmatter.title === implicitTitle;
    let text: string;
    // Whether the file now carries Gumply's version in `updated:` (else the
    // version is the file time, D22/v1.8).
    let versionKey = false;
    let titleWritten = false;
    if (bare) {
      const keys = new Set(properties.changed);
      if ((changes ?? []).includes("tags")) keys.add("tags");
      // Only the keys this edit touches (a new block holds just them).
      const values: Frontmatter = {};
      for (const key of keys) if (frontmatter[key] !== undefined && frontmatter[key] !== null) values[key] = frontmatter[key];
      text = serializeNoteLike(template, values, content, [...keys], properties.renames);
      plain = true; // no `updated:` key: the version is the file time
    } else if (plain) {
      text = serializeNoteLike(template, {}, content, []);
    } else {
      // Only the header keys a caller manages are filtered; property writes
      // (a user's or a template's `created:`) are written as asked.
      let managed = [...(changes ?? [])];
      const asked = properties?.changed ?? [];
      if (existing && template !== null && template.yaml !== null) {
        // #vi74zw3s: Gumply's header keys are never added to an existing note
        // that lacks them (an Obsidian note with `status:`/`tags:`): a body
        // save, a link rewrite or a tag rename changes only what it changes.
        // `title:` is written when the file has it, or when the title is
        // something the file name can't hold.
        const present = new Set(frontmatterKeys(template.yaml));
        managed = managed.filter((key) => {
          if (key === "updated" || key === "created") return present.has(key);
          if (key === "title") {
            return present.has("title") || implicitTitle === undefined || frontmatter.title !== implicitTitle;
          }
          return true;
        });
        versionKey = managed.includes("updated") || asked.includes("updated");
        titleWritten = managed.includes("title") || asked.includes("title");
      } else if (template !== null && template.yaml !== null) {
        // A new page from a template: its keys plus Gumply's, as asked.
        versionKey = managed.includes("updated") || asked.includes("updated");
        titleWritten = managed.includes("title") || asked.includes("title");
      } else {
        // A new file or a new block: canonical frontmatter with every key given.
        versionKey = frontmatter.updated !== undefined && frontmatter.updated !== null;
        titleWritten = true;
      }
      text = serializeNoteLike(template, frontmatter, content, [...managed, ...asked], properties?.renames ?? []);
    }
    let written!: import("node:fs").Stats;
    await writeAtomic(filePath, text, {
      beforeRename: async (temporary) => {
        // Stat the temp before the rename: the path's stat after it could be
        // another program's file (see statAfterRename, #a76d3php).
        written = await stat(temporary);
        if (previous !== null && !previous.equals(Buffer.from(text, "utf8"))) await this.versionBeforeWrite(filePath, previous);
        if (previous === null) await this.freshHistory(filePath);
        this.markOwnWrite(filePath);
      },
      folders,
    });
    await this.rememberWrite(filePath, text);
    const { mtimeMs } = await statAfterRename(filePath, written, text);
    this.noteBytes(filePath, mtimeMs, text, true);
    return {
      mtimeMs,
      // True when the version is the `updated:` just written; otherwise the
      // caller uses the file time (`mtimeVersion`), as for plain notes.
      frontmatter: !plain && versionKey,
      // A new block always has `title:`; an edited one only if it was written.
      titleKey: !plain && titleWritten,
      text,
    };
  }

  /**
   * Every page and board file under `dir`. With `directories`, also records
   * each directory walked (vault path → non-page files directly in it), so
   * D33 folders come from the same single walk.
   */
  private async scan(dir: string, directories?: DirectoryScan, others?: string[], unreadable?: string[]): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
      this.unreadableLogged.delete(dir);
    } catch (error) {
      // #g95wkd9y: a folder removed or renamed while the walk was under way (a
      // git checkout, a sync tool) holds nothing now; the next rescan sees where
      // it went. The vault itself missing is a real error.
      if (dir !== this.root && isGoneError(error)) return [];
      // #35q6kt6e: a folder that can't be listed now (permissions, a lock) is
      // out of reach, not empty: the caller keeps what it had, and so do the
      // plain folders under it; the rest of the walk goes on. Logged once.
      if (dir !== this.root && isPerFileError(error)) {
        if (!this.unreadableLogged.has(dir)) {
          this.unreadableLogged.add(dir);
          console.warn(`[gumply] can't list ${relative(this.root, dir)}/ (${(error as NodeJS.ErrnoException).code}); keeping what was there and reading the rest`);
        }
        unreadable?.push(dir);
        if (directories) {
          const key = relative(this.root, dir).split(sep).join("/");
          for (const folder of this.folders.values()) {
            if (folder.id === key || folder.id.startsWith(`${key}/`)) directories.set(folder.id, 0);
          }
        }
        return [];
      }
      throw error;
    }
    const files: string[] = [];
    let otherFiles = 0;

    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      // Attachments are files, never pages (D18). Skip the root attachments dir.
      if (dir === this.root && entry.name === "attachments") continue;
      if (entry.isSymbolicLink()) continue;

      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) files.push(...(await this.scan(absolute, directories, others, unreadable)));
      else if (entry.isFile() && ITEM_FILE.test(entry.name)) files.push(absolute);
      else if (entry.isFile()) {
        otherFiles += 1;
        // The name from the dirent only: no stat (a scan runs after every save).
        others?.push(relative(this.root, absolute).split(sep).join("/"));
      }
    }

    if (directories && dir !== this.root) {
      directories.set(relative(this.root, dir).split(sep).join("/"), otherFiles);
    }
    return files;
  }

  private async freeId(baseId: string, kind: PageKind = "page"): Promise<PageId> {
    // D33: a new page never takes a plain folder's name (that would turn the
    // folder into the page's sub-page folder).
    const taken = new Set([...this.pages.keys(), ...this.folders.keys()].map(collisionKey));
    return this.freeTarget(baseId, false, taken, kind);
  }

  private async freeTrashId(): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = randomUUID();
      if (!(await pathExists(join(this.root, ".trash", candidate)))) return candidate;
    }
    throw new Error("Could not allocate a trash id");
  }

  private subtreeIds(id: PageId): PageId[] {
    const ids = [...this.pages.keys()].filter(
      (key) => key === id || key.startsWith(`${id}/`),
    );
    return ids.sort((a, b) => {
      if (a === id) return -1;
      if (b === id) return 1;
      return a.localeCompare(b);
    });
  }

  /**
   * Direct children (pages, boards, folders) of every parent, in one pass.
   * #g95wkd9y: anything that builds many metas uses this, not
   * `directChildCount` per item (which walks the vault each time).
   */
  private childCounts(): Map<PageId, number> {
    const counts = new Map<PageId, number>();
    const count = (parentId: PageId | null) => {
      if (parentId) counts.set(parentId, (counts.get(parentId) ?? 0) + 1);
    };
    for (const record of this.pages.values()) count(record.parentId);
    for (const folder of this.folders.values()) count(folder.parentId);
    return counts;
  }

  /** One item's direct children; for many items use `childCounts`. */
  private directChildCount(id: PageId): number {
    let count = 0;
    for (const record of this.pages.values()) {
      if (record.parentId === id) count += 1;
    }
    for (const folder of this.folders.values()) {
      if (folder.parentId === id) count += 1;
    }
    return count;
  }

  /** A parent for a new or moved item: a page (its sub-page folder) or a plain folder (D33). */
  private requireParent(id: PageId): void {
    if (this.folders.has(id)) return;
    const kind = this.require(id).kind;
    if (kind === "base") throw badRequest("Database views can't have sub-pages");
    if (kind !== "page") throw badRequest("Whiteboards can't have sub-pages");
  }

  private filePathFor(id: PageId): string {
    if (!isValidPageId(id)) throw badRequest("Invalid page id");
    // Boards keep their extension in the id (v1.7); pages add `.md`.
    const absolute = resolve(this.root, keepsExtension(id) ? id : `${id}.md`);
    if (!absolute.startsWith(`${this.root}${sep}`)) {
      throw badRequest("Page id escapes the vault");
    }
    return absolute;
  }

  /** A page, board or base file already at `stem` (any of the three extensions). */
  private async itemFileExists(stem: PageId): Promise<boolean> {
    for (const extension of ["", BOARD_EXTENSION, BASE_EXTENSION]) {
      if (await pathExists(this.filePathFor(`${stem}${extension}`))) return true;
    }
    return false;
  }

  private requireBoard(id: PageId): PageRecord {
    const record = this.require(id);
    if (record.kind !== "whiteboard" || !record.board) throw notFound(`Whiteboard not found: ${id}`);
    return record;
  }

  private require(id: PageId): PageRecord {
    if (typeof id !== "string" || !isValidPageId(id)) throw badRequest("Invalid page id");
    const record = this.pages.get(id);
    if (!record) throw notFound(`Page not found: ${id}`);
    return record;
  }

  private enqueue<T>(task: () => Promise<T>, options: { rescan?: boolean } = {}): Promise<T> {
    if (!options.rescan) this.pendingWrites += 1;
    const done = () => {
      if (!options.rescan) this.pendingWrites -= 1;
    };
    const result = this.writeQueue.then(task, task);
    this.writeQueue = result.then(done, done);
    return result;
  }
}
