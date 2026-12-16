import { flushSync } from "react-dom";
import {
  backgroundValue,
  convertPropertyValue,
  formatWikilink,
  pageLook,
  resolveWikilink,
  withRowsShown,
  type Backlink,
  type BoardDocument,
  type GalleryItem,
  type Page,
  type PageBackground,
  type PageId,
  type PageMeta,
  type PropertiesPatch,
  type PropertyType,
  type TrashItem,
  type DailyNoteSettings,
  type DeleteSource,
} from "@gumply/core";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { workerTransportEnabled } from "./api/worker-transport.js";
import { api, ApiRequestError, consumeNewVaultPage, fileUrl, getConflictFileCount, isVaultSyncing, onLinksNotRewritten, renamedTargetFor, takeUnreachableSeen, type BaseDocument } from "./api/client.js";
// Only the board's shell: the editor (React Flow) is code-split inside it.
import { BoardView, type BoardViewControls } from "./board/BoardView.js";
import { BacklinksPanel } from "./components/BacklinksPanel.js";
import { ConfirmDialog } from "./components/ConfirmDialog.js";
import { ImageViewer } from "./components/ImageViewer.js";
import { fileNameFromSrc, galleryViewerImages, isImagePath, pageViewerImageIndex, pageViewerImages, sameImageSrc, type ViewerImage } from "./lib/image-viewer.js";
import { DeleteDialog } from "./components/DeleteDialog.js";
import { PropertiesBlock } from "./components/PropertiesBlock.js";
import { backgroundStyle, PageCover } from "./components/PageCover.js";
import { backgroundClass } from "./lib/page-background.js";
import { FolderView } from "./components/FolderView.js";
import { TemplatePicker } from "./components/TemplatePicker.js";
import type { PageTemplateRequest } from "./editor/page-template.js";
import { dailyNeighbours, todayDay } from "./lib/daily.js";
import { copyInkForDuplicates } from "./lib/duplicate-ink.js";
import { TrashedPageView } from "./components/TrashedPageView.js";
import { TrashView } from "./components/TrashView.js";
import { Editor, type EditorControls } from "./components/Editor.js";
import { PageHeader } from "./components/PageHeader.js";
import { WebsitePageView } from "./components/WebsitePageView.js";
import { WebEmbedUrlDialog } from "./components/WebEmbedUrlDialog.js";
import { moveWebPageMode, useWebPageMode, webPageAddress } from "./lib/web-page.js";
import { Icon, type IconName } from "./components/Icon.js";
import { QuickSwitcher } from "./components/QuickSwitcher.js";
import { framesOutline } from "./outline/headings.js";
import { OutlinePane, type OutlineSource } from "./outline/OutlinePane.js";
import { readRightPanel, RightPanel, writeRightPanel, type RightPanelTab } from "./outline/RightPanel.js";
import { SaveStatus } from "./components/SaveStatus.js";
import { Sidebar, type SidebarFocusTarget } from "./components/Sidebar.js";
import { ThemeToggle } from "./components/ThemeToggle.js";
import { SettingsMenu } from "./components/SettingsMenu.js";
import { VaultSwitcher } from "./components/VaultSwitcher.js";
import { UndoToast } from "./components/UndoToast.js";
import type { SaveState } from "./editor/autosave.js";
// Graph and dialogs load on demand (#evh35bn7).
import { GalleryView, GraphView, LocalGraphPanel, MoveDialog, ShortcutsDialog, TemplateGallery, preloadWhenIdle } from "./lazy-parts.js";
// Only the small colour helpers (core and i18n): the graph itself stays lazy.
import { firstTagCounts, firstTagCountsKey, tagColorSlotsFromCounts } from "./graph/graph-model.js";
import type { BoardTemplateId } from "./board/templates.js";
import { idFromVaultPath, isBoard, isBoardId, newBoardTitle, vaultPathOf } from "./lib/boards.js";
import { isBase, isBaseId, newBaseTitle } from "./lib/bases.js";
import { BaseView, type BaseViewControls } from "./bases/BaseView.js";
import { databaseDeleteAsk, deleteSubPageCount, focusAfterDelete, folderContents, folderDeleteBody } from "./lib/delete.js";
import { chooseLandingPage } from "./lib/first-run.js";
import { errorMessage, isNotFound, serverDownMessage } from "./lib/errors.js";
import { freshRetrySchedule, takeRetry } from "./lib/save-retry.js";
import { moveToastMessage } from "./lib/move.js";
import { openPageNeedsReload, reloadDecision, type ReloadKind } from "./lib/rename.js";
import { OwnSaves } from "./lib/own-saves.js";
import { flushAllSaves, installUnloadGuards } from "./lib/pending-saves.js";
import { TagRenameDialog } from "./components/TagRenameDialog.js";
import { SHOW_TAGS_EVENT, type TagRenameRequest } from "./components/TagsPane.js";
import {
  CONFLICTS_HASH,
  GALLERY_HASH,
  GRAPH_HASH,
  imageFromHash,
  isConflictsHash,
  isGalleryHash,
  isGraphHash,
  pageHash,
  pageIdFromHash,
  trashHash,
  trashRouteFromHash,
  type TrashRoute,
} from "./lib/routing.js";
import { deleteForeverBody, emptyTrashBody, restoredId, restoredMessage, trashTitle, trashedCount } from "./lib/trash.js";
import { currentModifierLabel, isTypingTarget, layoutKey } from "./lib/shortcuts.js";
import {
  availableCommands,
  BOARD_TOOLS,
  isStaticCommandId,
  LEGACY_DESKTOP_IDS,
  type BoardToolId,
  type CommandContext,
  type CommandHandlers,
} from "./lib/commands.js";
import { SLASH_ITEMS } from "./editor/slash-items.js";
import { TURN_INTO, type TurnIntoKind } from "./editor/block-editing.js";
import { chooseTheme } from "./lib/theme.js";
import { userGuideUrl } from "./lib/user-guide.js";
import { vaultName, windowTitle } from "./lib/title.js";
import { startupVaultPath } from "./lib/ui-state.js";
import { buildPageTree, isSelfOrDescendant, pageTrail } from "./lib/tree.js";
import { currentLanguage, t, useT } from "./i18n/index.js";
import { ExportDialog } from "./components/ExportDialog.js";
import { openInNewWindow, setDesktopApp } from "./lib/desktop-app.js";
import { focusMainRegion, isFocusReturnTarget } from "./lib/focus-fallback.js";
import { HistoryDialog } from "./components/HistoryDialog.js";
import { rememberedLivePageState } from "./editor/live/live-presence-core.js";
import { pageReloadAllowed } from "./lib/live-reload.js";
import { liveReopenNeedsReload, samePageBody } from "./lib/live-reopen-refresh.js";
import { ConflictBanner, ConflictCopyBanner } from "./components/ConflictBanner.js";
import { ConflictCompareDialog, type CompareTarget } from "./components/ConflictCompareDialog.js";
import { ConflictsView, fileNameOf } from "./components/ConflictsView.js";
import { resolvedToast } from "./lib/conflicts.js";
import { choosePageFont, choosePageWidth, followPageInStorage, loadLastPage, loadStartupMode, loadStartupPage, saveLastPage, saveStartupMode, saveStartupPage, startupTarget, takeLandingPageRequest, takeLandingQueryRequest } from "./lib/page-appearance.js";
import { PagePickerDialog } from "./components/PagePickerDialog.js";
import { LazyBoardPreview } from "./board/index.js";
import type { ConflictCopy, ConflictKeep, PossibleCopy } from "@gumply/core";
import { HistorySettingsDialog } from "./components/HistorySettingsDialog.js";
import { pageLeaveTracker } from "./lib/page-leave.js";
import { McpSettingsDialog } from "./components/McpSettingsDialog.js";
import { UpdateNotice, updateNoticeKey } from "./components/UpdateNotice.js";
import { UpdatesDialog, useDesktopUpdates } from "./components/UpdatesDialog.js";
import { SyncDialog, useDesktopSync } from "./components/SyncDialog.js";
import { liveCompareTarget } from "./editor/live/live-compare.js";
import { DeviceLinkDialog } from "./components/DeviceLinkDialog.js";
import { isLinkState, openLinkRequest, type LinkState } from "./lib/link-request.js";
import { BrowserAccountDialog } from "./components/BrowserAccountDialog.js";
import { SyncBrake } from "./components/SyncBrake.js";
import { SyncHeldBack } from "./components/SyncHeldBack.js";
import { SyncAccountButton } from "./components/SyncAccountButton.js";
import { SyncStatus } from "./components/SyncStatus.js";
import { VaultSettings } from "./components/VaultSettings.js";
import { useDeviceRemoved } from "./lib/use-device-removed.js";
import { clearVaultSettingsRequest, vaultSettingsRequested } from "./lib/vault-settings-request.js";
import { SyncToasts } from "./components/SyncToasts.js";
import { VaultRail } from "./components/VaultRail.js";
import { vaultRailBridge, vaultRailCommand, type VaultRailEntry } from "./lib/vault-rail.js";
import { syncBridge } from "./lib/sync-bridge.js";
import { NotionImportDialog } from "./components/NotionImportDialog.js";

type ListStatus = "loading" | "ready" | "error";
/** `unreachable` (#2xx3uae4): the page couldn't be fetched (the local server is down); it loads again once the server answers. `error` is only a real 404. */
type PageStatus = "idle" | "loading" | "ready" | "error" | "unreachable";

interface PendingDelete {
  page: PageMeta;
  subPages: number;
  /** D33: a folder's own confirm line ("Its 3 pages and 2 other files …"). */
  body?: string;
  /** #7prbquxu phase 4: a database with its own rows folder, and how many rows it holds. */
  rows?: number;
  /** …and other files (images, PDFs…) in that folder (note b: they never go to the Trash without asking). */
  otherFiles?: number;
  /** #2cj8pk4g: who asked, for the vault's local delete log. */
  source?: DeleteSource;
}

interface ToastState {
  message: string;
  /** What happened: deleting shows a bin, moving an arrow, notices an "i". */
  icon?: IconName;
  undo?: () => Promise<void>;
  /** The undo button's label when it does something else ("History"). */
  actionLabel?: string;
}

/** v0.9 F: today's note opens at most once per launch, however often the vault list reloads. */
let startupDailyDone = false;

/** D43: a read-only conflict copy saves nothing and creates no pages. */
const noopSaveState = () => undefined;
const noopCreateLink = () => undefined;

const toastKeys = new WeakMap<object, number>();
let lastToastKey = 0;
/** One key per toast shown (each `setToast` makes a new object). */
function toastKey(toast: object): number {
  let key = toastKeys.get(toast);
  if (key === undefined) {
    lastToastKey += 1;
    key = lastToastKey;
    toastKeys.set(toast, key);
  }
  return key;
}

/** A board shown through the page UI (header, tree): metadata, no body. */
function boardAsPage(meta: PageMeta): Page {
  return { ...meta, content: "" };
}

/** What both document views (page editor, board) offer the shell. */
interface DocumentControls {
  flush: () => Promise<void>;
  /** Editor only: Retry re-reads the text (a refused save must not write an older snapshot). */
  retrySave?: () => Promise<void>;
  isDirty: () => boolean;
  keepMine: () => Promise<void>;
  /** The document was deleted: drop pending/failed saves so nothing retries it. */
  retire?: () => void;
  /** Editor only (#2dkakces): refuse input while a Reload keeps the text, until the page is back. */
  freeze?: () => void;
  thaw?: () => void;
}

interface PendingHeading {
  pageId: PageId;
  heading: string;
}

/** #rfg9y92w: a Ctrl+K body match to reveal in the page about to open. */
interface PendingReveal {
  pageId: PageId;
  query: string;
  token: number;
}

/**
 * Create a board file; with a template (spec/v0-6 §D) its content is saved
 * right after, so the file is a normal `.canvas` named after the template.
 */
async function createBoardFile(
  parentId: PageId | null,
  /** Undefined: the template's name, or "Untitled whiteboard" (in the UI language). */
  title: string | undefined,
  templateId: BoardTemplateId | null,
): Promise<{ meta: PageMeta }> {
  // Templates load with the gallery's chunk, never with the app.
  const template = templateId ? (await import("./board/templates.js")).boardTemplate(templateId) : undefined;
  const created = await api.createBoard({ title: title ?? template?.name() ?? newBoardTitle(), parentId });
  if (!template) return created;
  const saved = await api.saveBoard(created.meta.id, {
    board: { ...template.build(), ...(created.board.gumply ? { gumply: created.board.gumply } : {}) },
    expectedUpdated: created.meta.updated,
  });
  return { meta: saved.meta };
}

export function App() {
  // Re-render on a language switch (#7h5utv23).
  useT();
  const [pages, setPages] = useState<PageMeta[]>([]);
  // D33: plain folders are tree items only. Everything that means "documents"
  // (links, search, the board picker, the editor) uses this list.
  const documentPages = useMemo(() => pages.filter((item) => item.kind !== "folder"), [pages]);
  /** Changes when any page changed (database views re-run on it, D34). */
  const pagesStamp = useMemo(() => {
    let hash = 0;
    for (const item of pages) {
      const text = `${item.id}\u0000${item.updated}`;
      for (let i = 0; i < text.length; i += 1) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
    }
    return `${pages.length}:${hash}`;
  }, [pages]);
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const [listStatus, setListStatus] = useState<ListStatus>("loading");
  const [listError, setListError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<PageId | null>(() =>
    pageIdFromHash(window.location.hash),
  );
  const selectedFolder = useMemo(
    () => (selectedId ? (pages.find((item) => item.id === selectedId && item.kind === "folder") ?? null) : null),
    [pages, selectedId],
  );
  const [page, setPage] = useState<Page | null>(null);
  const [webMode, setWebMode] = useWebPageMode(page?.id ?? "");
  const websiteAddress = webPageAddress(page);
  const [websitePrompt, setWebsitePrompt] = useState(false);
  const [newWebsiteParent, setNewWebsiteParent] = useState<{ parentId: PageId | null } | null>(null);
  // The open board's document as loaded (BoardView starts from it).
  const [boardDoc, setBoardDoc] = useState<BoardDocument | null>(null);
  // D34: the open database view's file as loaded (BaseView starts from it).
  const [baseDoc, setBaseDoc] = useState<BaseDocument | null>(null);
  // A board created just now opens with its title selected (type to name it);
  // any other board opens with the canvas focused (#ksx7szar).
  const [editTitleId, setEditTitleId] = useState<PageId | null>(null);
  /**
   * The template gallery is open for a new board under this parent (spec/v0-6
   * §D). With `resolve`, the pick goes back to the caller (`/template`;
   * `undefined` is Cancel) instead of creating and opening the board here.
   */
  /** The Settings popover (language, theme; #7h5utv23). */
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [syncFocusInvite, setSyncFocusInvite] = useState<string | null>(null);

  useEffect(() => {
    const open = (event: Event) => {
      const inviteId = (event as CustomEvent<{ inviteId?: unknown }>).detail?.inviteId;
      if (typeof inviteId !== "string") return;
      setSyncFocusInvite(inviteId);
      setVaultSettingsOpen(false);
      setSyncOpen(true);
      refreshSync();
    };
    window.addEventListener("gumply:open-sync-invite", open);
    return () => window.removeEventListener("gumply:open-sync-invite", open);
  }, []);
  /** A3: Settings → AI apps (MCP). */
  const [mcpOpen, setMcpOpen] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  /** "This vault: …"; already open when the rail opened this vault to show its settings. */
  const [vaultSettingsOpen, setVaultSettingsOpen] = useState(() => vaultSettingsRequested(startupVaultPath));
  useEffect(() => clearVaultSettingsRequest(), []);
  const [syncInvites, setSyncInvites] = useState(0);
  useEffect(() => {
    try {
      if (sessionStorage.getItem("gumply:open-account") === "1") sessionStorage.removeItem("gumply:open-account");
    } catch {
      // ignore
    }
  }, []);
  const [accountOpen, setAccountOpen] = useState(() => {
    try {
      return sessionStorage.getItem("gumply:open-account") === "1";
    } catch {
      return false;
    }
  });
  /** C5: the device-link dialog ("new" on this device, "existing" for an incoming request). */
  const [deviceLinkMode, setDeviceLinkMode] = useState<"new" | "existing" | null>(null);
  /** The link request this device was asked to approve and hasn't finished (its prompt may have been closed). */
  const [linkRequest, setLinkRequest] = useState<LinkState | null>(null);
  /** B4: "Import from Notion…" is open, importing into this page or folder by default (null: the top level). */
  const [notionImport, setNotionImport] = useState<{ target: PageMeta | null } | null>(null);
  /** G2: the page "Export as PDF…" was picked for. */
  const [pdfTarget, setPdfTarget] = useState<PageMeta | null>(null);
  // D41: the page or board whose History… panel is open.
  const [historyTarget, setHistoryTarget] = useState<PageMeta | null>(null);
  const [historySettingsOpen, setHistorySettingsOpen] = useState(false);
  // D43 (spec/sync-conflicts): the Conflicts list, the Compare dialog, and a stamp that refreshes both.
  const [conflictsOpen, setConflictsOpen] = useState(() => isConflictsHash(window.location.hash));
  const [compareTarget, setCompareTarget] = useState<CompareTarget | null>(null);
  const [conflictsStamp, setConflictsStamp] = useState(0);
  /** plan/sync §13.3 U6: attachment copies and `.gumply/conflicts/` backups, from the page-list poll. */
  const [otherConflicts, setOtherConflicts] = useState(0);
  /** §8: a sync tool is changing many files ("Syncing changes…" in the sidebar). */
  const [vaultSyncing, setVaultSyncing] = useState(false);
  /** G1: the page "Export as HTML…" was picked for. */
  const [exportTarget, setExportTarget] = useState<PageMeta | null>(null);
  const [galleryParent, setGalleryParent] = useState<{
    parentId: PageId | null;
    resolve?: (template: BoardTemplateId | null | undefined) => void;
  } | null>(null);
  /** v0.7 C: the page-template picker (new page inside a parent, or `/template` in the open page). */
  const [templatePicker, setTemplatePicker] = useState<
    | { mode: "new"; parentId: PageId | null }
    | { mode: "insert"; pageId: PageId; title: string; request: PageTemplateRequest }
    | null
  >(null);
  /** v0.7 C: daily-note settings (folder and format) for ‹ › and Today. */
  const [dailySettings, setDailySettings] = useState<DailyNoteSettings | null>(null);
  const [pageStatus, setPageStatus] = useState<PageStatus>("idle");
  const pageStatusRef = useRef<PageStatus>("idle");
  pageStatusRef.current = pageStatus;
  /** #2xx3uae4: bumped by the first good poll after any request couldn't reach the server (dialogs reload what failed). */
  const [reconnectKey, setReconnectKey] = useState(0);
  const [pageReload, setPageReload] = useState(0);
  const [editorRevision, setEditorRevision] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  /** #bajn9rna: why the last save failed, when it's one the status names (a read-only file: 423). */
  const [saveErrorReason, setSaveErrorReason] = useState<"readOnly" | null>(null);
  const handleSaveError = useCallback((error: unknown) => {
    setSaveErrorReason(error instanceof ApiRequestError && error.status === 423 ? "readOnly" : null);
  }, []);
  // #2xx3uae4: read by the poll; the retry schedule starts over once saves work again.
  const saveStateRef = useRef<SaveState>("idle");
  saveStateRef.current = saveState;
  const saveRetry = useRef(freshRetrySchedule());
  useEffect(() => {
    if (saveState !== "error") saveRetry.current = freshRetrySchedule();
  }, [saveState]);
  const [actionError, setActionError] = useState<string | null>(null);
  // #959nz9nr: an action's error belongs to the page open when it came (a refused undo in a table, a failed rename),
  // so opening another page clears it; it read as being about that page. An error that comes with the navigation
  // itself (an action that opens a page and then fails) belongs to the new page and stays.
  const errorPage = useRef<PageId | null>(null);
  useEffect(() => {
    errorPage.current = selectedId;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actionError]);
  useEffect(() => {
    if (errorPage.current !== selectedId) setActionError(null);
  }, [selectedId]);
  const [deletedOnDisk, setDeletedOnDisk] = useState<Page | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [movingId, setMovingId] = useState<PageId | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    try {
      const stored = localStorage.getItem("gumply:sidebar");
      if (stored !== null) return stored !== "closed";
    } catch {
      // fall through to the width default
    }
    return window.innerWidth > 900;
  });
  const [graphOpen, setGraphOpen] = useState(() => isGraphHash(window.location.hash));
  const [galleryOpen, setGalleryOpen] = useState(() => isGalleryHash(window.location.hash));
  // #tefrwj7j: the in-app image viewer; `images` is the list `←`/`→` step through.
  const [imageViewer, setImageViewer] = useState<{ images: ViewerImage[]; index: number } | null>(null);
  const [imageTarget, setImageTarget] = useState<string | null>(() => imageFromHash(window.location.hash));
  // #ppag3ugh: the trash list (`#trash`) or a trashed page (`#trash/<id>`).
  const [trashRoute, setTrashRoute] = useState<TrashRoute | null>(() => trashRouteFromHash(window.location.hash));
  const [trashItems, setTrashItems] = useState<TrashItem[] | null>(null);
  const [trashError, setTrashError] = useState<string | null>(null);
  const [trashConfirm, setTrashConfirm] = useState<
    { kind: "forever"; item: TrashItem } | { kind: "empty"; items: TrashItem[] } | null
  >(null);
  // The desktop app offers "Show in file manager" (GET /api/health, v1.9).
  const [desktop, setDesktop] = useState(false);
  // #5iyfksze: the desktop vault rail's open state survives a relaunch.
  const [vaultRailOpen, setVaultRailOpen] = useState(() => {
    try {
      return localStorage.getItem("gumply:vault-rail") !== "closed";
    } catch {
      return true;
    }
  });
  const vaultRailVisible = desktop && Boolean(vaultRailBridge()) && vaultRailOpen;
  /** #5iyfksze: known vaults for the palette's "Switch to vault: <name>" rows. */
  const [paletteVaults, setPaletteVaults] = useState<VaultRailEntry[]>([]);
  useEffect(() => {
    if (!desktop) return;
    const bridge = vaultRailBridge();
    if (!bridge) return;
    let live = true;
    vaultRailCommand("vault.list").then(
      (result) => live && setPaletteVaults(result.vaults),
      () => undefined,
    );
    const off = bridge.onChanged((payload) => {
      if (live && Array.isArray(payload?.vaults)) setPaletteVaults(payload.vaults);
    });
    return () => {
      live = false;
      off?.();
    };
  }, [desktop]);
  // spec/auto-update: the desktop app's update state (null in the browser).
  const [updates, setUpdates] = useDesktopUpdates(desktop);
  // C3 (dev flag): first-device setup and Settings → Devices.
  const [sync, setSync, refreshSync] = useDesktopSync(desktop || (workerTransportEnabled() && Boolean(syncBridge())));
  const deviceRemoved = useDeviceRemoved(desktop);
  const openSync = () => {
    setVaultSettingsOpen(false);
    setSyncOpen(true);
    refreshSync();
  };
  const openVaultSettings = () => {
    setVaultSettingsOpen(true);
    refreshSync();
  };
  useEffect(() => {
    if (!desktop) return;
    const bridge = syncBridge();
    if (!bridge) return;
    return bridge.onState((next) => {
      if (!isLinkState(next)) return;
      if (next.phase === "commit" || next.phase === "code") setLinkRequest(next);
      else if (next.phase === "linked" || next.phase === "failed") setLinkRequest(null);
      if (next.phase === "commit") setDeviceLinkMode((current) => current ?? "existing");
    });
  }, [desktop]);
  /** The update notice's "Later": hides that `version:status` until the next start. */
  const [hiddenUpdate, setHiddenUpdate] = useState<string | null>(null);
  const [lastPageId, setLastPageId] = useState<PageId | null>(null);
  // v0.7 F (#385sexd6): bumped by "Add cover" to open the cover picker.
  const [coverPickerSignal, setCoverPickerSignal] = useState(0);
  // The "Add cover" button that opened it: the picker opens under it (#i3mgwybb).
  const [coverPickerAnchor, setCoverPickerAnchor] = useState<HTMLElement | null>(null);
  // v0.8 D1: one right-hand column, Outline | Local graph; closed by default, remembered per device.
  const [rightPanel, setRightPanel] = useState<RightPanelTab | null>(readRightPanel);
  const localGraphOpen = rightPanel === "graph";
  const toggleRightPanel = useCallback((tab: RightPanelTab) => setRightPanel((current) => (current === tab ? null : tab)), []);
  // The Outline pane re-reads its source when the editor or board (re)mounts.
  const [outlineTick, setOutlineTick] = useState(0);

  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  // #bbh3n5p7: a rename, heading rename or move left some pages' links as they were (read-only on disk):
  // say which, once, whichever view sent it.
  useEffect(
    () =>
      onLinksNotRewritten((ids) => {
        const titles = ids.map((id) => pagesRef.current.find((meta) => meta.id === id)?.title ?? id);
        const shown = titles.slice(0, 3).join(", ") + (titles.length > 3 ? ", …" : "");
        setToast({ message: t("links.notRewritten", { count: ids.length, pages: shown }), icon: "info" });
      }),
    [t],
  );
  /** #9bx3aznb: the tag being renamed (its dialog is open). */
  const [tagRename, setTagRename] = useState<TagRenameRequest | null>(null);
  const [focusTarget, setFocusTarget] = useState<SidebarFocusTarget | null>(null);
  // D14 §5: after a delete, focus stays on the next sibling; don't let an empty
  // next page's title steal it (walkthrough #4aepmkk4).
  const [autoFocusTitle, setAutoFocusTitle] = useState(true);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [backlinksLoading, setBacklinksLoading] = useState(false);
  const [pendingHeading, setPendingHeading] = useState<PendingHeading | null>(null);
  const [pendingReveal, setPendingReveal] = useState<PendingReveal | null>(null);
  const revealToken = useRef(0);

  const selectedRef = useRef<PageId | null>(selectedId);
  // #snuin2ja: the current command runner (desktop menu events arrive outside render).
  const runCommandRef = useRef<((id: string) => void) | null>(null);
  selectedRef.current = selectedId;

  // D41: leaving a page ends its editing session; the server keeps its last state as a version
  // (only when it was edited). Queued after the page's own last save. Only a real change of page
  // counts: StrictMode's double effect run on mount must not end the session of the page opened.
  const trackPageLeave = useRef(pageLeaveTracker((left) => void api.historyCheckpoint(left).catch(() => undefined))).current;
  useEffect(() => {
    trackPageLeave(selectedId);
  }, [selectedId, trackPageLeave]);
  const pageRef = useRef<Page | null>(page);
  // #4tquqqdv: this app's own confirmed saves of the open page (History's restore follows only these).
  const ownSaves = useRef(new OwnSaves()).current;
  useEffect(() => ownSaves.keepOnly(selectedId), [ownSaves, selectedId]);
  pageRef.current = page;
  // D20: stable identity of an open page across renames (new id → first id).
  const sessionKeys = useRef(new Map<PageId, string>());
  const sessionKeyOf = (id: PageId): string => sessionKeys.current.get(id) ?? id;
  // Set when App itself moved the URL to a renamed page's new id, so the load
  // effect keeps the open page instead of refetching and remounting it.
  const followedRename = useRef<PageId | null>(null);
  /** #3c444g85: the vanished page whose outside rename is being asked about (one request at a time). */
  const followingOutsideRename = useRef<PageId | null>(null);
  // Pages whose rename request is in flight. The disk poll may already see the
  // new file name; it must not treat the open page as deleted meanwhile.
  const renamesInFlight = useRef(new Set<PageId>());
  // #im3em6tq: each rename in flight, settling with the renamed page (null if it
  // failed). A save of that page, or of a page under it, waits for it and then
  // goes to the new id with the new version, never against the rename (a 409).
  const renameWaits = useRef(new Map<PageId, Promise<(Page & { rewrittenPages?: PageId[]; appliedInPlace?: boolean }) | null>>());
  const waitForRename = useCallback((id: PageId): Promise<{ id: PageId; updated: string | null; rewroteOwn?: boolean; appliedInPlace?: boolean; written?: string } | null> | null => {
    for (const [renamed, settled] of renameWaits.current) {
      // #ekp8ns58: `rewroteOwn`: the rename also rewrote this page's own body (its links into its moved
      // folder), so the answer's version is newer than the text the waiting save holds.
      // #z9hufufn: `appliedInPlace`: the open editor already took that rewrite in place (`written`).
      if (id === renamed)
        return settled.then((page) =>
          page
            ? {
                id: page.id,
                updated: page.updated,
                rewroteOwn: page.rewrittenPages?.includes(page.id) ?? false,
                ...(page.appliedInPlace ? { appliedInPlace: true, written: page.content } : {}),
              }
            : null,
        );
      if (id.startsWith(`${renamed}/`)) {
        // A sub-page moves with its parent: a new id, the same version.
        return settled.then((page) => (page ? { id: `${page.id}${id.slice(renamed.length)}`, updated: null } : null));
      }
    }
    return null;
  }, []);
  // #im3em6tq: "Renaming “Hub”: updating links in 1,982 pages…" in the sidebar meanwhile.
  const [renaming, setRenaming] = useState<{ id: PageId; title: string; count: number | null } | null>(null);
  // Bumped when a rename starts and ends: a poll that began before then has a
  // list that may disagree with the ids the client now uses.
  const renameEpoch = useRef(0);
  // Bumped by every confirmed save (#m6ppcam2): a disk poll that started
  // before it has an older list and must not reload the editor.
  const saveEpoch = useRef(0);
  const lastPageReload = useRef(0);
  // The page id the load effect last loaded (or followed a rename to).
  const loadedSelection = useRef<PageId | null>(null);
  const editorControls = useRef<EditorControls | null>(null);
  const boardControls = useRef<BoardViewControls | null>(null);
  /** Save controls of whatever is open: the page editor or the board. */
  /** #ups4ikpj: the open database view's saves (its conflict choice goes through the save bar too). */
  const baseControls = useRef<BaseViewControls | null>(null);
  const documentControls = (): DocumentControls | null =>
    isBoardId(selectedRef.current)
      ? boardControls.current
      : isBaseId(selectedRef.current)
        ? baseControls.current
        : editorControls.current;
  const focusNonce = useRef(0);
  const searchTrigger = useRef<HTMLElement | null>(null);
  const reloadEditorAfterFetch = useRef(false);
  /**
   * #2dkakces: the editor a Reload froze after keeping its text. Its saver is retired only once
   * the page is back from disk (it remounts); if the page can't be fetched it is thawed instead,
   * and its saver still counts.
   */
  const reloadFrozen = useRef<{ id: string; controls: DocumentControls } | null>(null);
  const focusBodyAfterOpen = useRef(false);
  /**
   * #ifcn6pvx: Cmd+K opened this note: its editor gets focus when ready (at its
   * last caret, else the body's start). For that page only, and briefly, so a
   * later open (a tree click) never pulls focus into the editor.
   */
  const paletteFocus = useRef<{ id: PageId; until: number } | null>(null);
  const focusBaseAfterOpen = useRef<PageId | null>(null);
  const restoreSelection = useRef<{ from: number; to: number } | null>(null);
  /**
   * #ekp8ns58: the caret to put back after the own-body reload of a rename. That page mounts twice
   * then (the reload and the rename's navigation), so it applies to every mount of it, briefly.
   */
  const caretAfterOwnRewrite = useRef<{ id: PageId; to: number; until: number } | null>(null);
  const backlinksRequest = useRef(0);
  const initialLoadStarted = useRef(false);
  // The landing page's request, started as soon as the list arrives instead of
  // after the sidebar has rendered (1000 rows take a while; #evh35bn7).
  const landingPageRequest = useRef<{ id: PageId; request: Promise<Page> } | null>(null);

  const moveFocus = useCallback((id: PageId | null) => {
    focusNonce.current += 1;
    setFocusTarget({ id, nonce: focusNonce.current });
  }, []);

  // D13: one overlay, opened by Cmd/Ctrl+K and by the sidebar Search row.
  const [searchQuery, setSearchQuery] = useState("");

  // "<Page> — <Vault folder> — Gumply" (#ux5cukze); the desktop window shows it.
  const [vaultPath, setVaultPath] = useState<string | null>(null);
  const vaultPathRef = useRef<string | null>(null);
  vaultPathRef.current = vaultPath;
  /** #chbpc9yb: the stored startup and last pages follow a rename or move made here. */
  const followInStorage = useCallback((from: PageId, to: PageId) => {
    const vault = vaultPathRef.current;
    if (!vault || from === to) return;
    setStartupPageId(followPageInStorage(vault, from, to));
  }, []);
  /** v0.9 F: the page chosen to open on startup in this vault, and its picker. */
  const [startupPageId, setStartupPageId] = useState<PageId | null>(null);
  const [startupPickerOpen, setStartupPickerOpen] = useState(false);
  useEffect(() => {
    if (vaultPath) setStartupPageId(loadStartupPage(vaultPath));
  }, [vaultPath]);
  useEffect(() => {
    void api
      .health()
      .then((health) => setVaultPath(health.vaultPath))
      .catch(() => undefined);
  }, []);
  // #cp7xvwjc: one set of tag colours for every graph, from the vault's page list (each page's first
  // tag, as the graph colours it). Keyed on the counts, so a new list with the same tags keeps them.
  const tagCounts = useMemo(() => firstTagCounts(pages), [pages]);
  const tagCountsKey = useMemo(() => firstTagCountsKey(tagCounts), [tagCounts]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const tagSlots = useMemo(() => tagColorSlotsFromCounts(tagCounts), [tagCountsKey]);
  const shownTitle = graphOpen ? t("graph.title") : (page?.title ?? selectedFolder?.title ?? null);
  useEffect(() => {
    document.title = windowTitle({ page: shownTitle, vaultPath });
  }, [shownTitle, vaultPath]);
  const openSearch = useCallback((query = "") => {
    const active = document.activeElement;
    searchTrigger.current = active instanceof HTMLElement ? active : null;
    setSearchQuery(typeof query === "string" ? query : "");
    setSearchOpen(true);
  }, []);
  /**
   * #hy9dizhb: at <= 900 px the sidebar is an overlay, so every navigation
   * started from it (Trash, Graph, Search, a tag, New...) closes it first,
   * like the tree rows and Today do.
   */
  const closingSidebar =
    <A extends unknown[]>(action: (...args: A) => void) =>
    (...args: A) => {
      if (window.innerWidth <= 900) setSidebarOpen(false);
      action(...args);
    };
  /** A clicked inline `#tag` searches for it (#ux5cukze). */
  const openTagSearch = useCallback((tag: string) => openSearch(`#${tag}`), [openSearch]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    const trigger = searchTrigger.current;
    searchTrigger.current = null;
    // Restore focus after the overlay unmounts (spec/ux §5). Opened with nothing focused (a page
    // opened by URL), or its opener gone: the main region, never <body> (#fw97pkjh).
    window.requestAnimationFrame(() => {
      if (isFocusReturnTarget(trigger)) trigger.focus();
      else if (!isFocusReturnTarget(document.activeElement)) focusMainRegion();
    });
  }, []);

  /** Pick/create: close without pulling focus back to the trigger. */
  const dismissSearch = useCallback(() => {
    searchTrigger.current = null;
    setSearchOpen(false);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || layoutKey(event) !== "k") return;
      // The editor took it: Mod+K with text selected adds a link (#bg3cb83t).
      if (event.defaultPrevented) return;
      if (pendingDelete || movingId || shortcutsOpen) return;
      event.preventDefault();
      if (searchOpen) closeSearch();
      else openSearch();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [searchOpen, openSearch, closeSearch, pendingDelete, movingId, shortcutsOpen]);

  // `?` opens the shortcut help unless the user is typing (spec/ux §5/§9).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "?" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (pendingDelete || searchOpen || shortcutsOpen || movingId) return;
      if (isTypingTarget(event.target)) return;
      event.preventDefault();
      setShortcutsOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingDelete, searchOpen, shortcutsOpen, movingId]);

  useEffect(() => {
    try {
      localStorage.setItem("gumply:sidebar", sidebarOpen ? "open" : "closed");
    } catch {
      // storage unavailable: keep the in-memory state
    }
  }, [sidebarOpen]);

  useEffect(() => {
    try {
      localStorage.setItem("gumply:vault-rail", vaultRailOpen ? "open" : "closed");
    } catch {
      // storage unavailable: keep the in-memory state
    }
  }, [vaultRailOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key !== "\\") return;
      event.preventDefault();
      setSidebarOpen((open) => !open);
    };
    // Close the sidebar only when the window becomes narrow, not on every
    // resize while narrow (a mobile keyboard appearing must not close a
    // sidebar the user just opened).
    let wasNarrow = window.innerWidth <= 900;
    const onResize = () => {
      const narrow = window.innerWidth <= 900;
      if (narrow && !wasNarrow) setSidebarOpen(false);
      wasNarrow = narrow;
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  // #wbfync46: a failed page list is logged once until a list arrives (the poll retries every 2 s).
  const listFailureLogged = useRef(false);
  const loadPages = useCallback(async (): Promise<PageMeta[] | null> => {
    try {
      const list = await api.listPages();
      setPages(list);
      setOtherConflicts(getConflictFileCount());
      setListStatus("ready");
      setListError(null);
      listFailureLogged.current = false;
      return list;
    } catch (error) {
      if (!listFailureLogged.current) {
        listFailureLogged.current = true;
        console.warn(`[gumply] page_list_failed: ${error instanceof ApiRequestError ? error.status : error instanceof Error ? error.name : "unknown"}`);
      }
      setListStatus("error");
      setListError(errorMessage(error));
      return null;
    }
  }, []);

  const loadBacklinks = useCallback(async (id: PageId) => {
    const token = backlinksRequest.current + 1;
    backlinksRequest.current = token;
    setBacklinksLoading(true);
    try {
      const items = await api.backlinks(id);
      if (backlinksRequest.current === token) setBacklinks(items);
    } catch {
      if (backlinksRequest.current === token) setBacklinks([]);
    } finally {
      if (backlinksRequest.current === token) setBacklinksLoading(false);
    }
  }, []);

  const navigate = useCallback((id: PageId | null, replace = false) => {
    const hash = id ? pageHash(id) : "#/";
    if (window.location.hash !== hash) {
      if (replace) window.history.replaceState(null, "", hash);
      else window.location.hash = hash;
    }
    setSelectedId(id);
    setGraphOpen(false);
    setGalleryOpen(false);
    setImageTarget(null);
    setTrashRoute(null);
    setConflictsOpen(false);
  }, []);

  const navigateGraph = useCallback(() => {
    if (window.location.hash !== GRAPH_HASH) window.location.hash = GRAPH_HASH;
    setSelectedId(null);
    setGraphOpen(true);
    setGalleryOpen(false);
    setImageTarget(null);
    setTrashRoute(null);
    setConflictsOpen(false);
  }, []);

  const navigateConflicts = useCallback(() => {
    if (window.location.hash !== CONFLICTS_HASH) window.location.hash = CONFLICTS_HASH;
    setSelectedId(null);
    setGraphOpen(false);
    setGalleryOpen(false);
    setImageTarget(null);
    setTrashRoute(null);
    setConflictsOpen(true);
    setConflictsStamp((value) => value + 1);
  }, []);

  const navigateGallery = useCallback(() => {
    if (window.location.hash !== GALLERY_HASH) window.location.hash = GALLERY_HASH;
    setSelectedId(null);
    setGraphOpen(false);
    setGalleryOpen(true);
    setImageTarget(null);
    setTrashRoute(null);
    setConflictsOpen(false);
  }, []);

  /** Open a page from the gallery, scrolled to the image it was clicked on. */
  const openFromGallery = useCallback((id: PageId, image: string) => {
    const hash = pageHash(id, { image });
    if (window.location.hash !== hash) window.location.hash = hash;
    setSelectedId(id);
    setGraphOpen(false);
    setGalleryOpen(false);
    setImageTarget(image);
    setTrashRoute(null);
    setConflictsOpen(false);
  }, []);

  const loadTrash = useCallback(async () => {
    try {
      setTrashItems(await api.listTrash());
      setTrashError(null);
    } catch (error) {
      setTrashError(errorMessage(error));
    }
  }, []);

  /** The trash list, or a trashed page read-only (#ppag3ugh). */
  const navigateTrash = useCallback(
    (trashId?: string, id?: PageId | null) => {
      const hash = trashHash(trashId, id);
      if (window.location.hash !== hash) window.location.hash = hash;
      setSelectedId(null);
      setGraphOpen(false);
      setGalleryOpen(false);
      setImageTarget(null);
      setConflictsOpen(false);
      setTrashRoute({ trashId: trashId ?? null, id: id ?? null });
      if (!trashId) void loadTrash();
    },
    [loadTrash],
  );

  /** Refetch the open page and remount the editor with the new content. */
  const requestPageReload = useCallback(() => {
    reloadEditorAfterFetch.current = true;
    setPageReload((value) => value + 1);
  }, []);
  /**
   * #iihi4dg7: reload the open page, never dropping unsaved text (see
   * `reloadDecision`). Every reload that isn't the user's own "Reload anyway"
   * goes through this. A ref, so callbacks defined above its body can use it.
   */
  /** Resolves true when the editor's unsaved text was kept in History first ("Before reload"). */
  const reloadOpenPage = useRef<(kind: ReloadKind) => Promise<boolean>>(async () => {
    requestPageReload();
    return false;
  });

  /**
   * #2xx3uae4: load a page that couldn't be fetched again (Retry, or the server
   * answering again). If focus was lost meanwhile (on <body>, or on this Retry,
   * which unmounts while it loads), it goes to the page once it opens, or back
   * to Retry if it still can't. Focus somewhere else is never taken.
   */
  const reconnectFocus = useRef(false);
  const reloadUnreachable = useCallback(() => {
    const active = document.activeElement;
    const lost = active === null || active === document.body || (active instanceof HTMLElement && active.closest('[data-testid="page-unreachable"]') !== null);
    if (lost) {
      reconnectFocus.current = true;
      focusBodyAfterOpen.current = !isBoardId(selectedRef.current);
    }
    requestPageReload();
  }, [requestPageReload]);
  useEffect(() => {
    if (!reconnectFocus.current) return;
    if (pageStatus === "unreachable") {
      reconnectFocus.current = false;
      focusBodyAfterOpen.current = false;
      document.querySelector<HTMLElement>('[data-testid="page-unreachable-retry"]')?.focus();
    } else if (pageStatus === "ready") {
      reconnectFocus.current = false;
      // A note's editor takes focus as it mounts (focusBodyAfterOpen); a board's root here.
      if (isBoardId(selectedRef.current)) {
        requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-testid="board"]')?.focus({ preventScroll: true }));
      }
    }
  }, [pageStatus]);

  /**
   * D43 (spec/sync-conflicts §4.4): Keep page / copy / both, Delete copy, Keep
   * as original. Conditional on both files; a 409 says so and refreshes the list.
   * Then the tree, the open page and every conflict view follow, with an Undo toast.
   */
  const handleResolveConflict = useCallback(
    async (copy: ConflictCopy, keep: ConflictKeep) => {
      const before = pagesRef.current;
      try {
        const result = await api.resolveConflict(copy.copyId, {
          keep,
          expected: { copy: copy.copyUpdated, ...(copy.originalUpdated ? { page: copy.originalUpdated } : {}) },
        });
        const toastInfo = resolvedToast(keep, copy, result, before);
        const refresh = async () => {
          await loadPages();
          setConflictsStamp((value) => value + 1);
        };
        const open = selectedRef.current;
        await refresh();
        if (open === copy.copyId) navigate(result.renamedTo ?? copy.originalId ?? null, true);
        else if (open !== null && open === copy.originalId) void reloadOpenPage.current("replace");
        setToast({
          message: toastInfo.message,
          icon: "info",
          ...(toastInfo.undo
            ? {
                undo: async () => {
                  await toastInfo.undo!();
                  await refresh();
                  if (selectedRef.current === copy.originalId) void reloadOpenPage.current("replace");
                },
              }
            : {}),
        });
      } catch (error) {
        setConflictsStamp((value) => value + 1);
        setActionError(error instanceof ApiRequestError && error.status === 409 ? t("conflicts.changed") : errorMessage(error));
        throw error;
      }
    },
    [loadPages, navigate, requestPageReload, t],
  );

  /** plan/sync §13.3 U6: an attachment copy or a `.gumply/conflicts/` backup goes to the Trash. */
  const handleTrashConflictFile = useCallback(
    async (path: string) => {
      await api.trashVaultFile(path);
      await loadPages();
      setConflictsStamp((value) => value + 1);
      setToast({ message: t("conflicts.removed"), icon: "info" });
    },
    [loadPages, t],
  );

  const handleNotACopy = useCallback(
    async (possible: PossibleCopy) => {
      await api.dismissPossibleCopy(possible.copyId, true);
      setConflictsStamp((value) => value + 1);
      setToast({
        message: t("conflicts.notACopyDone", { title: fileNameOf(possible.copyId) }),
        icon: "info",
        undo: async () => {
          await api.dismissPossibleCopy(possible.copyId, false);
          setConflictsStamp((value) => value + 1);
        },
      });
    },
    [t],
  );

  /**
   * D20: the id follows the title, so a rename changes it (and the ids of
   * every sub-page). Keep the list, the open page and the URL in sync without
   * refetching or remounting: the open editor stays as it is and simply saves
   * to the new id. `sessionKeys` gives the open page a stable identity across
   * such renames.
   */
  const applySavedPage = useCallback(
    (previousId: PageId, updated: Page) => {
      saveEpoch.current += 1;
      const newId = updated.id;
      followInStorage(previousId, newId);
      const remap = (id: PageId): PageId =>
        newId === previousId
          ? id
          : id === previousId
            ? newId
            : id.startsWith(`${previousId}/`)
              ? `${newId}${id.slice(previousId.length)}`
              : id;

      setPages((previous) =>
        previous.map((item) => {
          if (item.id === previousId) {
            return {
              ...item,
              id: newId,
              title: updated.title,
              icon: updated.icon,
              tags: updated.tags,
              parentId: updated.parentId,
              updated: updated.updated,
            };
          }
          const id = remap(item.id);
          return id === item.id
            ? item
            : { ...item, id, parentId: item.parentId === null ? null : remap(item.parentId) };
        }),
      );
      setPage((previous) => {
        if (!previous) return previous;
        if (previous.id === previousId) {
          return {
            ...previous,
            id: newId,
            title: updated.title,
            icon: updated.icon,
            tags: updated.tags,
            parentId: updated.parentId,
            updated: updated.updated,
            // v1.12: every page save answers with the page's properties.
            ...(updated.properties ? { properties: updated.properties } : {}),
          };
        }
        const id = remap(previous.id);
        return id === previous.id
          ? previous
          : { ...previous, id, parentId: previous.parentId === null ? null : remap(previous.parentId) };
      });

      // #guukhtxx: keep the ref current before React re-renders, so a save that
      // runs right after this one (e.g. a property PUT after a flushed body
      // save) reads the version this answer made instead of the old one.
      const ref = pageRef.current;
      if (ref) {
        if (ref.id === previousId) {
          pageRef.current = {
            ...ref,
            id: newId,
            title: updated.title,
            icon: updated.icon,
            tags: updated.tags,
            parentId: updated.parentId,
            updated: updated.updated,
            ...(updated.properties ? { properties: updated.properties } : {}),
          };
        } else {
          const remapped = remap(ref.id);
          if (remapped !== ref.id) {
            pageRef.current = {
              ...ref,
              id: remapped,
              parentId: ref.parentId === null ? null : remap(ref.parentId),
            };
          }
        }
      }

      const open = selectedRef.current;
      if (open !== null && newId !== previousId) {
        const openNext = remap(open);
        if (openNext !== open) {
          sessionKeys.current.set(openNext, sessionKeyOf(open));
          followedRename.current = openNext;
          navigate(openNext, true);
        }
      }
    },
    [navigate],
  );

  const handlePageSaved = useCallback(
    (updated: Page, savedId: PageId) => {
      // The version this save replaced is the one the app held until now.
      const before = pageRef.current;
      if (before && before.id === savedId) ownSaves.record(updated.id, before.updated, updated.updated);
      applySavedPage(savedId, updated);
    },
    [applySavedPage, ownSaves],
  );

  /**
   * #xzufizqw: another program changed a live page's properties; the live page isn't reloaded, so
   * show them now. Only the version the session has accounted for: taking a later one would let the
   * next save pass over a write nobody has looked at yet.
   */
  /** Set below: one disk poll now. */
  const refreshNow = useRef<() => Promise<void>>(async () => undefined);
  const handleOutsideAdopted = useCallback(
    async (id: PageId, version: string) => {
      const fresh = await api.getPage(id).catch(() => null);
      const held = pageRef.current;
      // #kzkvfbg7: the page moved (renamed on another device while live) and its editor took the
      // new properties: follow it now, as the poll would on its next turn (a window in the
      // background may poll seldom). The poll's own checks decide whether it moved.
      if (fresh && fresh.id !== id) void refreshNow.current();
      if (!fresh || fresh.id !== id || fresh.updated !== version) return;
      if (held?.id === id && held.updated < version) applySavedPage(id, fresh);
    },
    [applySavedPage],
  );

  /**
   * #chbpc9yb (spec/api v1.34): Reload drops the editor's unsaved text, so keep
   * it in History first, as a "Before reload" version. If that fails, ask before
   * reloading: the user asked to reload, not to lose text with no way back.
   */
  const [reloadNotKept, setReloadNotKept] = useState(false);
  reloadOpenPage.current = async (kind: ReloadKind) => {
    const id = selectedRef.current;
    const controls = documentControls();
    const decision = reloadDecision(kind, id !== null && (controls?.isDirty() ?? false));
    if (decision === "leave") return false;
    let kept = false;
    if (decision === "flush-then-reload") {
      await controls?.flush().catch(() => undefined);
      if (documentControls()?.isDirty()) return false;
    }
    if (decision === "keep-then-reload" && id !== null) {
      const board = isBoardId(id) ? (boardControls.current?.getBoard() ?? null) : null;
      // A database view has no "Before reload" version (no history until N1): Reload drops its change.
      // #2dkakces: the editor refuses input from the text being kept until the page is back, so no
      // key typed during the keep or the refetch is in neither History nor the file.
      controls?.freeze?.();
      try {
        // Inside the try: getMarkdown can refuse (throw) rather than write a lone surrogate.
        const input = isBoardId(id)
          ? (board ? { board } : null)
          : isBaseId(id)
            ? null
            : editorControls.current
              ? { content: editorControls.current.getMarkdown() }
              : null;
        if (input) {
          await api.keepUnsaved(id, input);
          kept = true;
        }
      } catch {
        controls?.thaw?.();
        setReloadNotKept(true);
        return false;
      }
      // #7d6eqecd: the old editor's text is in History now (or, for a database view, dropped by
      // this Reload, as it always was), and the page comes back from disk: its pending or
      // conflicted save is moot. Retired, it doesn't count as unsaved once the editor goes (N8).
      // A frozen editor is retired when the page is back (see the page load), not before.
      if (controls?.freeze) reloadFrozen.current = { id, controls };
      else controls?.retire?.();
    }
    requestPageReload();
    return kept;
  };
  const handleConflictReload = useCallback(async () => {
    await reloadOpenPage.current("replace");
  }, []);

  /** #chbpc9yb (F2): after "Keep mine", the keys go back to where the user was typing. */
  const handleConflictKeepMine = useCallback(async () => {
    const controls = documentControls();
    if (!controls) return;
    const open = selectedRef.current;
    const editor = isBoardId(open) || isBaseId(open) ? null : editorControls.current;
    const selection = editor?.getSelection() ?? null;
    // Focus back first, not after the save: keys typed while it's on its way
    // must reach the editor (they're saved after it, as any typing is).
    if (editor) editor.focusAt(selection ? selection.to : 0);
    else if (isBoardId(open)) document.querySelector<HTMLElement>('[data-testid="board"]')?.focus({ preventScroll: true });
    await controls.keepMine();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll the lightweight page index so external file changes appear without a
  // restart. Only reload the open page when it has no local unsaved edits.
  const refreshFromDisk = useCallback(async () => {
    const epoch = renameEpoch.current;
    const saves = saveEpoch.current;
    let list: PageMeta[] | null = null;
    try {
      list = await api.listPages();
    } catch {
      return;
    }
    setVaultSyncing(isVaultSyncing());
    setOtherConflicts(getConflictFileCount());
    // #2xx3uae4: the server answers again. A page that couldn't be fetched loads now,
    // and a failed save is tried again (with growing gaps). A conflict (409) waits
    // for the user's choice: only the "Couldn't save" state retries by itself.
    if (takeUnreachableSeen()) {
      setReconnectKey((value) => value + 1);
    }
    if (pageStatusRef.current === "unreachable") reloadUnreachable();
    if (saveStateRef.current === "error") {
      const step = takeRetry(saveRetry.current, Date.now());
      saveRetry.current = step.schedule;
      if (step.retry) void documentControls()?.flush();
    }
    if (epoch !== renameEpoch.current || renamesInFlight.current.size > 0) return;
    // A save landed while this list was on its way: it is older than what we
    // hold (#m6ppcam2). The next poll brings the current one.
    if (saves !== saveEpoch.current) return;
    setPages((previous) =>
      JSON.stringify(previous) === JSON.stringify(list) ? previous : (list as PageMeta[]),
    );

    const currentId = selectedRef.current;
    if (!currentId) return;
    const meta = list.find((item) => item.id === currentId);
    const loaded = pageRef.current;

    if (!meta) {
      // #3c444g85: renamed outside Gumply. The server pairs the old file with the new one (same
      // inode, title or content) and redirects the old id: follow it in place, keeping the open
      // editor and any unsaved text, which then saves to the new file.
      if (loaded && !isBoardId(currentId) && followingOutsideRename.current !== currentId) {
        followingOutsideRename.current = currentId;
        try {
          const renamed = await api.getPage(currentId);
          if (renamed.id !== currentId && list.some((item) => item.id === renamed.id) && selectedRef.current === currentId) {
            setDeletedOnDisk(null);
            applySavedPage(currentId, renamed);
            return;
          }
        } catch {
          // No redirect: it was deleted (handled below).
        } finally {
          followingOutsideRename.current = null;
        }
      }
      if (loaded) {
        // An external rename keeps the title in frontmatter; follow it.
        const moved = list.find((item) => item.title === loaded.title);
        if (moved && !documentControls()?.isDirty()) {
          setDeletedOnDisk(null);
          navigate(moved.id, true);
          return;
        }
      }
      if (documentControls()?.isDirty()) {
        if (!isBoardId(currentId)) setDeletedOnDisk(loaded);
        return;
      }
      setPage(null);
      setPageStatus("error");
      return;
    }

    // #g2zntfs8: deleted outside and re-created at the same path. The page was
    // set aside as "doesn't exist" (loaded is null); now the file is back in
    // the list, so load it again on this refresh, as an edit would.
    if (!loaded && meta && pageStatusRef.current === "error") {
      requestPageReload();
      return;
    }

    if (
      loaded &&
      loaded.id === currentId &&
      meta.updated !== loaded.updated &&
      // Only a newer version on disk is an outside change (with the epoch
      // check above, our own saves never trigger a reload).
      meta.updated > loaded.updated &&
      // L-E3b: while the page is live, the live map owns its outside changes; a reload would
      // replace the document under the session. A rename or delete is still followed (above).
      pageReloadAllowed(currentId, (id) => rememberedLivePageState(id).active) &&
      !documentControls()?.isDirty()
    ) {
      const active = document.activeElement;
      restoreSelection.current =
        active instanceof HTMLElement && active.closest('[data-testid="editor-content"]')
          ? (editorControls.current?.getSelection() ?? null)
          : null;
      requestPageReload();
    }
  }, [applySavedPage, navigate, reloadUnreachable, requestPageReload]);

  refreshNow.current = refreshFromDisk;
  useEffect(() => {
    const timer = window.setInterval(() => void refreshFromDisk(), 2000);
    return () => window.clearInterval(timer);
  }, [refreshFromDisk]);

  /**
   * #89eck9ze: before reopening a live room that ended under the page, the page must hold the
   * latest saved state (the other device's end commit): never reopen from the stale live doc.
   * If disk has a newer version, reload/remount the page (the old editor then doesn't reopen);
   * otherwise the page already matches disk.
   */
  const refreshBeforeLiveReopen = useCallback(async (baseText?: string): Promise<boolean> => {
    const id = selectedRef.current;
    const loaded = pageRef.current;
    if (!id || !loaded || loaded.id !== id) return false;
    const logFailure = (code: string) => console.warn(`[gumply live] live_reopen_save_failed:${code}`);
    let list: PageMeta[];
    try {
      list = await api.listPages();
    } catch (error) {
      logFailure((error as { code?: unknown } | null)?.code as string ?? "refresh_failed");
      return false;
    }
    const meta = list.find((item) => item.id === id);
    if (!meta) return false;
    if (!liveReopenNeedsReload(loaded.updated, meta.updated)) return true;
    // Disk has a newer version (the other device's end commit). If the person has unsaved edits:
    // - only properties/title moved on disk (body equals the room's end text): safe to save B's
    //   body from the new version (the server keeps the disk's properties) — a real merge;
    // - the body differs too: do NOT bypass the outside-change check (no adopt/keep-mine). The
    //   normal save meets 409 and the person sees "changed on disk — Reload or Keep mine".
    const controls = documentControls();
    if (controls?.isDirty()) {
      let latest: Awaited<ReturnType<typeof api.getPage>>;
      try {
        latest = await api.getPage(id);
      } catch (error) {
        logFailure((error as { code?: unknown } | null)?.code as string ?? "refresh_failed");
        return false;
      }
      if (baseText !== undefined && samePageBody(latest.content, baseText)) {
        editorControls.current?.mergePropertiesVersion(meta.updated);
        return true;
      }
      return false;
    }
    if (controls?.freeze) {
      controls.freeze();
      reloadFrozen.current = { id, controls };
    }
    const active = document.activeElement;
    restoreSelection.current =
      active instanceof HTMLElement && active.closest('[data-testid="editor-content"]')
        ? (editorControls.current?.getSelection() ?? null)
        : null;
    requestPageReload();
    return false;
  }, [requestPageReload]);

  // Initial load: the server seeds a fresh vault; open its Welcome page once.
  // Otherwise open the first root page.
  useEffect(() => {
    if (initialLoadStarted.current) return;
    initialLoadStarted.current = true;
    void (async () => {
      // On a cold dev start the API may still be booting behind the Vite proxy.
      // Retry briefly instead of leaving the app on an empty shell.
      let list = await loadPages();
      for (let attempt = 0; !list && attempt < 4; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
        list = await loadPages();
      }
      if (!list) return;

      // Consume even when a hash is present so it never leaks into a later load.
      const newVaultPage = consumeNewVaultPage();
      // #efti9z82: the desktop's crash page cannot write this tab's session
      // storage, so its Reload loads `?landing=1`; that is the same one-shot
      // landing request, and the parameter is stripped from the address.
      const landingQuery = takeLandingQueryRequest(window.location.search);
      if (landingQuery.requested) {
        window.history.replaceState(null, "", `${window.location.pathname}${landingQuery.search}${window.location.hash}`);
      }
      // #e6zd94ma: after a render crash, this start opens the landing page
      // instead of a chosen startup page (which may be the page that crashed).
      const landingRequested = takeLandingPageRequest() || landingQuery.requested;

      if (list.length === 0) return;
      // The user already went somewhere (a page, the graph, Conflicts, the Trash): the
      // startup doesn't take them away. Checked again after the awaits below: a click on
      // Graph while they ran used to be overridden by the landing page (#s3sszwux side find).
      const userWentElsewhere = () =>
        selectedRef.current !== null ||
        isGraphHash(window.location.hash) ||
        isGalleryHash(window.location.hash) ||
        isConflictsHash(window.location.hash) ||
        trashRouteFromHash(window.location.hash) !== null;
      if (userWentElsewhere()) return;

      // v0.9 F (#if236h9k): what opens on startup is a per-device setting, per vault.
      const vault = await api.health().then((health) => health.vaultPath, () => "");
      const ids = new Set(list.filter((item) => item.kind !== "folder").map((item) => item.id));
      let chosen = vault ? loadStartupPage(vault) : null;
      // #chbpc9yb: renamed outside Gumply since: the server redirects the old id (#3c444g85).
      if (vault && chosen !== null && !ids.has(chosen) && loadStartupMode() === "page" && !isBoardId(chosen) && !isBaseId(chosen)) {
        const renamed = await api.getPage(chosen).then((found) => found.id, () => null);
        if (renamed !== null && renamed !== chosen && ids.has(renamed)) {
          saveStartupPage(vault, renamed);
          chosen = renamed;
        }
      }
      const landing = chooseLandingPage(list, null);
      const choice = landingRequested && landing
        ? { kind: "page" as const, id: landing }
        : startupTarget({
            ids,
            newVaultPage,
            mode: loadStartupMode(),
            chosen,
            last: vault ? loadLastPage(vault) : null,
            fallback: landing,
          });
      if (userWentElsewhere()) return;
      if (choice.kind === "daily") {
        // Opened interactively, once per launch: today's note, made if missing (as Obsidian does).
        if (!startupDailyDone) {
          startupDailyDone = true;
          // As `openToday`, but it doesn't take the user away from where they went while the
          // daily note was fetched (or made): the same race as the landing page (#gy6red24).
          try {
            const result = await api.dailyNote(todayDay());
            if (result.created) await loadPages();
            if (userWentElsewhere()) return;
            if (window.innerWidth <= 900) setSidebarOpen(false);
            navigate(result.page.id);
          } catch (error) {
            setActionError(errorMessage(error));
          }
          return;
        }
      }
      const target = choice.kind === "page" ? choice.id : chooseLandingPage(list, newVaultPage);
      if (!target) return;
      // Only a page is prefetched: a board or a database view loads through
      // its own endpoint, and `GET /pages/<id>` would 404 (#39mbij4a).
      if (!isBoardId(target) && !isBaseId(target)) {
        const request = api.getPage(target);
        // A failure is handled where the request is used (the load effect).
        request.catch(() => undefined);
        landingPageRequest.current = { id: target, request };
      }
      focusBodyAfterOpen.current = target === newVaultPage;
      navigate(target, true);
    })();
  }, [loadPages, navigate]);

  // v0.9 F: remember the last opened page or board, per device and vault, for startup.
  useEffect(() => {
    if (!vaultPath || !selectedId) return;
    if (!pagesRef.current.some((item) => item.id === selectedId && item.kind !== "folder")) return;
    saveLastPage(vaultPath, selectedId);
  }, [vaultPath, selectedId, pages]);

  useEffect(() => {
    const onHashChange = () => {
      setSelectedId(pageIdFromHash(window.location.hash));
      setGraphOpen(isGraphHash(window.location.hash));
      setGalleryOpen(isGalleryHash(window.location.hash));
      setImageTarget(imageFromHash(window.location.hash));
      setConflictsOpen(isConflictsHash(window.location.hash));
      const trash = trashRouteFromHash(window.location.hash);
      setTrashRoute(trash);
      // Back/forward or a typed `#trash`: show the trash as it is now.
      if (trash && !trash.trashId) void loadTrash();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [loadTrash]);

  // #6iqdzmnp: a gallery click opens the page at the image. The editor reveals
  // it (opening any closed Gumply toggle around it, view state only). Retry
  // briefly while the editor mounts.
  useEffect(() => {
    if (imageTarget === null || !page) return;
    let cancelled = false;
    let timer = 0;
    let attempts = 0;
    const reveal = (): boolean => {
      if (cancelled) return false;
      const controls = editorControls.current;
      if (!controls || controls.pageId !== page.id) return false;
      if (!controls.revealImage(imageTarget)) return false;
      // Done: don't scroll again when an autosave updates the page object.
      setImageTarget(null);
      return true;
    };
    const tryReveal = () => {
      if (reveal()) return;
      if (attempts++ < 20) {
        timer = window.setTimeout(tryReveal, 100);
        return;
      }
      // A cover image has no node in the body: the page already opened at the top.
      if (!cancelled) setImageTarget(null);
    };
    const frame = window.requestAnimationFrame(() => window.requestAnimationFrame(tryReveal));
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [imageTarget, page]);

  // The trash count in the sidebar, and whether this is the desktop app.
  useEffect(() => {
    void loadTrash();
    api.health().then(
      (health) => {
        setDesktop(health.desktop === true);
        setDesktopApp(health.desktop === true);
      },
      () => undefined,
    );
  }, [loadTrash]);

  // Fetch the graph and dialog code in the background once startup is done.
  useEffect(() => preloadWhenIdle(), []);

  useEffect(() => writeRightPanel(rightPanel), [rightPanel]);

  useEffect(() => {
    if (selectedId) setLastPageId(selectedId);
  }, [selectedId]);

  // Load the selected page; ignore stale responses when the user clicks fast.
  useEffect(() => {
    if (followedRename.current !== null) {
      const followed = followedRename.current;
      followedRename.current = null;
      if (followed === selectedId && pageRef.current?.id === selectedId && pageReload === lastPageReload.current) {
        // Same page under its new id: it is still the loaded one.
        loadedSelection.current = selectedId;
        return;
      }
    }
    lastPageReload.current = pageReload;
    // Opening another page starts a new session: old rename keys must not make
    // a different page that reuses a freed id look like the same editor. A
    // reload of the same page keeps its key, or the "loading" render below
    // would remount the editor early and use up the caret to restore.
    if (selectedId !== loadedSelection.current) sessionKeys.current.clear();
    loadedSelection.current = selectedId;
    setSaveState("idle");
    // #2dkakces: a Reload froze another page's editor, and a different page opens instead: give
    // it its input back; never retired, its saver still counts.
    const frozen = reloadFrozen.current;
    if (frozen && frozen.id !== selectedId) {
      reloadFrozen.current = null;
      frozen.controls.thaw?.();
    }

    if (!selectedId) {
      setPage(null);
      setPageStatus("idle");
      return;
    }
    // D33: a plain folder has no file to load; FolderView is built from the tree.
    if (pagesRef.current.some((item) => item.id === selectedId && item.kind === "folder")) {
      setPage(null);
      setPageStatus("idle");
      return;
    }

    let cancelled = false;
    setPageStatus("loading");

    if (isBaseId(selectedId)) {
      api
        .getBase(selectedId)
        .then((loaded) => {
          if (cancelled) return;
          if (loaded.meta.id !== selectedId) {
            navigate(loaded.meta.id, true);
            return;
          }
          setBaseDoc(loaded);
          setPage(boardAsPage(loaded.meta));
          setPageStatus("ready");
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setPage(null);
          setBaseDoc(null);
          setPageStatus(isNotFound(error) ? "error" : "unreachable");
        });
      return () => {
        cancelled = true;
      };
    }

    if (isBoardId(selectedId)) {
      api
        .getBoard(selectedId)
        .then((loaded) => {
          if (cancelled) return;
          if (loaded.meta.id !== selectedId) {
            // D20: an old id resolves to the renamed board; follow it.
            navigate(loaded.meta.id, true);
            return;
          }
          setBoardDoc(loaded);
          setPage(boardAsPage(loaded.meta));
          setPageStatus("ready");
          // Reload / external change: remount the board on the fresh document.
          if (reloadEditorAfterFetch.current) {
            reloadEditorAfterFetch.current = false;
            setEditorRevision((value) => value + 1);
          }
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setPage(null);
          setBoardDoc(null);
          setPageStatus(isNotFound(error) ? "error" : "unreachable");
        });
      return () => {
        cancelled = true;
      };
    }

    const landing = landingPageRequest.current;
    landingPageRequest.current = null;
    const request = landing?.id === selectedId ? landing.request : api.getPage(selectedId);
    request
      .then((loaded) => {
        if (cancelled) return;
        if (loaded.id !== selectedId) {
          // D20: an old id resolves to the renamed page; follow it.
          navigate(loaded.id, true);
          return;
        }
        setPage(loaded);
        setPageStatus("ready");
        // Remount the editor once fresh content has arrived (D12 link rewrite,
        // or a manual refresh) so TipTap doesn't keep stale text.
        if (reloadEditorAfterFetch.current) {
          reloadEditorAfterFetch.current = false;
          // #2dkakces: the editor a Reload froze goes now; its text is in History.
          const frozen = reloadFrozen.current;
          if (frozen?.id === loaded.id) {
            reloadFrozen.current = null;
            frozen.controls.retire?.();
          }
          setEditorRevision((value) => value + 1);
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // #2dkakces: the page didn't come back: the frozen editor takes input again, its saver counted.
        const frozen = reloadFrozen.current;
        if (frozen?.id === selectedId) {
          reloadFrozen.current = null;
          frozen.controls.thaw?.();
        }
        setPage(null);
        setPageStatus(isNotFound(error) ? "error" : "unreachable");
      });

    return () => {
      cancelled = true;
    };
  }, [selectedId, pageReload, navigate]);

  // Reload, close and quit never lose the last edits (D14 §7, #3t6v62cb):
  // pending saves go out as keepalive requests; the browser only asks
  // "Leave site?" when they can't (too big, a conflict, a failed save).
  useEffect(() => installUnloadGuards(), []);

  // backlinks follow the open page and refresh after a successful save.
  useEffect(() => {
    if (!selectedId || pageStatus !== "ready") return;
    void loadBacklinks(selectedId);
  }, [selectedId, pageStatus, loadBacklinks]);

  useEffect(() => {
    if (saveState !== "saved" || !selectedId) return;
    void loadBacklinks(selectedId);
  }, [saveState, selectedId, loadBacklinks]);

  /**
   * #ifcn6pvx: a palette command that opened a view (`> trash`, conflicts,
   * graph…) left focus on <body>, so the next Tab went into the sidebar. A few
   * frames on, if nothing took focus (dialogs and editors do it themselves),
   * the view's heading gets it, else the main area.
   */
  const focusViewIfLost = useCallback(() => {
    let frames = 0;
    const check = () => {
      frames += 1;
      const active = document.activeElement;
      // Focus can still sit on what the command is replacing (the editor of the
      // page it leaves) for a few frames: keep watching for about half a second.
      const lost = !active || active === document.body || !active.isConnected;
      if (!lost || frames < 4) {
        if (frames < 30) window.requestAnimationFrame(check);
        return;
      }
      focusMainRegion();
    };
    window.requestAnimationFrame(check);
  }, []);

  /** #ifcn6pvx: where the caret was on each page, so coming back from Cmd+K puts it there again. */
  const lastCaret = useRef(new Map<PageId, number>());
  const rememberCaret = useCallback(() => {
    const controls = editorControls.current;
    const selection = controls?.getSelection();
    if (controls && selection) lastCaret.current.set(controls.pageId, selection.to);
  }, []);

  const handleOpen = useCallback(
    (id: PageId) => {
      setAutoFocusTitle(true);
      setPendingHeading(null);
      setPendingReveal(null);
      setDeletedOnDisk(null);
      if (window.innerWidth <= 900) setSidebarOpen(false);
      if (id === selectedRef.current) {
        // Re-clicking the open page refreshes it (e.g. links rewritten elsewhere), typing saved first.
        void reloadOpenPage.current("refresh");
        return;
      }
      rememberCaret();
      navigate(id);
    },
    [navigate, requestPageReload, rememberCaret],
  );

  const handleCreate = useCallback(
    async (parentId: PageId | null) => {
      setActionError(null);
      setAutoFocusTitle(true);
      if (window.innerWidth <= 900) setSidebarOpen(false);
      try {
        const created = await api.createPage({ title: t("defaults.untitledPage"), parentId });
        await loadPages();
        navigate(created.id);
      } catch (error) {
        setActionError(errorMessage(error));
      }
    },
    [loadPages, navigate],
  );

  /** §3.5: a new website page — ask for the URL, title it after the host. */
  const handleCreateWebsite = useCallback(
    async (parentId: PageId | null, url: string) => {
      setActionError(null);
      if (window.innerWidth <= 900) setSidebarOpen(false);
      try {
        const address = new URL(url);
        const created = await api.createPage({ title: address.hostname, parentId });
        await api.updatePage(created.id, { properties: { set: { "gumply-web": address.href } } });
        await loadPages();
        setAutoFocusTitle(true);
        setEditTitleId(created.id);
        navigate(created.id);
      } catch (error) {
        setActionError(errorMessage(error));
      }
    },
    [loadPages, navigate],
  );

  /**
   * spec/whiteboard §4: + → New whiteboard, ⋯ → Add whiteboard inside, Cmd+K.
   * New whiteboard and Add whiteboard inside open the template gallery first.
   */
  const handleCreateBoard = useCallback(
    async (parentId: PageId | null, title?: string, templateId: BoardTemplateId | null = null) => {
      setActionError(null);
      setAutoFocusTitle(true);
      if (window.innerWidth <= 900) setSidebarOpen(false);
      try {
        const created = await createBoardFile(parentId, title, templateId);
        await loadPages();
        setEditTitleId(created.meta.id);
        navigate(created.meta.id);
      } catch (error) {
        setActionError(errorMessage(error));
      }
    },
    [loadPages, navigate],
  );

  /**
   * #7prbquxu (spec/database-tables §1): "New database": an empty table with its own
   * rows folder (People.base next to People/), its title open for naming.
   */
  const handleCreateDatabase = useCallback(
    async (parentId: PageId | null) => {
      setActionError(null);
      setAutoFocusTitle(true);
      if (window.innerWidth <= 900) setSidebarOpen(false);
      try {
        const created = await api.createBase({ title: newBaseTitle(), parentId, rows: true, viewName: t("bases.newViewName.table") });
        await loadPages();
        setEditTitleId(created.meta.id);
        navigate(created.meta.id);
      } catch (error) {
        setActionError(errorMessage(error));
      }
    },
    [loadPages, navigate],
  );

  /** D34: "New view of pages…" (was "New database view"): a table of the folder it's created in. */
  /**
   * #7prbquxu phase 4 (spec/database-tables §3): "Show rows in the sidebar" writes the marker's showRows (only
   * that line, from the base's version), and the tree follows the listing.
   */
  const handleToggleRows = useCallback(
    async (baseId: PageId, shown: boolean) => {
      try {
        const doc = await api.getBase(baseId);
        await api.saveBase(baseId, { config: withRowsShown(doc.config, shown), expectedUpdated: doc.meta.updated });
        await loadPages();
      } catch (error) {
        setActionError(errorMessage(error));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const handleCreateBase = useCallback(
    async (parentId: PageId | null, title?: string) => {
      setActionError(null);
      setAutoFocusTitle(true);
      if (window.innerWidth <= 900) setSidebarOpen(false);
      try {
        const created = await api.createBase({
          title: title ?? newBaseTitle(),
          viewName: t("bases.newViewName.table"),
          parentId,
          ...(parentId ? { source: { folder: parentId } } : {}),
        });
        await loadPages();
        if (!title) setEditTitleId(created.meta.id);
        navigate(created.meta.id);
      } catch (error) {
        setActionError(errorMessage(error));
      }
    },
    [loadPages, navigate],
  );

  // D26: the desktop app's native menu (New page, New whiteboard, Search)
  // sends the same commands as the in-app buttons and shortcuts.
  useEffect(() => {
    const onCommand = (event: Event) => {
      // #snuin2ja: registry ids (and the older ids an older desktop shell sends).
      const command = (event as CustomEvent<unknown>).detail;
      if (typeof command === "string") runCommandRef.current?.(command);
    };
    window.addEventListener("gumply:command", onCommand);
    // Toasts from parts of the editor that don't see the app (#5dpxwac4).
    const onToast = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: unknown; icon?: unknown }>).detail;
      if (typeof detail?.message === "string") setToast({ message: detail.message, icon: detail.icon === "link" ? "link" : "info" });
    };
    window.addEventListener("gumply:toast", onToast);
    return () => {
      window.removeEventListener("gumply:command", onCommand);
      window.removeEventListener("gumply:toast", onToast);
    };
  }, [handleCreate, openSearch]);

  /**
   * ⋯ → Duplicate (#ux5cukze): "<Title> copy" next to the original (D20 name;
   * sub-pages aren't copied). A board copies its whole canvas. The copy opens
   * with its title selected, ready to rename.
   */
  const handleDuplicate = useCallback(
    async (id: PageId) => {
      const meta = pages.find((item) => item.id === id);
      if (!meta) return;
      setActionError(null);
      setAutoFocusTitle(true);
      const title = t("sidebar.copyTitle", { title: meta.title });
      try {
        // Unsaved edits in the open document go into the copy too.
        if (id === selectedRef.current) await documentControls()?.flush();
        let createdId: PageId;
        if (isBase(meta)) {
          const original = await api.getBase(id);
          const created = await api.createBase({ title, parentId: meta.parentId, viewName: t("bases.newViewName.table") });
          await api.saveBase(created.meta.id, { config: original.config, expectedUpdated: created.meta.updated });
          createdId = created.meta.id;
        } else if (isBoard(meta)) {
          const original = await api.getBoard(id);
          const created = await api.createBoard({ title, parentId: meta.parentId, ...(meta.icon ? { icon: meta.icon } : {}) });
          // The server re-applies the copy's own title and icon on save.
          await api.saveBoard(created.meta.id, {
            board: original.board,
            expectedUpdated: created.meta.updated,
            ...(meta.icon ? { icon: meta.icon } : {}),
          });
          createdId = created.meta.id;
        } else {
          const original = await api.getPage(id);
          const created = await api.createPage({
            title,
            parentId: meta.parentId,
            content: original.content,
            ...(meta.icon ? { icon: meta.icon } : {}),
          });
          createdId = created.id;
          // plan/page-ink: a duplicate carries the drawing too (best effort). This
          // duplicate remaps the page itself; the helper loops over more pairs if
          // a duplicate ever brings sub-pages with it.
          await copyInkForDuplicates(api, [{ from: id, to: createdId }]);
        }
        await loadPages();
        setEditTitleId(createdId);
        navigate(createdId);
      } catch (error) {
        setActionError(errorMessage(error));
      }
    },
    [pages, loadPages, navigate],
  );

  // --- templates and daily notes (v0.7 C, #5hrsrqsj) ---

  useEffect(() => {
    api
      .dailySettings()
      .then(setDailySettings)
      .catch(() => undefined);
  }, []);

  /** Today in the sidebar, Cmd+K and Ctrl/Cmd+Shift+D: open (or make) today's note. */
  const openToday = useCallback(async () => {
    setActionError(null);
    if (window.innerWidth <= 900) setSidebarOpen(false);
    try {
      const result = await api.dailyNote(todayDay());
      if (result.created) await loadPages();
      navigate(result.page.id);
    } catch (error) {
      setActionError(errorMessage(error));
    }
  }, [loadPages, navigate]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey || layoutKey(event) !== "d") return;
      if (pendingDelete || movingId || shortcutsOpen || searchOpen || templatePicker) return;
      // Browsers use it for "bookmark all tabs": ours wins inside the app.
      event.preventDefault();
      void openToday();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openToday, pendingDelete, movingId, shortcutsOpen, searchOpen, templatePicker]);

  // v0.8 D1: Ctrl/Cmd+Shift+O toggles the outline (ours wins inside the app); Ctrl/Cmd+Alt+O where a browser keeps it.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.code !== "KeyO") return;
      if (!(event.shiftKey !== event.altKey)) return;
      if (pendingDelete || movingId || shortcutsOpen || searchOpen || templatePicker) return;
      event.preventDefault();
      toggleRightPanel("outline");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleRightPanel, pendingDelete, movingId, shortcutsOpen, searchOpen, templatePicker]);

  /** `/template` in the open page: pick, then fill (empty page) or insert at the caret. */
  const insertTemplate = useCallback((request: PageTemplateRequest) => {
    const open = pageRef.current;
    if (!open) return;
    setTemplatePicker({ mode: "insert", pageId: open.id, title: open.title, request });
  }, []);

  const pickTemplate = useCallback(
    async (template: PageMeta) => {
      const picker = templatePicker;
      setTemplatePicker(null);
      if (!picker) return;
      setActionError(null);
      try {
        if (picker.mode === "new") {
          // Named after the template; opens with the title selected to rename.
          const created = await api.createPage({ title: template.title, parentId: picker.parentId, template: template.id });
          await loadPages();
          setAutoFocusTitle(true);
          setEditTitleId(created.id);
          navigate(created.id);
          return;
        }
        if (picker.request.empty) {
          // Body and missing properties on the server, then show the result.
          await documentControls()?.flush();
          await api.applyTemplate(picker.pageId, template.id);
          requestPageReload();
          return;
        }
        const { content } = await api.renderTemplate(template.id, picker.title);
        picker.request.insert(content);
      } catch (error) {
        setActionError(errorMessage(error));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [templatePicker, loadPages, navigate, requestPageReload],
  );

  const dailyNav = useMemo(
    () => (dailySettings && page ? dailyNeighbours(documentPages, dailySettings, page.id) : null),
    [dailySettings, documentPages, page],
  );

  /** ⋯ → Copy link (#ux5cukze): `[[Title]]`, or `[[Map.canvas|Map]]` for a board. */
  const handleCopyLink = useCallback(
    async (id: PageId) => {
      const meta = pages.find((item) => item.id === id);
      if (!meta) return;
      // A board's link always names its file (`[[Map.canvas|Map]]`, v1.7).
      const link = formatWikilink(meta, documentPages);
      try {
        await navigator.clipboard.writeText(link);
        setToast({ message: t("sidebar.linkCopied"), icon: "link" });
      } catch {
        setActionError(t("sidebar.copyLinkBlocked"));
      }
    },
    [pages, documentPages],
  );

  /**
   * `/whiteboard`, a missing embed's Create, and `/template`: a board inside
   * the open page; the editor embeds it (D30). `/template` opens the gallery
   * first and resolves to null on Cancel (spec/v0-6 §D).
   */
  const createBoardForLink = useCallback(
    async (options: { title?: string; pickTemplate?: boolean } = {}): Promise<PageMeta | null> => {
      const parentId = selectedRef.current;
      let templateId: BoardTemplateId | null = null;
      if (options.pickTemplate) {
        const picked = await new Promise<BoardTemplateId | null | undefined>((resolve) =>
          setGalleryParent({ parentId, resolve }),
        );
        if (picked === undefined) return null;
        templateId = picked;
      }
      try {
        const created = await createBoardFile(parentId, options.title, templateId);
        await loadPages();
        return created.meta;
      } catch (error) {
        setActionError(errorMessage(error));
        return null;
      }
    },
    [loadPages],
  );

  /** `/database` (D34): a database view inside the open page, of that page's sub-pages. */
  const createBaseInPage = useCallback(async (): Promise<PageMeta | null> => {
    const parentId = selectedRef.current;
    try {
      const created = await api.createBase({
        title: newBaseTitle(),
        viewName: t("bases.newViewName.table"),
        parentId,
        ...(parentId ? { source: { folder: parentId } } : {}),
      });
      await loadPages();
      return created.meta;
    } catch (error) {
      setActionError(errorMessage(error));
      return null;
    }
  }, [loadPages]);

  /** D13: open a result from the quick switcher. */
  const openSearchResult = useCallback(
    (id: PageId, revealText?: string) => {
      dismissSearch();
      // #rfg9y92w: a body match opens at its phrase (a page only: a board or
      // base has no text to scroll to).
      const reveal =
        revealText && revealText.length > 0 && !isBaseId(id) && !isBoardId(id)
          ? { pageId: id, query: revealText, token: (revealToken.current += 1) }
          : null;
      const scheduleClear = (pending: PendingReveal) => {
        window.setTimeout(
          () => setPendingReveal((current) => (current?.token === pending.token ? null : current)),
          4000,
        );
      };
      // #ifcn6pvx: the palette gives focus to what it opened, never to <body>
      // (where the next Tab went into the sidebar tree). A board focuses its
      // canvas when ready (handleBoardReady); a base its first control.
      if (isBaseId(id)) focusBaseAfterOpen.current = id;
      else if (!isBoardId(id)) {
        const controls = editorControls.current;
        if (id === selectedRef.current && controls?.pageId === id) {
          if (reveal) {
            // Already open: reveal here instead of restoring the old caret.
            setPendingReveal(reveal);
            scheduleClear(reveal);
            return;
          }
          // The page that is open: back into it at its caret, as Esc does. No
          // reload (that's a tree re-click's job): it would reset the caret.
          const selection = controls.getSelection();
          window.requestAnimationFrame(() => (selection ? controls.focusAt(selection.to) : controls.focusBody()));
          return;
        }
        // A reveal sets its own caret; the remembered caret would fight it.
        if (!reveal) paletteFocus.current = { id, until: Date.now() + 3000 };
      }
      handleOpen(id);
      if (reveal) {
        setPendingReveal(reveal);
        scheduleClear(reveal);
      }
    },
    [dismissSearch, handleOpen, rememberCaret],
  );

  // A base opened from the palette: its first control, once the view is drawn.
  useEffect(() => {
    const id = focusBaseAfterOpen.current;
    if (id === null || selectedId !== id) return;
    let tries = 0;
    let timer = 0;
    const tick = () => {
      const target = document.querySelector<HTMLElement>(
        '[data-testid="base-view"] :is(button, input, select, textarea, [tabindex="0"]):not([disabled])',
      );
      if (target) {
        focusBaseAfterOpen.current = null;
        target.focus({ preventScroll: true });
      } else if ((tries += 1) < 60) timer = window.setTimeout(tick, 50);
      else focusBaseAfterOpen.current = null;
    };
    timer = window.setTimeout(tick, 0);
    return () => window.clearTimeout(timer);
  }, [selectedId]);

  /** D13: `Create “X”` in the quick switcher — top level, like New page. */
  const createSearchPage = useCallback(
    (title: string) => {
      dismissSearch();
      setActionError(null);
      setAutoFocusTitle(true);
      void (async () => {
        try {
          const created = await api.createPage({ title });
          await loadPages();
          navigate(created.id);
        } catch (error) {
          setActionError(errorMessage(error));
        }
      })();
    },
    [dismissSearch, loadPages, navigate],
  );

  /** `Create whiteboard “X”` in the quick switcher. */
  const createSearchBoard = useCallback(
    (title: string) => {
      dismissSearch();
      void handleCreateBoard(null, title);
    },
    [dismissSearch, handleCreateBoard],
  );

  const handleGraphCreatePage = useCallback(
    async (title: string) => {
      setActionError(null);
      try {
        const created = await api.createPage({ title });
        await loadPages();
        navigate(created.id);
      } catch (error) {
        setActionError(errorMessage(error));
      }
    },
    [loadPages, navigate],
  );

  const openWikiLink = useCallback(
    async (link: { targetTitle: string; heading: string; from?: string }) => {
      // From the page the link is written in: a same-named page in its folder wins (#35e42m7v).
      const resolved = resolveWikilink(link.targetTitle, documentPages, link.from ?? page?.id);
      // v1.35 (#xgnvipyd): `[[Old]]` while a rename of Old is still rewriting links: open the renamed page, never create a new Old.
      const renamedTo = resolved ? null : renamedTargetFor(link.targetTitle);
      if (renamedTo) {
        setPendingHeading(link.heading.length > 0 ? { pageId: renamedTo, heading: link.heading } : null);
        if (renamedTo === selectedRef.current) requestPageReload();
        else navigate(renamedTo);
        return;
      }

      if (!resolved) {
        try {
          const created = await api.createPage({
            title: link.targetTitle,
            parentId: page?.parentId ?? null,
          });
          focusBodyAfterOpen.current = true;
          setPendingHeading(null);
          await loadPages();
          navigate(created.id);
        } catch (error) {
          setActionError(errorMessage(error));
        }
        return;
      }

      setPendingHeading(
        link.heading.length > 0 ? { pageId: resolved.id, heading: link.heading } : null,
      );
      if (resolved.id === selectedRef.current) void reloadOpenPage.current("refresh");
      else navigate(resolved.id);
    },
    [documentPages, page, loadPages, navigate, requestPageReload],
  );

  /** `Create “X”` in the `[[` menu: create but stay on the current page. */
  const createLinkedPage = useCallback(
    (title: string) => {
      void (async () => {
        try {
          await api.createPage({ title, parentId: page?.parentId ?? null });
          await loadPages();
        } catch (error) {
          setActionError(errorMessage(error));
        }
      })();
    },
    [page, loadPages],
  );

  const handleHeadingResult = useCallback((found: boolean) => {
    setPendingHeading(null);
    if (!found) setToast({ message: t("page.headingNotFound"), icon: "info" });
  }, []);

  /**
   * #ekp8ns58 (A): the one place that reloads the open page after a rename rewrote its own body. The
   * rename calls it, and so does the editor when it drops a save typed during that rename (it had the
   * old links), so a drop never happens without a reload. Text kept in History gets a notice.
   */
  const ownRewriteReload = useRef<Promise<void> | null>(null);
  const reloadAfterOwnRewrite = useCallback((renamedId: PageId) => {
    // Both callers fire for one rename (the rename first, the dropped save a microtask later): one reload.
    if (ownRewriteReload.current) return;
    // The reload remounts the editor: put the caret back where the user is typing (as the disk poll's
    // reload does), or the keys typed next land on the title heading and are lost.
    const active = document.activeElement;
    const selection =
      active instanceof HTMLElement && active.closest('[data-testid="editor-content"]') ? (editorControls.current?.getSelection() ?? null) : null;
    // Keyed by the page's new id: the remounts are of it, while the selection may still name the old one.
    caretAfterOwnRewrite.current = selection ? { id: renamedId, to: selection.to, until: Date.now() + 3_000 } : null;
    const running = reloadOpenPage.current("replace").then((kept) => {
      if (!kept) return;
      setToast({
        message: t("save.typedDuringRename"),
        icon: "info",
        actionLabel: t("save.openHistory"),
        undo: async () => {
          const meta = pagesRef.current.find((item) => item.id === renamedId);
          if (meta) setHistoryTarget(meta);
        },
      });
    });
    ownRewriteReload.current = running.finally(() => {
      ownRewriteReload.current = null;
    });
  }, [t]);

  const handleRename = useCallback(
    async (id: PageId, title: string) => {
      setActionError(null);
      // Optimistic: show the new title right away. With D20 the rename also
      // moves the file, and a stale title in the header meanwhile would be
      // the base of the next edit (ArrowUp straight back into the title).
      const previousTitle = pages.find((item) => item.id === id)?.title ?? null;
      const showTitle = (value: string) => {
        setPages((list) => list.map((item) => (item.id === id ? { ...item, title: value } : item)));
        setPage((open) => (open && open.id === id ? { ...open, title: value } : open));
      };
      showTitle(title);
      try {
        // Flush body edits first: a pending autosave could otherwise overwrite
        // the server's link rewrite with stale `[[Old Title]]` text. Any open
        // page, not only the renamed one: the rewrite may change it too, and its
        // unsaved typing must be on disk before it does.
        if (id === selectedRef.current) await documentControls()?.flush();
        else await documentControls()?.flush().catch(() => undefined);
        // plan/page-ink: pending ink goes to the old id before the path changes.
        await flushAllSaves();

        renamesInFlight.current.add(id);
        renameEpoch.current += 1;
        let settle: (page: (Page & { rewrittenPages?: PageId[]; appliedInPlace?: boolean }) | null) => void = () => undefined;
        renameWaits.current.set(id, new Promise<(Page & { rewrittenPages?: PageId[]; appliedInPlace?: boolean }) | null>((resolve) => (settle = resolve)));
        setRenaming({ id, title: previousTitle ?? title, count: null });
        // How many pages link here (the link rewrites the server is doing), for the status.
        void api
          .backlinks(id)
          .then((links) => {
            const count = new Set(links.map((link) => link.page.id)).size;
            setRenaming((current) => (current && current.id === id ? { ...current, count } : current));
          })
          .catch(() => undefined);
        let updated: Page & { rewrittenPages?: PageId[]; ownRewriteFrom?: string };
        let appliedOwnInPlace = false;
        try {
          if (isBoardId(id)) {
            // A board's title is its file name: the server renames the file.
            const result = await api.saveBoard(id, { title });
            updated = { ...boardAsPage(result.meta), rewrittenPages: result.rewrittenPages };
          } else if (isBaseId(id)) {
            // So is a database view's (D34).
            const result = await api.saveBase(id, { title, force: true });
            updated = { ...boardAsPage(result.meta), rewrittenPages: result.rewrittenPages };
            if (id === selectedRef.current) setBaseDoc({ meta: result.meta, config: result.config });
          } else {
            updated = await api.updatePage(id, { title });
          }
          applySavedPage(id, updated);
          // #z9hufufn: the rename rewrote the open page's own body (`[[P/Sub]]` → `[[Q/Sub]]`, self-links):
          // the editor takes it in place, with anything typed meanwhile, before held saves go on (no
          // reload, no remount). If it can't carry it over whole, the reload below does it as before.
          const ownRewritten = (updated.rewrittenPages?.includes(updated.id) ?? false) && typeof updated.content === "string";
          const controls = editorControls.current;
          if (ownRewritten && controls && (controls.pageId === id || controls.pageId === updated.id)) {
            // Held saves stay held until it has run (it may wait for an IME composition to end).
            appliedOwnInPlace = await controls.applyOwnRewrite(updated.content, updated.updated, updated.ownRewriteFrom);
          }
          settle(appliedOwnInPlace ? { ...updated, appliedInPlace: true } : updated);
        } finally {
          settle(null);
          renameWaits.current.delete(id);
          setRenaming((current) => (current && current.id === id ? null : current));
          renamesInFlight.current.delete(id);
          renameEpoch.current += 1;
        }

        // D12/D23: refetch the open page when the server rewrote it. Under a
        // renamed parent the open sub-page has a new id (D20) by now.
        const open = selectedRef.current;
        const openNow =
          open !== null && open.startsWith(`${id}/`)
            ? `${updated.id}${open.slice(id.length)}`
            : open;
        // The renamed page itself is the live editor: never reload it. Nor one
        // with unsaved text (typed during the rename): a reload would drop it.
        if (open !== id && openPageNeedsReload(updated.rewrittenPages, openNow, updated.id)) {
          void reloadOpenPage.current("auto");
        }
        // #ekp8ns58: the rename rewrote the renamed page's OWN body (links into its moved folder,
        // `[[P/Sub]]` → `[[Q/Sub]]`). The editor took the answer's version but still holds the old text,
        // so its next save would pass the version check and silently put the old links back (D37).
        // Reload it; text typed during the rename is kept in History first ("replace").
        if (!appliedOwnInPlace && (open === id || open === updated.id) && (updated.rewrittenPages?.includes(updated.id) ?? false)) {
          reloadAfterOwnRewrite(updated.id);
        }
        // The per-page Website | Notes switch follows the page's new id.
        moveWebPageMode(id, updated.id);
        // #78iuh2u8: the sidebar's rename keeps focus on the row, whose id follows the title (D20).
        return updated.id;
      } catch (error) {
        if (previousTitle !== null) showTitle(previousTitle);
        setActionError(errorMessage(error));
        void loadPages();
        return null;
      }
    },
    [applySavedPage, loadPages, pages, reloadAfterOwnRewrite, requestPageReload],
  );

  // v0.7 A (D34): properties are saved like any page edit: the editor's
  // pending text first, then a conditional PUT of just the property change.
  // One property save at a time: each sends the version the previous one made.
  const propertySaves = useRef<Promise<unknown>>(Promise.resolve());
  // A patch, or a function computing it when its turn comes (from the page as
  // it is then; null = nothing to save).
  type QueuedPatch = PropertiesPatch | (() => PropertiesPatch | null);
  const savePropertiesRef = useRef<(patch: QueuedPatch) => Promise<boolean>>(async () => false);
  const handlePropertiesChange = useCallback((patch: QueuedPatch): Promise<boolean> => {
    const run = () => savePropertiesRef.current(patch);
    const next = propertySaves.current.then(run, run);
    propertySaves.current = next;
    return next;
  }, []);
  savePropertiesRef.current = async (queued: QueuedPatch): Promise<boolean> => {
    {
      // #im3em6tq: never against a rename of this page in flight; after it, the id and version are the new ones.
      // React may not have re-rendered yet, so use the rename's own id and version.
      const renaming = selectedRef.current ? waitForRename(selectedRef.current) : null;
      const renamed = renaming ? await renaming : null;
      const id = renamed?.id ?? selectedRef.current;
      if (!id || isBoardId(id)) return false;
      const patch = typeof queued === "function" ? queued() : queued;
      if (!patch) return true;
      setActionError(null);
      try {
        await editorControls.current?.flush();
        const current = pageRef.current;
        // A sub-page moved with its parent keeps its version (renamed.updated is null then).
        const expectedUpdated = renamed ? (renamed.updated ?? current?.updated) : current?.id === id ? current.updated : undefined;
        const updated = await api.updatePage(id, {
          properties: patch,
          ...(expectedUpdated ? { expectedUpdated } : {}),
        });
        ownSaves.record(updated.id, expectedUpdated, updated.updated);
        applySavedPage(id, updated);
        return true;
      } catch (error) {
        setActionError(errorMessage(error));
        return false;
      }
    }
  };

  const handleSetPropertyType = useCallback(async (key: string, type: PropertyType) => {
    const id = selectedRef.current;
    setActionError(null);
    // The row switches to the new type's editor at once; the server confirms.
    setPage((previous) =>
      previous && previous.id === id && previous.properties
        ? { ...previous, properties: previous.properties.map((item) => (item.key === key ? { ...item, type } : item)) }
        : previous,
    );
    try {
      const before = pageRef.current?.properties?.find((item) => item.key === key);
      await api.setPropertyType(key, type);
      if (!id) return;
      // Types are vault-wide: take this page's types from the server. Only the types (#uyd7nsct):
      // this read can be answered with a value from before a save that landed meanwhile, and
      // putting that value back lost the save (the conversion below then wrote the old value over
      // it). Values come from the save queue's own answers.
      const fresh = await api.getPage(id);
      // Only the type: everything else a property carries (its value, the tags hint parsed from that
      // value, editable) comes from the value, and the page's own value is the newest one.
      const freshTypes = new Map((fresh.properties ?? []).map((item) => [item.key, item.type] as const));
      setPage((previous) =>
        previous && previous.id === fresh.id && previous.properties
          ? {
              ...previous,
              properties: previous.properties.map((item) => {
                const freshType = freshTypes.get(item.key);
                return freshType && freshType !== item.type ? { ...item, type: freshType } : item;
              }),
            }
          : previous,
      );
      // This page's value follows when it converts cleanly ("2" → 2, a
      // single value → a list): only that line is written. Other pages keep
      // theirs, as in Obsidian; a value that doesn't convert shows a hint.
      // Decided when its turn in the save queue comes, from the value then:
      // a value typed meanwhile (already in the new shape) is never
      // overwritten by the old one converted.
      await handlePropertiesChange(() => {
        const now = (pageRef.current?.id === id ? pageRef.current?.properties : undefined)?.find((item) => item.key === key) ?? before;
        if (!now?.editable) return null;
        const converted = convertPropertyValue(type, now.value);
        return converted === undefined ? null : { set: { [key]: converted } };
      });
    } catch (error) {
      setActionError(errorMessage(error));
    }
  }, [handlePropertiesChange]);

  const handleSetIcon = useCallback(async (icon: string | null) => {
    const id = selectedRef.current;
    if (!id) return;
    setActionError(null);
    // #guukhtxx: in the same queue as the property saves. The icon PUT is
    // unconditional and advances the version, so a property added right after it
    // must go out after this answer, from the version it made (not a stale one).
    const run = async () => {
      try {
        // Also takes the new `updated`, so the next autosave isn't a 409.
        if (isBoardId(id)) applySavedPage(id, boardAsPage((await api.saveBoard(id, { icon })).meta));
        else applySavedPage(id, await api.updatePage(id, { icon }));
      } catch (error) {
        setActionError(errorMessage(error));
      }
    };
    const next = propertySaves.current.then(run, run);
    propertySaves.current = next;
    await next;
  }, [applySavedPage]);

  const performDelete = useCallback(
    async (id: PageId, withRows = false, source: DeleteSource = "api") => {
      setActionError(null);

      const wasBoard = isBoardId(id);
      const wasBase = isBaseId(id);
      // #g2zntfs8: deleting the open page (or one containing it) must not lose
      // the typing still waiting for autosave. Flush first, so the Trash copy
      // holds every word; then, once it is gone, retire the pending/failed
      // save so nothing retries against a page that no longer exists.
      const current = selectedRef.current;
      const deletingOpen = current !== null && isSelfOrDescendant(id, current);
      // The same controls for both steps: if the user opens another page while
      // this flush runs, its editor must not be checked or retired instead.
      const deletingControls = deletingOpen ? documentControls() : null;
      if (deletingControls) {
        // #g2zntfs8 review: flush() never rejects (a failure is kept as pending),
        // so ask isDirty afterwards. Deleting then would trash the older text and
        // retire() would drop the unsaved words silently: keep the page instead.
        await deletingControls.flush().catch(() => undefined);
        if (deletingControls.isDirty()) {
          setActionError(t("delete.unsavedNotDeleted"));
          return;
        }
      }
      try {
        const result = await api.deletePage(id, { ...(withRows ? { withRows: true } : {}), source });
        // Only this editor: if the user opened another page while it flushed,
        // that page's pending save must not be retired. (Words typed during the
        // DELETE request are lost by the retired 404 save; the page is going.)
        if (deletingControls && current === selectedRef.current) deletingControls.retire?.();
        const nextId = focusAfterDelete(pages, id);
        const list = await loadPages();

        if (current && isSelfOrDescendant(id, current)) {
          const fallback = list ? (buildPageTree(list)[0]?.page.id ?? null) : null;
          const target = nextId && list?.some((item) => item.id === nextId) ? nextId : fallback;
          setAutoFocusTitle(false);
          navigate(target, true);
        }

        moveFocus(nextId);
        void loadTrash();
        const trashId = result.trashId;
        setToast({
          // #959nz9nr: with its rows, the database went; without them, only its view (the rows stay as a folder).
          message: wasBoard ? t("delete.boardDeleted") : wasBase ? t(withRows ? "bases.deletedDatabase" : "bases.deleted") : t("delete.pageDeleted"),
          icon: "trash",
          undo: trashId
            ? async () => {
                try {
                  const restored = await api.restoreTrash(trashId);
                  await loadPages();
                  void loadTrash();
                  setAutoFocusTitle(true);
                  navigate(restored.id);
                } catch (error) {
                  setActionError(errorMessage(error));
                }
              }
            : undefined,
        });
      } catch (error) {
        setActionError(errorMessage(error));
      }
    },
    [pages, loadPages, loadTrash, navigate, moveFocus],
  );

  // --- trash (#ppag3ugh) ---
  const restoreFromTrash = useCallback(
    async (item: TrashItem, openId?: PageId) => {
      setActionError(null);
      try {
        const result = await api.restoreTrash(item.trashId);
        await loadPages();
        await loadTrash();
        // A restore that changed the name or moved the page to the top level
        // says where it went; "Open" takes the user there (the new place can
        // be hard to find by hand).
        const explained = result.movedToTopLevel || result.renamed;
        setToast({
          message: restoredMessage(item, result),
          icon: "info",
          ...(explained
            ? {
                actionLabel: t("common.open"),
                undo: async () => {
                  setAutoFocusTitle(false);
                  navigate(result.id);
                },
              }
            : {}),
        });
        if (openId !== undefined) {
          setAutoFocusTitle(false);
          // A folder (D33) opens its first page until folders are tree items.
          const target =
            item.kind === "folder" && openId === item.id
              ? (result.restored.find((meta) => meta.parentId === result.id)?.id ?? result.restored[0]?.id ?? null)
              : restoredId(item, result, openId);
          if (target) navigate(target);
          else navigateTrash();
        }
      } catch (error) {
        setActionError(errorMessage(error));
        void loadTrash();
      }
    },
    [loadPages, loadTrash, navigate],
  );

  const confirmTrashAction = useCallback(async () => {
    const pending = trashConfirm;
    setTrashConfirm(null);
    if (!pending) return;
    setActionError(null);
    try {
      if (pending.kind === "forever") {
        await api.deleteTrashed(pending.item.trashId);
        setToast({ message: t("trash.deletedForever", { title: trashTitle(pending.item) }), icon: "trash" });
        // A trashed page that is gone now: back to the list.
        if (trashRoute?.trashId === pending.item.trashId) navigateTrash();
      } else {
        const { deleted } = await api.emptyTrash();
        setToast({ message: t("trash.deletedItemsForever", { count: deleted }), icon: "trash" });
      }
    } catch (error) {
      setActionError(errorMessage(error));
    }
    await loadTrash();
  }, [trashConfirm, trashRoute, navigateTrash, loadTrash]);

  const requestDelete = useCallback(
    (id: PageId, source: DeleteSource = "api") => {
      const target = pages.find((item) => item.id === id);
      if (!target) return;
      // D33: a folder asks first when it holds anything (pages, boards or
      // other files, at any depth); an empty one goes straight to the trash.
      // #7prbquxu phase 4: a database with its own rows asks whether they go too (an empty one takes its folder along).
      if (target.kind === "base" && target.rowsFolder) {
        const ask = databaseDeleteAsk(pages, target);
        if (ask === null) void performDelete(id, true, source);
        else setPendingDelete({ page: target, subPages: 0, rows: ask.rows, otherFiles: ask.otherFiles, source });
        return;
      }
      if (target.kind === "folder") {
        const contents = folderContents(pages, id);
        if (contents.pages + contents.boards + contents.otherFiles > 0) {
          setPendingDelete({ page: target, subPages: 0, body: folderDeleteBody(contents), source });
          return;
        }
      } else {
        // #ci6y7ke3: the dialog says what goes, and deleting takes the whole
        // subtree, so count every descendant, not only the direct children.
        const subPages = deleteSubPageCount(pages, id, target.childCount);
        if (subPages > 0) {
          setPendingDelete({ page: target, subPages, source });
          return;
        }
      }
      void performDelete(id, false, source);
    },
    [pages, performDelete],
  );

  const cancelDelete = useCallback(() => {
    const pending = pendingDelete;
    setPendingDelete(null);
    if (pending) moveFocus(pending.page.id);
  }, [pendingDelete, moveFocus]);

  const confirmDelete = useCallback(
    (withRows: boolean) => {
      const pending = pendingDelete;
      if (!pending) return;
      setPendingDelete(null);
      void performDelete(pending.page.id, pending.rows !== undefined && withRows, pending.source ?? "api");
    },
    [pendingDelete, performDelete],
  );

  /** Focus a page row if it is still rendered (after a move). */
  const focusPageRow = useCallback((id: PageId) => {
    window.requestAnimationFrame(() => {
      for (const item of document.querySelectorAll<HTMLElement>("[data-page-id]")) {
        if (item.dataset.pageId === id) {
          item.focus();
          return;
        }
      }
    });
  }, []);

  /** Moves change path-based ids; keep the open page (or a moved ancestor) open. */
  const followMovedPage = useCallback(
    (oldId: PageId, newId: PageId) => {
      followInStorage(oldId, newId);
      const current = selectedRef.current;
      if (current === null) return;
      if (current !== oldId && !current.startsWith(`${oldId}/`)) return;
      navigate(`${newId}${current.slice(oldId.length)}`, true);
    },
    [navigate],
  );

  /** #9bx3aznb: rename a tag in every page and board, after the open editor has saved. */
  const handleRenameTag = useCallback(
    async (from: string, to: string) => {
      setTagRename(null);
      setActionError(null);
      // The open editor saves first. If it still can't (e.g. a conflict),
      // its file is skipped and reported, never overwritten.
      const saved = await flushAllSaves();
      const open = selectedRef.current;
      try {
        const result = await api.renameTag(from, to, !saved && open !== null ? [open] : []);
        await loadPages();
        if (open !== null && result.rewrittenPages.includes(open)) void reloadOpenPage.current("auto");
        const skipped = result.skippedPages.length;
        setToast({
          message: [
            t("tags.renamed", { from, to, count: result.renamed }),
            ...(skipped > 0 ? [t("tags.skipped", { count: skipped })] : []),
          ].join(". "),
          icon: "info",
        });
      } catch (error) {
        setActionError(errorMessage(error));
        void loadPages();
      }
    },
    [loadPages, requestPageReload],
  );

  const handleMove = useCallback(
    async (id: PageId, parentId: PageId | null, focusAfter = false) => {
      setActionError(null);
      // A move changes path-based ids; flush pending edits against the old id
      // first so a late autosave cannot 404 after the page has moved.
      const open = selectedRef.current;
      if (open === id || (open !== null && open.startsWith(`${id}/`))) {
        await documentControls()?.flush();
      }
      // plan/page-ink: pending ink goes to the old id before the path changes.
      await flushAllSaves();
      const previousParent = pages.find((page) => page.id === id)?.parentId ?? null;
      try {
        const moved = await api.movePage(id, parentId);
        await loadPages();
        moveWebPageMode(id, moved.id);
        followMovedPage(id, moved.id);
        if (focusAfter) focusPageRow(moved.id);
        // Dropping onto the current parent is a no-op: don't claim it moved.
        if (moved.id !== id) {
          setToast({
            message: moveToastMessage(pages, parentId),
            icon: "move",
            undo: async () => {
              try {
                const restored = await api.movePage(moved.id, previousParent);
                await loadPages();
                moveWebPageMode(moved.id, restored.id);
                followMovedPage(moved.id, restored.id);
              } catch (error) {
                setActionError(errorMessage(error));
                void loadPages();
              }
            },
          });
        }
      } catch (error) {
        setActionError(errorMessage(error));
        void loadPages();
      }
    },
    [pages, loadPages, followMovedPage, focusPageRow],
  );

  const startMove = useCallback((id: PageId) => setMovingId(id), []);

  const cancelMove = useCallback(() => {
    const id = movingId;
    setMovingId(null);
    if (id) focusPageRow(id);
  }, [movingId, focusPageRow]);

  const chooseMoveTarget = useCallback(
    (parentId: PageId | null) => {
      const id = movingId;
      setMovingId(null);
      if (id) void handleMove(id, parentId, true);
    },
    [movingId, handleMove],
  );

  const handleRetry = useCallback(() => {
    void (async () => {
      const list = await loadPages();
      if (!list || list.length === 0) return;
      if (selectedRef.current === null) {
        const first = buildPageTree(list)[0]?.page.id ?? null;
        if (first) navigate(first, true);
      }
    })();
  }, [loadPages, navigate]);

  const handleOpenLink = useCallback(
    (link: { targetTitle: string; heading: string; from?: string }) => {
      void openWikiLink(link);
    },
    [openWikiLink],
  );

  const handleEditorReady = useCallback((controls: EditorControls) => {
    editorControls.current = controls;
    setOutlineTick((value) => value + 1);
    const fromPalette = paletteFocus.current;
    const caret = caretAfterOwnRewrite.current;
    if (caret && caret.id === controls.pageId && Date.now() < caret.until) {
      // Kept for the page's next mount too (see caretAfterOwnRewrite); expires on its own.
      controls.focusAt(caret.to);
    } else if (fromPalette && fromPalette.id === controls.pageId && Date.now() < fromPalette.until) {
      paletteFocus.current = null;
      focusBodyAfterOpen.current = false;
      const caret = lastCaret.current.get(controls.pageId);
      if (caret !== undefined) controls.focusAt(caret);
      else controls.focusBody();
    } else if (focusBodyAfterOpen.current) {
      focusBodyAfterOpen.current = false;
      controls.focusBody();
    } else if (restoreSelection.current) {
      const position = restoreSelection.current.to;
      restoreSelection.current = null;
      controls.focusAt(position);
    }
  }, []);

  const handleStartBody = useCallback(() => {
    const controls = editorControls.current;
    // The editor of a just-opened page may not be ready yet: focus on ready.
    if (!controls || controls.pageId !== selectedRef.current) {
      focusBodyAfterOpen.current = true;
      return;
    }
    controls.focusBody();
  }, []);

  // ArrowUp / Backspace at the top of the body moves to the title (#d636gdxx).
  const [titleFocusSignal, setTitleFocusSignal] = useState(0);
  // Synchronous on purpose (with PageHeader's layout effect): keys typed right
  // after ArrowUp must reach the title, not the body (#d636gdxx follow-up).
  const handleExitTop = useCallback(
    () => flushSync(() => setTitleFocusSignal((value) => value + 1)),
    [],
  );

  /** #2xx3uae4: Retry gives the keys back to the editor first (as Keep mine does), then saves. */
  const handleRetrySave = useCallback(() => {
    const editor = isBoardId(selectedRef.current) ? null : editorControls.current;
    if (editor) {
      const selection = editor.getSelection();
      editor.focusAt(selection ? selection.to : 0);
    } else {
      document.querySelector<HTMLElement>('[data-testid="board"]')?.focus({ preventScroll: true });
    }
    const controls = documentControls();
    if (controls?.retrySave) void controls.retrySave();
    else void controls?.flush();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** #tefrwj7j: show `images` in the one in-app viewer, at `index`. */
  const openImageViewer = useCallback((images: ViewerImage[], index: number) => {
    if (images.length === 0) return;
    setImageViewer({ images, index: Math.min(Math.max(index, 0), images.length - 1) });
  }, []);

  /**
   * Open an image from the open page: the page's own image blocks in document
   * order, or the one image when it is a plain link (no block). When the
   * clicked element is known, its position picks the index, so a page holding
   * the same image twice opens at the one that was clicked.
   */
  const openPageImage = useCallback(
    (src: string, element?: Element | null) => {
      if (!src) return;
      const root = document.querySelector<HTMLElement>('[data-testid="editor-content"]');
      const images = pageViewerImages(root);
      const byElement = pageViewerImageIndex(root, element);
      const index = byElement !== -1 ? byElement : images.findIndex((image) => sameImageSrc(image.src, src));
      if (index === -1) openImageViewer([{ src, name: fileNameFromSrc(src) }], 0);
      else openImageViewer(images, index);
    },
    [openImageViewer],
  );

  /** The Gallery's viewer: its current filtered tile order. */
  const openGalleryImage = useCallback(
    (path: string, order: readonly GalleryItem[]) => {
      const images = galleryViewerImages(order, fileUrl);
      openImageViewer(images, Math.max(0, images.findIndex((image) => image.path === path)));
    },
    [openImageViewer],
  );

  const goToImageViewerPage = useCallback(
    (image: ViewerImage) => {
      setImageViewer(null);
      if (image.page) openFromGallery(image.page.id, image.path ?? "");
    },
    [openFromGallery],
  );

  /** A board card's target: a page or board opens here, images in the viewer, other files in a tab. */
  const openVaultPath = useCallback(
    (path: string) => {
      const id = idFromVaultPath(path);
      if (id === null) {
        const url = fileUrl(path);
        if (isImagePath(path)) openImageViewer([{ src: url, name: fileNameFromSrc(path) }], 0);
        else window.open(url, "_blank", "noopener,noreferrer");
        return;
      }
      if (pages.some((item) => item.id === id)) handleOpen(id);
      else setToast({ message: t("page.noLongerExists"), icon: "info" });
    },
    [pages, handleOpen, openImageViewer],
  );

  const handleBoardSaved = useCallback(
    (meta: PageMeta, savedId: PageId) => {
      const before = pageRef.current;
      if (before && before.id === savedId) ownSaves.record(meta.id, before.updated, meta.updated);
      applySavedPage(savedId, boardAsPage(meta));
    },
    [applySavedPage, ownSaves],
  );

  const editTitleRef = useRef(editTitleId);
  editTitleRef.current = editTitleId;
  /** #pypzxe6i: "Export as image…" on a board that wasn't open yet: its dialog opens once the board is ready. */
  const pendingBoardExport = useRef<PageId | null>(null);
  // Gone elsewhere before the board was ready (@opus-editor): the request lapses, so opening that board later doesn't
  // pop the dialog up unasked.
  useEffect(() => {
    if (pendingBoardExport.current !== null && pendingBoardExport.current !== selectedId) pendingBoardExport.current = null;
  }, [selectedId]);
  const exportBoard = useCallback(
    (id: PageId) => {
      if (selectedRef.current === id && boardControls.current) {
        boardControls.current.openExport();
        return;
      }
      pendingBoardExport.current = id;
      navigate(id);
    },
    [navigate],
  );
  const handleBoardReady = useCallback((controls: BoardViewControls) => {
    boardControls.current = controls;
    setOutlineTick((value) => value + 1);
    if (pendingBoardExport.current !== null && pendingBoardExport.current === selectedRef.current) {
      pendingBoardExport.current = null;
      controls.openExport();
      return;
    }
    // An existing board: put focus on the canvas so its shortcuts (N, V,
    // Delete…) work right away instead of landing in the title or the tree.
    if (editTitleRef.current !== null && editTitleRef.current === selectedRef.current) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('[data-testid^="page-rename-input-"]')) return;
    document.querySelector<HTMLElement>('[data-testid="board"]')?.focus({ preventScroll: true });
  }, []);

  // "New" lasts only while that board stays open.
  useEffect(() => {
    if (editTitleId !== null && selectedId !== editTitleId) setEditTitleId(null);
  }, [selectedId, editTitleId]);

  const boardPageOptions = useMemo(
    () =>
      documentPages
        .filter((item) => item.id !== selectedId)
        .map((item) => ({
          path: vaultPathOf(item),
          title: item.title,
          // Live page cards reload their preview when this moves (W2b).
          updated: item.updated,
          ...(item.icon ? { icon: item.icon } : {}),
        })),
    [documentPages, selectedId],
  );

  const restoreDeletedPage = useCallback(async () => {
    const loaded = deletedOnDisk ?? pageRef.current;
    if (!loaded) return;
    const controls = editorControls.current;
    // Where the caret was before the click moved focus to the banner button.
    const selection = controls?.getSelection() ?? null;
    try {
      // Inside the try: getMarkdown can refuse (throw) rather than write a lone surrogate.
      const content = controls?.getMarkdown() ?? loaded.content;
      const created = await api.createPage({
        title: loaded.title,
        parentId: loaded.parentId,
        content,
        icon: loaded.icon,
      });
      // The editor already shows this text: keep it mounted. Point it at the
      // new file (version, and id if the old one was taken meanwhile) instead
      // of reloading, so nothing typed is lost and the next save isn't a 409.
      applySavedPage(loaded.id, created);
      if (controls && controls.pageId === loaded.id) {
        await controls.adoptRecreatedFile(created.id, created.updated);
      }
      setDeletedOnDisk(null);
      setActionError(null);
      void loadPages();
      // The Restore button is gone with the banner; put focus back where the
      // user was typing.
      const now = editorControls.current;
      if (now && selection) now.focusAt(selection.to);
      else now?.focusBody();
    } catch (error) {
      setActionError(errorMessage(error));
    }
  }, [deletedOnDisk, loadPages, applySavedPage]);

  const handleConflictBackup = useCallback((path: string | null, merged?: { links: number; titles: string[] }) => {
    // N10 (#5pgmziyc): Keep mine kept the user's text plus a rename's new links; say so.
    const newest = merged?.titles[merged.titles.length - 1];
    const links = !merged || merged.links <= 0
      ? null
      : newest
        ? t(merged.links > 1 ? "page.conflictKeptLinksMany" : "page.conflictKeptLinks", { title: newest })
        : t("page.conflictKeptLinksUntitled");
    const kept = path ? t("page.conflictKept", { path }) : null;
    // "Other version kept in …" has no full stop of its own; it gets one before a second sentence.
    const message = kept && links ? `${/[.!?…]$/.test(kept) ? kept : `${kept}.`} ${links}` : (kept ?? links);
    if (message) setToast({ message, icon: "info" });
  }, []);

  const dismissToast = useCallback(() => setToast(null), []);

  const goToWelcome = useCallback(() => {
    const welcome = pages.find((item) => item.title.trim().toLowerCase() === "welcome");
    if (welcome) navigate(welcome.id);
    else navigate(null);
  }, [pages, navigate]);

  /** The vault's synced name, or its folder's. */
  const vaultFolder = vaultName(vaultPath ?? startupVaultPath ?? "");
  const syncVaultName = sync?.vaultName ?? vaultFolder;
  const showingPage = selectedId !== null && page !== null && page.id === selectedId;
  // D43 + plan/sync §13.3 U6: copies (orphans too), attachment copies and backups for the sidebar count.
  const pageCopies = useMemo(() => pages.filter((item) => item.conflictOf !== undefined).length, [pages]);
  const conflictCount = pageCopies + otherConflicts;
  const selectedMeta = useMemo(() => (selectedId ? (pages.find((item) => item.id === selectedId) ?? null) : null), [pages, selectedId]);

  useEffect(() => {
    const onCompare = (event: Event) => {
      const detail = (event as CustomEvent<{ copyId?: unknown; copyPath?: unknown }>).detail;
      const target = liveCompareTarget(pages, selectedMeta, detail);
      if (target) setHistoryTarget(target);
    };
    window.addEventListener("gumply:live-compare", onCompare);
    return () => window.removeEventListener("gumply:live-compare", onCompare);
  }, [pages, selectedMeta]);
  const showingCopy = showingPage && typeof selectedMeta?.conflictOf === "string";
  const showingBoard = showingPage && isBoardId(page.id) && boardDoc !== null;
  const showingBase = showingPage && isBaseId(page.id) && baseDoc !== null && baseDoc.meta.id === page.id;
  const outlineSource = useMemo<OutlineSource | null>(
    () => {
      void outlineTick;
      if (!showingPage) return null;
      if (showingBase) return { kind: "none" };
      if (showingBoard) {
        const controls = boardControls.current;
        if (!controls) return null;
        return {
          kind: "board",
          entries: () => framesOutline(controls.frames()),
          subscribe: controls.subscribe,
          reveal: (entry) => controls.zoomToFrame(entry.key),
          focusBack: () => document.querySelector<HTMLElement>('[data-testid="board"]')?.focus({ preventScroll: true }),
        };
      }
      const controls = editorControls.current;
      if (!controls || controls.pageId !== page.id) return null;
      return {
        kind: "page",
        entries: controls.outline,
        subscribe: controls.subscribeOutline,
        element: (entry) => controls.headingElement(entry.pos),
        reveal: (entry) => controls.revealHeading(entry.pos),
        focusBack: () => {
          const selection = controls.getSelection();
          controls.focusAt(selection ? selection.to : 0);
        },
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [outlineTick, showingPage, showingBase, showingBoard, page?.id],
  );
  const movingPage = movingId ? (pages.find((item) => item.id === movingId) ?? null) : null;
  // v0.7 F (#385sexd6): cover and background, Markdown pages only.
  const showingNote = showingPage && !isBoardId(page.id) && !isBaseId(page.id);
  const look = useMemo(() => pageLook(showingNote ? page?.properties : undefined), [showingNote, page?.properties]);
  // #6vgk9krn: the Background picker previews without writing; undefined = no preview.
  const [backgroundPreview, setBackgroundPreview] = useState<PageBackground | null | undefined>(undefined);
  const shownLook = useMemo(
    () => (backgroundPreview === undefined ? look : { ...look, background: backgroundPreview }),
    [look, backgroundPreview],
  );
  useEffect(() => {
    setBackgroundPreview(undefined);
  }, [selectedId]);

  const serverError = listStatus === "error" && pages.length === 0;
  const breadcrumb = selectedId ? pageTrail(pages, selectedId) : [];

  // B4: Cmd+K / File menu → Import from Notion: into the open folder, or the open page's folder.
  const importDefaultTarget =
    selectedFolder ?? (page?.parentId ? (pages.find((item) => item.id === page.parentId) ?? null) : null);
  // G1: Cmd+K → Export page as HTML, for the open page (not a board or a database view).
  const openPageMeta =
    page && page.id === selectedId ? (pages.find((item) => item.id === page.id && (item.kind ?? "page") === "page") ?? null) : null;
  // D41 + N1 (#kw8th869): Cmd+K → Show page history, for the open page, board or database view.
  const openHistoryMeta =
    page && page.id === selectedId
      ? (pages.find((item) => item.id === page.id && ((item.kind ?? "page") === "page" || item.kind === "whiteboard" || item.kind === "base")) ?? null)
      : null;

  // v0.9 H (#snuin2ja): every action in Cmd+K, from one registry (lib/commands.ts).
  // The open page, board or base is what page commands act on.
  // A view (Trash, graph, Conflicts) in front means no page is in view.
  const pageInView = showingPage && trashRoute === null && !graphOpen && !galleryOpen && !conflictsOpen;
  const commandPage = pageInView ? selectedMeta : null;
  const commandContext: CommandContext = {
    page: commandPage,
    editor: pageInView && showingNote && !showingCopy,
    board: pageInView && showingBoard,
    desktop: updates !== null,
  };
  const commandHandlers: CommandHandlers = {
    "page.rename": () => {
      if (commandPage) setTitleFocusSignal((value) => value + 1);
    },
    "page.duplicate": () => {
      if (commandPage) void handleDuplicate(commandPage.id);
    },
    "page.copy-link": () => {
      if (commandPage) void handleCopyLink(commandPage.id);
    },
    "page.move": () => {
      if (commandPage) startMove(commandPage.id);
    },
    "page.open-window": () => {
      if (commandPage) openInNewWindow(commandPage.id);
    },
    "page.add-page": () => {
      if (commandPage) void handleCreate(commandPage.id);
    },
    "page.add-board": () => {
      if (commandPage) setGalleryParent({ parentId: commandPage.id });
    },
    "page.add-base": () => {
      if (commandPage) void handleCreateBase(commandPage.id);
    },
    "page.show-rows": () => {
      if (commandPage) void handleToggleRows(commandPage.id, !commandPage.showRows);
    },
    "page.new-from-template": () => setTemplatePicker({ mode: "new", parentId: commandPage?.id ?? null }),
    "page.import-notion": () => setNotionImport({ target: importDefaultTarget }),
    "page.export-html": () => {
      if (openPageMeta) setExportTarget(openPageMeta);
    },
    "page.export-pdf": () => {
      if (openPageMeta) setPdfTarget(openPageMeta);
    },
    "page.export-board": () => {
      if (commandPage) exportBoard(commandPage.id);
    },
    "page.history": () => {
      if (openHistoryMeta) setHistoryTarget(openHistoryMeta);
    },
    "page.delete": () => {
      if (commandPage) requestDelete(commandPage.id, "palette");
    },
    "new.page": () => void handleCreate(null),
    "new.board": () => setGalleryParent({ parentId: null }),
    "new.database": () => void handleCreateDatabase(null),
    "new.website": () => setNewWebsiteParent({ parentId: null }),
    "new.base": () => void handleCreateBase(null),
    "new.page-from-template": () => setTemplatePicker({ mode: "new", parentId: null }),
    "new.board-from-template": () => setGalleryParent({ parentId: null }),
    "new.today": () => void openToday(),
    "view.outline": () => toggleRightPanel("outline"),
    "view.local-graph": () => toggleRightPanel("graph"),
    "view.search": () => openSearch(),
    "view.graph": () => navigateGraph(),
    "view.gallery": () => navigateGallery(),
    "view.trash": () => navigateTrash(),
    "view.conflicts": () => navigateConflicts(),
    "view.tags": () => {
      setSidebarOpen(true);
      window.dispatchEvent(new Event(SHOW_TAGS_EVENT));
    },
    "view.sidebar": () => setSidebarOpen((open) => !open),
    "view.vault-rail": () => setVaultRailOpen((open) => !open),
    "settings.theme-system": () => chooseTheme("system"),
    "settings.theme-light": () => chooseTheme("light"),
    "settings.theme-dark": () => chooseTheme("dark"),
    "settings.font-default": () => choosePageFont("default"),
    "settings.font-serif": () => choosePageFont("serif"),
    "settings.font-mono": () => choosePageFont("mono"),
    "settings.width-normal": () => choosePageWidth("normal"),
    "settings.width-wide": () => choosePageWidth("wide"),
    "settings.width-full": () => choosePageWidth("full"),
    "settings.language": () => setSettingsOpen(true),
    "settings.ai-apps": () => setMcpOpen(true),
    "settings.version-history": () => setHistorySettingsOpen(true),
    "settings.updates": () => setUpdatesOpen(true),
    "settings.open": () => setSettingsOpen(true),
    "board.fit": () => boardControls.current?.view("fit"),
    "board.zoom-in": () => boardControls.current?.view("in"),
    "board.zoom-out": () => boardControls.current?.view("out"),
    "board.zoom-reset": () => boardControls.current?.view("reset"),
    "help.shortcuts": () => setShortcutsOpen(true),
    // The desktop shell sends https: to the system browser; the web app opens a tab.
    "help.guide": () => void window.open(userGuideUrl(currentLanguage()), "_blank", "noopener"),
  };
  /** Run a command by id: a registry id, a desktop menu's older id, or a family member. */
  const runCommand = (id: string) => {
    if (id.startsWith("vault.switch:")) {
      void vaultRailCommand("vault.switch", { path: id.slice("vault.switch:".length) }).catch(() => undefined);
      return;
    }
    const known = isStaticCommandId(id) ? id : LEGACY_DESKTOP_IDS[id];
    if (known) {
      commandHandlers[known]();
      return;
    }
    if (id.startsWith("editor.insert.")) editorControls.current?.insertBlock(id.slice("editor.insert.".length));
    else if (id.startsWith("editor.turn-into.")) editorControls.current?.turnInto(id.slice("editor.turn-into.".length) as TurnIntoKind);
    else if (id.startsWith("board.tool.")) boardControls.current?.setTool(id.slice("board.tool.".length) as BoardToolId);
  };
  runCommandRef.current = runCommand;
  const paletteCommands = searchOpen
    ? availableCommands(commandContext, {
        modifier: currentModifierLabel(),
        insert: SLASH_ITEMS.map((item) => ({ key: item.key, label: item.title, keywords: item.keywords })),
        turnInto: TURN_INTO.map((item) => ({ key: item.kind, label: item.label })),
        boardTools: BOARD_TOOLS.map((item) => ({ key: item.tool, label: t(`board.tools.${item.tool}`) })),
        vaults: paletteVaults.map((vault) => ({ path: vault.path, name: vault.name })),
      })
    : [];

  // #h4tyk92t: the update notice and "Syncing changes…" live in the sidebar; while it's
  // closed (a narrow window), its toggle carries a quiet dot and says why.
  const updateKey = updateNoticeKey(updates);
  const sidebarNews = sidebarOpen ? null : updateKey !== null && updateKey !== hiddenUpdate ? "update" : vaultSyncing ? "syncing" : null;
  const sidebarToggleLabel = sidebarOpen
    ? t("sidebar.hide")
    : sidebarNews === "update"
      ? t("sidebar.showUpdate")
      : sidebarNews === "syncing"
        ? t("sidebar.showSyncing")
        : t("sidebar.show");

  return (
    <div className={`app${sidebarOpen ? "" : " sidebar-collapsed"}${vaultRailVisible ? " has-vault-rail" : ""}`}>
      <header className="topbar">
        <button
          type="button"
          className="icon-button sidebar-toggle"
          data-testid="sidebar-toggle"
          data-tooltip={sidebarToggleLabel}
          aria-label={sidebarToggleLabel}
          aria-pressed={sidebarOpen}
          onClick={() => setSidebarOpen((open) => !open)}
        >
          <Icon name="sidebar" size={17} />
          {sidebarNews ? <span className="sidebar-toggle-dot" aria-hidden="true" data-testid="sidebar-toggle-dot" data-news={sidebarNews} /> : null}
        </button>
        <span className="logo" aria-hidden="true">
          <Icon name="brand" size={18} />
        </span>
        <h1 className="app-name">Gumply</h1>
        {breadcrumb.length > 0 ? (
          <nav className="breadcrumb" aria-label={t("page.path")}>
            {breadcrumb.map((item, index) => (
              <span className="breadcrumb-item" key={item.id}>
                {index > 0 ? (
                  <span className="breadcrumb-sep" aria-hidden="true">
                    ›
                  </span>
                ) : null}
                <button
                  type="button"
                  className={`breadcrumb-crumb${index === breadcrumb.length - 1 ? " is-current" : ""}`}
                  aria-current={index === breadcrumb.length - 1 ? "page" : undefined}
                  onClick={() => handleOpen(item.id)}
                >
                  {item.icon ? <span className="breadcrumb-icon">{item.icon}</span> : null}
                  <span className="breadcrumb-text">{item.title}</span>
                </button>
              </span>
            ))}
          </nav>
        ) : null}
        <span className="topbar-spacer" />
        <VaultSwitcher />
        <SaveStatus
          state={saveState}
          reason={saveState === "error" ? saveErrorReason : null}
          onRetry={handleRetrySave}
          onReload={() => void handleConflictReload()}
          onKeepMine={() => void handleConflictKeepMine()}
        />
        <ThemeToggle />
        <SettingsMenu
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          onOpenMcp={() => setMcpOpen(true)}
          onOpenHistory={() => setHistorySettingsOpen(true)}
          {...(workerTransportEnabled() ? { onOpenAccount: () => setAccountOpen(true) } : {})}
          {...(updates ? { onOpenUpdates: () => setUpdatesOpen(true) } : {})}
          {...(sync
            ? {
                onOpenSync: openSync,
              }
            : {})}
          startupPage={{
            title: startupPageId ? (pages.find((item) => item.id === startupPageId)?.title ?? null) : null,
            // #chbpc9yb: chosen, but no longer in the vault (deleted, or renamed where we couldn't follow).
            missing: startupPageId !== null && listStatus === "ready" && !pages.some((item) => item.id === startupPageId),
            onChoose: () => setStartupPickerOpen(true),
          }}
        />
        <button
          type="button"
          className="icon-button"
          data-testid="shortcuts-button"
          data-tooltip={t("shortcuts.button")}
          aria-label={t("shortcuts.button")}
          onClick={() => setShortcutsOpen(true)}
        >
          <Icon name="keyboard" size={16} />
        </button>
      </header>

      <div
        className={`layout${!graphOpen && showingPage && rightPanel ? " layout-with-panel" : ""}`}
      >
        {vaultRailVisible ? <VaultRail onClose={() => setVaultRailOpen(false)} {...(sync ? { onSettings: openVaultSettings } : {})} /> : null}
        <Sidebar
          footer={<><UpdateNotice state={updates} hidden={hiddenUpdate} onHide={setHiddenUpdate} />{desktop ? <SyncStatus name={syncVaultName} onOpen={openVaultSettings} /> : <SyncStatus onOpen={openSync} />}{desktop && sync ? <SyncAccountButton state={sync} deviceRemoved={deviceRemoved} invites={syncInvites} onOpen={openSync} /> : null}</>}
          onCreateBoard={closingSidebar((parentId: PageId | null) => setGalleryParent({ parentId }))}
          onCreateBase={(parentId) => void handleCreateBase(parentId)}
          onToggleRows={(baseId, shown) => void handleToggleRows(baseId, shown)}
          onCreateDatabase={(parentId) => void handleCreateDatabase(parentId)}
          pages={pages}
          selectedId={selectedId}
          status={listStatus}
          error={listError}
          focusTarget={focusTarget}
          graphActive={graphOpen}
          galleryActive={galleryOpen}
          trashActive={trashRoute !== null}
          trashCount={trashItems ? trashedCount(trashItems) : 0}
          onTrash={closingSidebar(() => navigateTrash())}
          syncing={vaultSyncing}
          renaming={renaming ? { title: renaming.title, count: renaming.count } : null}
          conflictsActive={conflictsOpen}
          conflictsCount={conflictCount}
          onConflicts={closingSidebar(navigateConflicts)}
          onOpen={handleOpen}
          onCreate={(parentId) => void handleCreate(parentId)}
          onCreateWebsite={(parentId) => setNewWebsiteParent({ parentId })}
          onRename={handleRename}
          onDelete={(id, source) => requestDelete(id, source ?? "sidebar")}
          onMove={(id, parentId) => void handleMove(id, parentId)}
          onStartMove={startMove}
          onDuplicate={(id) => void handleDuplicate(id)}
          onCopyLink={(id) => void handleCopyLink(id)}
          onRetry={handleRetry}
          onSearch={closingSidebar(() => openSearch())}
          onGraph={closingSidebar(navigateGraph)}
          onGallery={closingSidebar(navigateGallery)}
          onOpenTag={closingSidebar(openTagSearch)}
          onRenameTag={setTagRename}
          onToday={() => void openToday()}
          onNewFromTemplate={closingSidebar((parentId: PageId | null) => setTemplatePicker({ mode: "new", parentId }))}
          onExportHtml={closingSidebar((id: PageId) => setExportTarget(pages.find((item) => item.id === id) ?? null))}
          onExportBoard={closingSidebar(exportBoard)}
          onImportNotion={closingSidebar((id: PageId) => setNotionImport({ target: pages.find((item) => item.id === id) ?? null }))}
          onExportPdf={closingSidebar((id: PageId) => setPdfTarget(pages.find((item) => item.id === id) ?? null))}
          onShowHistory={closingSidebar((id: PageId) => setHistoryTarget(pages.find((item) => item.id === id) ?? null))}
        />
        {/* Narrow windows: the sidebar is an overlay; tapping the page closes it. */}
        <div
          className="sidebar-scrim"
          data-testid="sidebar-scrim"
          aria-hidden="true"
          onClick={() => setSidebarOpen(false)}
        />

        <main className={`content${backgroundClass(shownLook.background)}`} style={backgroundStyle(shownLook)}>
          {deletedOnDisk ? (
            <div className="banner banner-error" role="alert" data-testid="deleted-on-disk-banner">
              <span>{t("page.deletedOnDisk")}</span>
              <button type="button" className="link-button" onClick={() => void restoreDeletedPage()}>
                {t("page.restore")}
              </button>
              <button
                type="button"
                className="banner-close"
                aria-label={t("common.dismiss")}
                onClick={() => setDeletedOnDisk(null)}
              >
                ×
              </button>
            </div>
          ) : actionError ? (
            <div className="banner banner-error" role="alert">
              <span>{actionError}</span>
              <button type="button" className="banner-close" aria-label={t("common.dismiss")} onClick={() => setActionError(null)}>
                ×
              </button>
            </div>
          ) : null}

          {conflictsOpen ? (
            <div className="editor-pane">
              <ConflictsView
                pages={pages}
                refreshKey={conflictsStamp}
                desktop={desktop}
                onOpen={handleOpen}
                onCompare={setCompareTarget}
                onResolve={handleResolveConflict}
                onNotACopy={handleNotACopy}
                onTrashFile={handleTrashConflictFile}
              />
            </div>
          ) : trashRoute?.trashId ? (
            <TrashedPageView
              trashId={trashRoute.trashId}
              id={trashRoute.id}
              pages={pages}
              desktop={desktop}
              onRestore={(item, openId) => void restoreFromTrash(item, openId)}
              onDeleteForever={(item) => setTrashConfirm({ kind: "forever", item })}
              onOpenTrash={() => navigateTrash()}
              onOpenChild={(item, id) => navigateTrash(item.trashId, id)}
              onOpenLink={handleOpenLink}
            />
          ) : trashRoute ? (
            <div className="editor-pane">
              <TrashView
                items={trashItems}
                error={trashError}
                desktop={desktop}
                onOpen={(item, id) => navigateTrash(item.trashId, id ?? null)}
                onRestore={(item) => void restoreFromTrash(item)}
                onDeleteForever={(item) => setTrashConfirm({ kind: "forever", item })}
                onEmpty={() => trashItems && setTrashConfirm({ kind: "empty", items: trashItems })}
                onRetry={() => void loadTrash()}
                onOrphanRestored={(id) => {
                  void loadPages().then(() => navigate(id));
                }}
              />
            </div>
          ) : galleryOpen ? (
            <GalleryView pages={pages} onOpenPage={openFromGallery} onOpenImage={openGalleryImage} />
          ) : graphOpen ? (
            <GraphView
              tagSlots={tagSlots}
              highlightId={lastPageId}
              onOpenPage={handleOpen}
              onOpenFile={openVaultPath}
              onCreatePage={handleGraphCreatePage}
              onNewPage={() => void handleCreate(null)}
            />
          ) : (
            <div
              className={`editor-pane${showingBoard ? " is-board" : showingBase ? " is-base" : ""}${showingNote && look.cover ? " has-cover" : ""}`}
              data-testid="editor"
            >
              {showingPage && selectedMeta && !showingCopy && (selectedMeta.conflicts || selectedMeta.conflictOf === null) ? (
                <ConflictBanner
                  meta={selectedMeta}
                  refreshKey={conflictsStamp}
                  onCompare={setCompareTarget}
                  onShowAll={navigateConflicts}
                  onResolve={handleResolveConflict}
                />
              ) : null}
              {serverError ? (
                <div className="empty-state" data-testid="server-error">
                  <span className="empty-state-icon" aria-hidden="true">
                    <Icon name="monitor" size={26} />
                  </span>
                  {/* Announced when it appears (WCAG 4.1.3, #jchhjepb); the sidebar's copy stays quiet. */}
                  <div role="alert" data-testid="server-error-message">
                    <h2>{serverDownMessage()}</h2>
                    <p>{t("errors.serverDownHint")}</p>
                  </div>
                  <button type="button" className="button-primary" onClick={handleRetry}>
                    {t("common.retry")}
                  </button>
                  <p className="empty-hint">
                    {t("errors.runDevBefore")}<code>npm run dev</code>{t("errors.runDevAfter")}
                  </p>
                </div>
              ) : selectedId === null && listStatus === "loading" ? (
                // #wbfync46: until the first list arrives the vault isn't known to be empty (a demo
                // being seeded, a slow start): say it's loading, never "No pages yet".
                <div className="empty-state" role="status" data-testid="pages-loading">
                  <h2>{t("sidebar.loading")}</h2>
                </div>
              ) : selectedId === null ? (
                <div className="empty-state" data-testid="empty-state">
                  <span className="empty-state-icon" aria-hidden="true">
                    <Icon name={documentPages.length === 0 ? "file" : "search"} size={26} />
                  </span>
                  <h2>{documentPages.length === 0 ? t("empty.noPages") : t("empty.noSelection")}</h2>
                  <p>
                    {documentPages.length === 0
                      ? t("empty.noPagesHint")
                      : t("empty.noSelectionHint")}
                  </p>
                  <button
                    type="button"
                    className="button-primary"
                    data-testid="empty-new-page"
                    onClick={() => void handleCreate(null)}
                  >
                    {t("sidebar.newPage")}
                  </button>
                </div>
              ) : showingCopy && selectedMeta ? (
                // D43: a conflict copy opens read-only; nothing it shows can write.
                <div className="conflict-copy-page" data-testid="conflict-copy-page">
                  <ConflictCopyBanner meta={selectedMeta} pages={pages} refreshKey={conflictsStamp} onCompare={setCompareTarget} onResolve={handleResolveConflict} />
                  {/* The copy's file name: it usually carries the page's own `title:`. */}
                  <h1 className="page-title">{fileNameOf(selectedMeta.id)}</h1>
                  <div className="conflict-copy-body">
                    {showingBoard && boardDoc ? (
                      // Lazy, like embeds and History: the board engine stays out of page startup (#evh35bn7).
                      <Suspense fallback={null}>
                        <LazyBoardPreview board={boardDoc.board} />
                      </Suspense>
                    ) : showingNote ? (
                      <Editor
                        key={`copy:${page.id}:${page.updated}`}
                        page={page}
                        pages={documentPages}
                        readOnly
                        onSaveState={noopSaveState}
                        onOpenLink={handleOpenLink}
                        onOpenImage={openPageImage}
                        onCreateLink={noopCreateLink}
                      />
                    ) : null}
                  </div>
                </div>
              ) : selectedFolder ? (
                <FolderView
                  folder={selectedFolder}
                  pages={pages}
                  onOpen={handleOpen}
                  onNewPage={(parentId) => void handleCreate(parentId)}
                  onNewBoard={(parentId) => void handleCreateBoard(parentId)}
                />
              ) : showingBase && baseDoc ? (
                <div className="base-page" data-testid="base-page">
                  <PageHeader
                    page={page}
                    autoFocusTitle={autoFocusTitle}
                    onRename={(title) => handleRename(page.id, title).then(() => undefined)}
                    onDelete={() => requestDelete(page.id, "header/menu")}
                    onStartBody={() => document.querySelector<HTMLElement>('[data-testid="base-view"] button')?.focus()}
                    editTitleOnOpen={editTitleId === page.id}
                    focusTitleSignal={titleFocusSignal}
                    sessionKey={sessionKeyOf(page.id)}
                  />
                  <BaseView
                    key={`${sessionKeyOf(page.id)}:${editorRevision}`}
                    baseId={page.id}
                    initial={baseDoc}
                    pages={pages}
                    refreshKey={pagesStamp}
                    onOpen={handleOpen}
                    onError={setActionError}
                    onSaved={(meta) => setPage((current) => (current && current.id === meta.id ? { ...current, updated: meta.updated } : current))}
                    onSaveState={setSaveState}
                    onReady={(controls) => {
                      baseControls.current = controls;
                    }}
                    onConflictBackup={handleConflictBackup}
                  />
                </div>
              ) : showingBoard && boardDoc ? (
                <div className="board-page" data-testid="board-page">
                  <PageHeader
                    page={page}
                    autoFocusTitle={autoFocusTitle}
                    localGraphOpen={localGraphOpen}
                    onToggleLocalGraph={() => toggleRightPanel("graph")}
                    outlineOpen={rightPanel === "outline"}
                    onToggleOutline={() => toggleRightPanel("outline")}
                    onRename={(title) => handleRename(page.id, title).then(() => undefined)}
                    onSetIcon={handleSetIcon}
                    onDelete={() => requestDelete(page.id, "header/menu")}
                    onStartBody={() => document.querySelector<HTMLElement>('[data-testid="board"]')?.focus()}
                    editTitleOnOpen={editTitleId === page.id}
                    focusTitleSignal={titleFocusSignal}
                    sessionKey={sessionKeyOf(page.id)}
                  />
                  <div className="board-page-canvas">
                    <BoardView
                      key={`${sessionKeyOf(page.id)}:${editorRevision}`}
                      boardId={page.id}
                      updated={page.updated}
                      initial={boardDoc}
                      pages={boardPageOptions}
                      onSaveState={setSaveState}
                      onSaveError={handleSaveError}
                      onSaved={handleBoardSaved}
                      onConflictBackup={handleConflictBackup}
                      onOpenFile={openVaultPath}
                      onReady={handleBoardReady}
                    />
                  </div>
                </div>
              ) : showingPage ? (
                <>
                  {!(websiteAddress && webMode === "website") ? (
                  <PageCover
                      key={sessionKeyOf(page.id)}
                      look={look}
                      pageId={page.id}
                      fileLinks={page.fileLinks}
                      pickerSignal={coverPickerSignal}
                      pickerAnchor={coverPickerAnchor}
                      onChange={handlePropertiesChange}
                    />
                  ) : null}
                  <PageHeader
                    page={page}
                    fallbackIcon={look.bannerIcon}
                    onAddCover={
                      look.cover
                        ? undefined
                        : (anchor) => {
                            setCoverPickerAnchor(anchor);
                            setCoverPickerSignal((value) => value + 1);
                          }
                    }
                    background={websiteAddress && webMode === "website" ? undefined : look.background}
                    onSetBackground={(background) => {
                      setBackgroundPreview(undefined);
                      void handlePropertiesChange(
                        background ? { set: { background: backgroundValue(background) } } : { remove: ["background"] },
                      );
                    }}
                    onPreviewBackground={setBackgroundPreview}
                    autoFocusTitle={autoFocusTitle}
                    localGraphOpen={localGraphOpen}
                    onToggleLocalGraph={() => toggleRightPanel("graph")}
                    outlineOpen={rightPanel === "outline"}
                    onToggleOutline={() => toggleRightPanel("outline")}
                    onRename={(title) => handleRename(page.id, title).then(() => undefined)}
                    onSetIcon={handleSetIcon}
                    onDelete={() => requestDelete(page.id, "header/menu")}
                    website={websiteAddress !== null}
                    onShowWebsite={() => setWebsitePrompt(true)}
                    onShowNormal={() => void handlePropertiesChange({ remove: ["gumply-web"] })}
                    onStartBody={handleStartBody}
                    // A duplicate opens with its title selected (#ux5cukze).
                    editTitleOnOpen={editTitleId === page.id ? true : undefined}
                    focusTitleSignal={titleFocusSignal}
                    sessionKey={sessionKeyOf(page.id)}
                    daily={
                      dailyNav
                        ? { previous: dailyNav.previous, next: dailyNav.next, onOpen: handleOpen }
                        : undefined
                    }
                  />
                  <PropertiesBlock
                    properties={page.properties ?? []}
                    onChange={handlePropertiesChange}
                    onSetType={handleSetPropertyType}
                  />
                  {websitePrompt ? (
                    <WebEmbedUrlDialog
                      onDone={(url) => {
                        setWebsitePrompt(false);
                        if (url) void handlePropertiesChange({ set: { "gumply-web": url } });
                      }}
                    />
                  ) : null}
                  {websiteAddress && webMode === "website" ? (
                    <WebsitePageView src={websiteAddress.href} mode={webMode} onMode={setWebMode} />
                  ) : (
                  <Editor
                      key={`${sessionKeyOf(page.id)}:${editorRevision}`}
                      page={page}
                      pages={documentPages}
                      onSaveState={setSaveState}
                      onSaveError={handleSaveError}
                      onSaved={handlePageSaved}
                      onOutsideAdopted={handleOutsideAdopted}
                      waitForRename={waitForRename}
                      onRenameRewroteOwn={reloadAfterOwnRewrite}
                      onConflictBackup={handleConflictBackup}
                      onReady={handleEditorReady}
                      onOpenLink={handleOpenLink}
                      onOpenImage={openPageImage}
                      onCreateLink={createLinkedPage}
                      headingToReveal={
                        pendingHeading && pendingHeading.pageId === page.id
                          ? pendingHeading.heading
                          : null
                      }
                      onHeadingResult={handleHeadingResult}
                      revealText={pendingReveal && pendingReveal.pageId === page.id ? pendingReveal.query : null}
                      revealToken={pendingReveal?.token}
                      onAttachmentError={setActionError}
                      onExitTop={handleExitTop}
                      onCreateBoard={createBoardForLink}
                      onCreateBase={createBaseInPage}
                      onOpenTag={openTagSearch}
                      refreshBeforeReopen={refreshBeforeLiveReopen}
                      onInsertTemplate={insertTemplate}
                    />
                  )}
                  <BacklinksPanel
                    items={backlinks}
                    loading={backlinksLoading}
                    onOpen={handleOpen}
                    pageId={selectedId ?? undefined}
                    onLinked={() => {
                      if (selectedId) void loadBacklinks(selectedId);
                    }}
                  />
                </>
              ) : pageStatus === "unreachable" ? (
                <div className="empty-state" data-testid="page-unreachable">
                  <span className="empty-state-icon" aria-hidden="true">
                    <Icon name="monitor" size={26} />
                  </span>
                  <div role="status">
                    <h2>{serverDownMessage()}</h2>
                    <p>{t("page.waitingForServer")}</p>
                  </div>
                  <button type="button" className="button-primary" data-testid="page-unreachable-retry" onClick={reloadUnreachable}>
                    {t("common.retry")}
                  </button>
                </div>
              ) : pageStatus === "error" ? (
                <div className="empty-state" data-testid="page-not-found">
                  <span className="empty-state-icon" aria-hidden="true">
                    <Icon name="file" size={26} />
                  </span>
                  <h2>{t("page.notFound")}</h2>
                  <p>{t("page.notFoundHint")}</p>
                  <div className="empty-actions">
                    <button type="button" className="button-secondary" onClick={goToWelcome}>
                      {t("page.goToWelcome")}
                    </button>
                    <button
                      type="button"
                      className="button-primary"
                      onClick={() => void handleCreate(null)}
                    >
                      {t("page.create")}
                    </button>
                  </div>
                </div>
              ) : (
                <p className="editor-note">{t("page.loading")}</p>
              )}
            </div>
          )}
        </main>

        {!graphOpen && showingPage && rightPanel ? (
          <RightPanel
            tab={rightPanel}
            onTab={setRightPanel}
            onClose={() => setRightPanel(null)}
            outline={<OutlinePane pageId={page.id} source={outlineSource} />}
            graph={
              <LocalGraphPanel
                tagSlots={tagSlots}
                embedded
                pageId={page.id}
                onOpenPage={handleOpen}
                onOpenFile={openVaultPath}
                onCreatePage={handleGraphCreatePage}
                onClose={() => setRightPanel(null)}
              />
            }
          />
        ) : null}
      </div>

      {pendingDelete ? (
        <DeleteDialog
          title={pendingDelete.page.title}
          subPages={pendingDelete.subPages}
          body={pendingDelete.body}
          {...(pendingDelete.rows !== undefined ? { rows: pendingDelete.rows, rowsOtherFiles: pendingDelete.otherFiles ?? 0 } : {})}
          onCancel={cancelDelete}
          onConfirm={confirmDelete}
        />
      ) : null}

      {tagRename !== null ? (
        <TagRenameDialog
          {...tagRename}
          onCancel={() => setTagRename(null)}
          onRename={(to) => void handleRenameTag(tagRename.tag, to)}
        />
      ) : null}
      {trashConfirm ? (
        <ConfirmDialog
          heading={
            trashConfirm.kind === "forever" ? <>{t("trash.confirmForever", { title: trashConfirm.item.title })}</> : <>{t("trash.confirmEmpty")}</>
          }
          body={trashConfirm.kind === "forever" ? deleteForeverBody(trashConfirm.item) : emptyTrashBody(trashConfirm.items)}
          confirmLabel={trashConfirm.kind === "forever" ? t("trash.deleteForever") : t("trash.empty")}
          testId="trash-confirm-dialog"
          onCancel={() => setTrashConfirm(null)}
          onConfirm={() => void confirmTrashAction()}
        />
      ) : null}

      {templatePicker ? (
        <TemplatePicker
          mode={templatePicker.mode}
          onCancel={() => setTemplatePicker(null)}
          onPick={(template) => void pickTemplate(template)}
        />
      ) : null}

      {galleryParent ? (
        <TemplateGallery
          onCancel={() => {
            setGalleryParent(null);
            galleryParent.resolve?.(undefined);
          }}
          onSelect={(templateId) => {
            setGalleryParent(null);
            if (galleryParent.resolve) galleryParent.resolve(templateId);
            else void handleCreateBoard(galleryParent.parentId, undefined, templateId);
          }}
        />
      ) : null}

      {movingPage ? (
        <MoveDialog
          page={movingPage}
          pages={pages}
          onCancel={cancelMove}
          onSelect={chooseMoveTarget}
        />
      ) : null}

      {toast ? (
        <UndoToast
          // A new toast starts its own timer (one replacing another mustn't
          // inherit what was left of the first one's 8 s).
          key={toastKey(toast)}
          message={toast.message}
          icon={toast.icon}
          onUndo={toast.undo ? () => void toast.undo?.() : undefined}
          actionLabel={toast.actionLabel}
          onDismiss={dismissToast}
        />
      ) : null}

      {searchOpen ? (
        <QuickSwitcher
          pages={documentPages}
          initialQuery={searchQuery}
          onOpen={openSearchResult}
          onCreate={createSearchPage}
          onCreateBoard={createSearchBoard}
          onCreateBase={(title) => {
            dismissSearch();
            void handleCreateBase(null, title);
          }}
          commands={paletteCommands}
          commandPage={commandPage}
          onCommand={(id) => {
            dismissSearch();
            // After the palette has closed and handed focus back, so the command's own focus wins.
            window.requestAnimationFrame(() => {
              runCommandRef.current?.(id);
              focusViewIfLost();
            });
          }}
          onClose={closeSearch}
        />
      ) : null}

      {exportTarget ? (
        <ExportDialog
          title={exportTarget.title}
          onClose={() => setExportTarget(null)}
          onExport={async (options) => {
            const target = exportTarget;
            try {
              // Loaded on first use: the builder brings the highlighter and the export stylesheet.
              const { exportPageAsHtml } = await import("./export/run-export.js");
              const name = await exportPageAsHtml(target.id, documentPages, options);
              setToast({ message: t("export.done", { name }), icon: "info" });
            } catch (error) {
              setActionError(t("export.failed", { error: errorMessage(error) }));
            }
            setExportTarget(null);
          }}
        />
      ) : null}

      {pdfTarget ? (
        <ExportDialog
          title={pdfTarget.title}
          format="pdf"
          onClose={() => setPdfTarget(null)}
          onExport={async (options) => {
            const target = pdfTarget;
            try {
              const { exportPageAsPdf } = await import("./export/run-export.js");
              if (options.print) await exportPageAsPdf(target.id, documentPages, options.print);
            } catch (error) {
              setActionError(t("export.failed", { error: errorMessage(error) }));
            }
            setPdfTarget(null);
          }}
        />
      ) : null}

      {notionImport ? (
        <NotionImportDialog
          target={notionImport.target}
          onClose={() => setNotionImport(null)}
          onImported={() => void loadPages()}
          onOpenFolder={(id) => {
            void loadPages().then(() => navigate(id));
          }}
        />
      ) : null}

      {historyTarget ? (
        <HistoryDialog
          target={historyTarget}
          pages={pages}
          reconnectKey={reconnectKey}
          ownVersion={(id, version) => ownSaves.follow(id, version)}
          onClose={() => setHistoryTarget(null)}
          onRestored={(result) => {
            void loadPages();
            const restoredId = "meta" in result ? result.meta.id : result.id;
            if (restoredId === selectedRef.current) void reloadOpenPage.current("replace");
          }}
        />
      ) : null}

      {historySettingsOpen ? <HistorySettingsDialog onClose={() => setHistorySettingsOpen(false)} /> : null}

      {startupPickerOpen ? (
        <PagePickerDialog
          pages={pages}
          label={t("settings.startup.pickerLabel")}
          placeholder={t("settings.startup.pickerPlaceholder")}
          noMatch={(query) => t("settings.startup.pickerNoMatch", { query })}
          onCancel={() => setStartupPickerOpen(false)}
          onSelect={(id) => {
            if (vaultPath) saveStartupPage(vaultPath, id);
            saveStartupMode("page");
            setStartupPageId(id);
            setStartupPickerOpen(false);
          }}
        />
      ) : null}

      {compareTarget ? (
        <ConflictCompareDialog
          target={compareTarget}
          pages={pages}
          onClose={() => setCompareTarget(null)}
          onResolve={handleResolveConflict}
          onNotACopy={handleNotACopy}
          onShowHistory={(id) => {
            setCompareTarget(null);
            setHistoryTarget(pages.find((item) => item.id === id) ?? null);
          }}
        />
      ) : null}

      {mcpOpen ? (
        <McpSettingsDialog
          onClose={() => setMcpOpen(false)}
          onOpenPage={(id) => handleOpen(id)}
          onRestored={(id) => {
            void loadPages();
            if (id === selectedRef.current) void reloadOpenPage.current("replace");
          }}
        />
      ) : null}
      {reloadNotKept ? (
        <ConfirmDialog
          heading={t("save.reloadNotKept.heading")}
          body={t("save.reloadNotKept.body")}
          confirmLabel={t("save.reloadNotKept.reloadAnyway")}
          testId="reload-not-kept"
          onCancel={() => setReloadNotKept(false)}
          onConfirm={() => {
            setReloadNotKept(false);
            requestPageReload();
          }}
        />
      ) : null}

      {updatesOpen && updates ? <UpdatesDialog state={updates} onChange={setUpdates} onClose={() => setUpdatesOpen(false)} /> : null}

      {syncOpen && sync ? (
        <SyncDialog
          state={sync}
          onChange={setSync}
          focusInviteId={syncFocusInvite}
          onInvites={setSyncInvites}
          deviceRemoved={deviceRemoved}
          withVault={!desktop}
          onClose={() => { setSyncOpen(false); setSyncFocusInvite(null); }}
          // The browser engine has no link commands: there the button could only wait forever.
          {...(desktop
            ? {
                onAddDevice: () => {
                  setSyncOpen(false);
                  // A device that has the account keys approves the new one; the server refuses it as "new" (#d9kt7e22).
                  setDeviceLinkMode(sync.phase === "ready" ? "existing" : "new");
                },
              }
            : {})}
        />
      ) : null}

      {vaultSettingsOpen && sync && desktop ? (
        <VaultSettings
          state={sync}
          name={syncVaultName}
          folder={vaultFolder}
          path={vaultPath ?? ""}
          conflicts={pageCopies}
          onConflicts={() => {
            setVaultSettingsOpen(false);
            navigateConflicts();
          }}
          onOpenAccount={openSync}
          onRenamed={refreshSync}
          onClose={() => setVaultSettingsOpen(false)}
        />
      ) : null}

      {deviceLinkMode ? <DeviceLinkDialog mode={deviceLinkMode} request={openLinkRequest(linkRequest, Date.now())} onClose={() => setDeviceLinkMode(null)} /> : null}
      {accountOpen && workerTransportEnabled() ? <BrowserAccountDialog open={accountOpen} onClose={() => setAccountOpen(false)} /> : null}
      <SyncBrake name={syncVaultName} />
      <SyncHeldBack />
      <SyncToasts onInvites={setSyncInvites} />

      {shortcutsOpen ? <ShortcutsDialog onClose={() => setShortcutsOpen(false)} /> : null}

      {imageViewer ? (
        <ImageViewer
          images={imageViewer.images}
          index={imageViewer.index}
          onIndexChange={(index) => setImageViewer((current) => (current ? { ...current, index } : current))}
          onClose={() => setImageViewer(null)}
          onGoToPage={goToImageViewerPage}
        />
      ) : null}
      {newWebsiteParent ? (
        <WebEmbedUrlDialog
          skipFocusReturnOnSubmit
          onDone={(url) => {
            const parentId = newWebsiteParent.parentId;
            setNewWebsiteParent(null);
            if (url) void handleCreateWebsite(parentId, url);
          }}
        />
      ) : null}
    </div>
  );
}
