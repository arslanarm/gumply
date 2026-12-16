import { EditorContent, useEditor, type Editor as TipTapEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import type { SuggestionKeyDownProps, SuggestionProps } from "@tiptap/suggestion";
import type { Attachment, Page, PageMeta } from "@gumply/core";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { applyCombobox, listboxIdFrom, optionId } from "../lib/editor-combobox.js";
import { Markdown } from "tiptap-markdown";
import { TextSelection } from "@tiptap/pm/state";
import { api, ApiRequestError } from "../api/client.js";
import { outlineOf, type OutlineEntry } from "../outline/headings.js";
import { revealNearTop } from "../outline/scroll.js";
import { BlockGutter } from "./BlockGutter.js";
import { EmojiMenu } from "./EmojiMenu.js";
import { EmojiPicker } from "./EmojiPicker.js";
import { LinkMenu } from "./LinkMenu.js";
import { SlashMenu } from "./SlashMenu.js";
import { TableControls } from "./TableControls.js";
import { Autosave, type SaveState } from "../editor/autosave.js";
import { newWriterId, registerSaver, retireSaver, type PendingSaver } from "../lib/pending-saves.js";
import { testSaveDelay } from "../lib/e2e-seams.js";
import { syncBridge } from "../lib/sync-bridge.js";
import {
  findUploadNode,
  finishUpload,
  insertImagePlaceholderInBlock,
  insertUploadPlaceholder,
  removeUpload,
} from "../editor/attachments/insert.js";
import { setImageBlockUploader } from "../editor/image-blocks/upload.js";
import { ImageBlock, FileAttachment } from "../editor/attachments/nodes.js";
import { InlineImage } from "../editor/attachments/inline-image.js";
import { setAttachmentPicker } from "../editor/attachments/store.js";
import { BlockEditing, turnInto as turnIntoBlock, type TurnIntoKind } from "../editor/block-editing.js";
import { CaretPlaceholder } from "../editor/placeholder.js";
import { blockAt } from "../lib/blocks.js";
import { NotionCodeBlock } from "../editor/code-block.js";
import { pastedTablesToMarkdown } from "../editor/paste-table.js";
import { EmptyLineParagraph } from "../editor/empty-lines.js";
import { createEmojiExtension, type EmojiHandlers } from "../editor/emoji/extension.js";
import { setEmojiPickerOpener } from "../editor/emoji/store.js";
import { setBoardEmbedActions, setWhiteboardCreator, type WhiteboardRequest } from "../editor/whiteboard-link.js";
import { setPageTemplateHandler, type PageTemplateRequest } from "../editor/page-template.js";
import { BoardEmbed, boardEmbedAttrs } from "../editor/board-embed/node.js";
import { WebEmbed } from "../editor/web-embed/node.js";
import { setWebEmbedUrlPrompt } from "../editor/web-embed/url-prompt.js";
import { WebEmbedUrlDialog } from "./WebEmbedUrlDialog.js";
import { BaseEmbed } from "../editor/base-embed/node.js";
import { setDatabaseCreator } from "../editor/base-embed/actions.js";
import { linkTargetFor, webEmbedUrl } from "@gumply/core";
import { PageEmbed } from "../editor/page-embed/node.js";
import { BlockIdChips } from "../editor/page-embed/block-ids.js";
import { clearSearchReveal, revealSearchMatch, SearchReveal, SEARCH_REVEAL_MS } from "../editor/search-reveal.js";
import { setTagOpener, TagChips } from "../editor/tag-chip.js";
import { PlainSplitBold, PlainSplitItalic, PlainSplitStrike } from "../editor/plain-new-line.js";
import { Highlight, InnermostCode } from "../editor/highlight.js";
import { refuseLoneSurrogate, serializeMarkdownRefusingLoneSurrogate } from "../editor/raw-markdown/mark-sanitize.js";
import { Spoiler } from "../editor/spoiler.js";
import { ColorMarks } from "../editor/color.js";
import { LinkShortcut } from "../editor/formatting.js";
import { SelectionToolbar } from "./SelectionToolbar.js";
import { EditorContextMenu } from "./EditorContextMenu.js";
import { PageInk } from "./PageInk.js";
import type { EmojiEntry } from "../lib/emoji/data.js";
import { MarkdownLink } from "../editor/link.js";
import {
  MarkdownHeading,
  MarkdownHorizontalRule,
  MarkdownMarkup,
  MarkdownOrderedList,
} from "../editor/raw-markdown/markup.js";
import { RawBlock, RawInline } from "../editor/raw-markdown/nodes.js";
import { MarkdownListSource } from "../editor/raw-markdown/list-source.js";
import { MarkdownBlockJoins, MarkdownBlockquote } from "../editor/raw-markdown/block-joins.js";
import { Callout, CalloutTitle, isCalloutOpen, isFoldable, toggleCalloutAt } from "../editor/callout/callout.js";
import { obsidianVaultPath, resolveLink } from "../lib/attachment-links.js";
import { Column, Columns } from "../editor/columns/columns.js";
import { Carousel, Gallery } from "../editor/image-blocks/nodes.js";
import { lastParsedTableSources } from "../editor/raw-markdown/markdown-plugin.js";
import { MarkdownBlockSource, registerBlockSources, restoreSliceEscapes, stripBlockSourceMarkers } from "../editor/raw-markdown/block-source.js";
import { carrySourcesOnLoad, CarrySourcesBeforeView, MarkdownSourceCarry } from "../editor/raw-markdown/source-carry.js";
import { createLiveExtension } from "../editor/live/live-extension.js";
import { LiveUnavailableNote } from "../editor/live/LiveUnavailableNote.js";
import { ReloadFreeze, setReloadFrozen } from "../editor/reload-freeze.js";
import { carryLivePage, rememberedLivePageState } from "../editor/live/live-presence-core.js";
import { liveSaveState } from "../lib/live-save-state.js";
import { applyMergedRenameLinks, type RenameMergeIo } from "../editor/rename-merge-apply.js";
import { mergeRenameLinks } from "@gumply/core";
import {
  GumplyTable,
  GumplyTableCell,
  GumplyTableHeader,
  GumplyTableRow,
  registerTableSources,
} from "../editor/table/table.js";
import { BreakAwareEnter, MarkdownHardBreak, MarkdownText } from "../editor/raw-markdown/text.js";
import { MarkdownBulletList, MarkdownTaskList, setListStyle } from "../editor/raw-markdown/list-style.js";
import { KeepTabInPage, ListTabKeys } from "../editor/list-keys.js";
import { MarkdownTaskListFix, TaskListTight } from "../editor/markdown-task-list-fix.js";
import { ShortcutHistory } from "../editor/shortcut-history.js";
import { createSlashExtension, type SlashHandlers } from "../editor/slash-extension.js";
import { bestSlashIndex, SLASH_ITEMS, type GroupedSlashItem as SlashItem } from "../editor/slash-items.js";
import { AccessibleTaskItem } from "../editor/task-item.js";
import { TaskShortcut } from "../editor/task-shortcut.js";
import { setWikiLinkEnvironment } from "../editor/wikilink/link-store.js";
import { loadLinkableFiles } from "../lib/linkable-files.js";
import { headingKey } from "@gumply/core";
import { WikiLink } from "../editor/wikilink/node.js";
import {
  createWikiLinkExtension,
  type LinkMenuHandlers,
} from "../editor/wikilink/suggestion-extension.js";
import { errorMessage } from "../lib/errors.js";
import type { LinkSuggestion } from "../lib/wikilinks.js";
import { normalizeEditorMarkdown } from "../lib/markdown.js";
import { taskCheckboxLabel } from "../lib/task.js";
import { createExitTopExtension, focusStartNow } from "../editor/title-navigation.js";
import { DocEdgeKeys } from "../editor/doc-edge-keys.js";
import { t } from "../i18n/index.js";
import { scrollBehavior } from "../lib/motion.js";
import { layoutKey } from "../lib/shortcuts.js";

export interface EditorControls {
  /** Id of the page this editor shows (controls outlive a page switch). */
  pageId: string;
  flush: () => Promise<void>;
  /** Retry a failed save by re-reading the text first (a refused text fails again, no old write). */
  retrySave: () => Promise<void>;
  /** The page was deleted: drop pending/failed saves so nothing retries it. */
  retire: () => void;
  /**
   * #2dkakces: a Reload is keeping this text: refuse input from now until the page comes back, so
   * nothing typed meanwhile is in neither History nor the file. `thaw` undoes it (the Reload failed).
   */
  freeze: () => void;
  thaw: () => void;
  focusBody: () => void;
  /** Current Markdown buffer (for Restore page). */
  getMarkdown: () => string;
  /** Current selection, used to restore the caret after an external reload. */
  getSelection: () => { from: number; to: number } | null;
  /** Focus the body at a clamped position. */
  focusAt: (position: number) => void;
  /** True while local edits are newer than the last save. */
  isDirty: () => boolean;
  /**
   * #z9hufufn: a rename rewrote this page's own body (`written`, now at version `updated`), starting from
   * version `from`. Take that in place, keeping anything typed since the last save (the line merge N10
   * uses), with no reload. Waits for an IME composition to end first. False when the editor doesn't hold
   * exactly `from`, or when the rewrite can't be carried over whole: the caller reloads instead.
   */
  applyOwnRewrite: (written: string, updated: string, from: string | undefined) => Promise<boolean>;
  /** Force-save the current buffer after a conflict ("Keep mine"). */
  keepMine: () => Promise<void>;
  /** #89eck9ze: the disk body is unchanged (only properties/title moved); save from that version. */
  mergePropertiesVersion: (version: string) => void;
  /**
   * The file was recreated from this buffer (Restore page): adopt its version
   * and save anything still pending against it, without a remount.
   */
  adoptRecreatedFile: (id: string, updated: string) => Promise<void>;
  /** The page's top-level headings, for the Outline pane (v0.8 D1). Read-only. */
  outline: () => OutlineEntry[];
  /** Called (at most once a frame) after the document changes; returns the unsubscribe. */
  subscribeOutline: (listener: () => void) => () => void;
  /** The heading's element (its top drives the Outline pane's highlight). */
  headingElement: (pos: number) => HTMLElement | null;
  /** Scroll a heading near the top of the page, caret at its end, focus in the editor. */
  revealHeading: (pos: number) => void;
  /**
   * #6iqdzmnp: reveal an image by its resolved vault path, opening any closed
   * foldable callouts around it (view state only, never written), then scroll
   * to it. False when the page has no such image.
   */
  revealImage: (path: string) => boolean;
  /**
   * #snuin2ja (Cmd+K → Insert: …): run a `/` menu item at the caret, in the
   * empty block the caret is in, else in a new one right below its block.
   */
  insertBlock: (key: string) => boolean;
  /** #snuin2ja (Cmd+K → Turn into: …): the block at the caret. */
  turnInto: (kind: TurnIntoKind) => boolean;
}

export interface EditorProps {
  page: Page;
  pages: readonly PageMeta[];
  onSaveState: (state: SaveState) => void;
  /** #bajn9rna: the error a failed save ended with (App shows its reason). */
  onSaveError?: (error: unknown) => void;
  /** After a save: the server's page and the id it was saved under. */
  onSaved?: (page: Page, savedId: string) => void;
  /** L-E3b: a live page took in an outside write as it is in the file: its version, with nothing saved since. */
  onOutsideAdopted?: (id: string, version: string) => void;
  /**
   * #im3em6tq: a rename of this page (or its parent) in flight, if any: a save
   * waits for it, then goes to the new id (and, for the page itself, the
   * rename's version) instead of meeting the rename as a 409.
   */
  waitForRename?: (id: string) => Promise<{ id: string; updated: string | null; rewroteOwn?: boolean; appliedInPlace?: boolean; written?: string } | null> | null;
  /** #ekp8ns58 (A): a save typed during a rename that rewrote this page's own body was dropped; the app reloads. */
  onRenameRewroteOwn?: (renamedId: string) => void;
  /**
   * After Keep mine: where the other version was kept (null: nowhere), and (N10) the rename link
   * changes the server kept in the user's text.
   */
  onConflictBackup?: (path: string | null, merged?: { links: number; titles: string[] }) => void;
  onReady?: (controls: EditorControls) => void;
  onOpenLink: (link: { targetTitle: string; heading: string }) => void;
  /** #tefrwj7j: open an image block or image link in the in-app viewer. */
  onOpenImage?: (src: string, element?: Element | null) => void;
  onCreateLink: (title: string) => void;
  headingToReveal?: string | null;
  onHeadingResult?: (found: boolean) => void;
  /** #rfg9y92w: a Ctrl+K body match to scroll to, highlight and put the caret at. */
  revealText?: string | null;
  /** Bumped for every open, so the same phrase can be revealed again. */
  revealToken?: number;
  onAttachmentError?: (message: string) => void;
  /** ArrowUp / Backspace at the very start of the body: go to the title. */
  onExitTop?: () => void;
  /**
   * `/whiteboard`, `/template` and Create on a missing embed: create a board
   * inside this page (from a template picked in the gallery with
   * `pickTemplate`); resolves to it (or null).
   */
  onCreateBoard?: (request: WhiteboardRequest) => Promise<PageMeta | null>;
  /** `/database` (D34): create a database view inside this page; the editor embeds it. */
  onCreateBase?: () => Promise<PageMeta | null>;
  /** A click on an inline `#tag` chip (#ux5cukze). */
  onOpenTag?: (tag: string) => void;
  /** `/template` → Insert page template… (v0.7 C, #5hrsrqsj). */
  onInsertTemplate?: (request: PageTemplateRequest) => void;
  /** Show only (a page in the trash, #ppag3ugh): not editable, never saved. */
  readOnly?: boolean;
  /** #89eck9ze: bring in the latest saved page before a live room ended under it is reopened. */
  refreshBeforeReopen?: () => Promise<boolean>;
}

interface SlashMenuState {
  items: SlashItem[];
  index: number;
  left: number;
  top: number;
  /** The caret line's top: the menu opens above it when there's no room below. */
  caretTop: number;
  command: (item: SlashItem) => void;
}

interface LinkMenuState {
  items: LinkSuggestion[];
  index: number;
  left: number;
  top: number;
  command: (item: LinkSuggestion) => void;
}

interface EmojiMenuState {
  items: EmojiEntry[];
  index: number;
  left: number;
  top: number;
  command: (item: EmojiEntry) => void;
}

interface MarkdownStorage {
  markdown?: {
    getMarkdown?: () => string;
    serializer?: { serialize(doc: import("@tiptap/pm/model").Node): string };
  };
}

function readMarkdown(editor: TipTapEditor): string {
  const storage = editor.storage as unknown as MarkdownStorage;
  const serializer = storage.markdown?.serializer;
  // #tzw8mjnd: serialize with the mark fix, then refuse (throw) if a lone surrogate remains, so
  // autosave, Keep mine and restore-deleted all fail instead of writing a destroyed character.
  const markdown = serializer
    ? serializeMarkdownRefusingLoneSurrogate(editor.state.doc, (doc) => serializer.serialize(doc))
    : storage.markdown?.getMarkdown?.() ?? "";
  return restoreSliceEscapes(normalizeEditorMarkdown(markdown));
}

/** N10: how the in-place apply reads and parses this editor's Markdown. */
/**
 * #z9hufufn: whether every line the server's rewrite changed (`sent` → `written`) is carried into
 * `current` by the line merge, so taking it in place loses none of the rename's link changes.
 */
function mergesWhole(sent: string, written: string, current: string): boolean {
  const before = sent.split("\n");
  const after = written.split("\n");
  if (before.length !== after.length) return false;
  const changed = before.filter((line, i) => line !== after[i]).length;
  return mergeRenameLinks(sent, written, current).applied === changed;
}

const renameMergeIo: RenameMergeIo = {
  read: (editor) => readMarkdown(editor as TipTapEditor),
  parse: (editor, markdown) => {
    const storage = editor.storage as unknown as { markdown?: { parser?: { parse(content: string): string } } };
    return storage.markdown?.parser?.parse(markdown) ?? markdown;
  },
  // Tables parsed here keep their text as written, like a page's first load (#7witbbun).
  afterParse: (doc) => {
    registerTableSources(doc, lastParsedTableSources());
    registerBlockSources(doc);
  },
};

function menuRect(props: { clientRect?: (() => DOMRect | null) | null }) {
  const rect = props.clientRect?.() ?? null;
  return { left: rect?.left ?? 0, top: (rect?.bottom ?? 0) + 6 };
}

/** TipTap block editor with `/`, `[[` menus and debounced autosave. */
export function Editor({
  page,
  pages,
  onSaveState,
  onSaveError,
  onSaved,
  onOutsideAdopted,
  waitForRename,
  onRenameRewroteOwn,
  onConflictBackup,
  onReady,
  onOpenLink,
  onOpenImage,
  onCreateLink,
  headingToReveal,
  onHeadingResult,
  revealText,
  revealToken,
  onAttachmentError,
  onExitTop,
  onCreateBoard,
  onCreateBase,
  onInsertTemplate,
  onOpenTag,
  readOnly = false,
  refreshBeforeReopen,
}: EditorProps) {
  const [menu, setMenu] = useState<SlashMenuState | null>(null);
  const menuRef = useRef<SlashMenuState | null>(null);
  const [linkMenu, setLinkMenu] = useState<LinkMenuState | null>(null);
  const linkMenuRef = useRef<LinkMenuState | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [webEmbedPrompt, setWebEmbedPrompt] = useState<((url: string) => void) | null>(null);
  const [pasteChip, setPasteChip] = useState<{ left: number; top: number; url: string; from: number; to: number } | null>(null);
  const pickerKind = useRef<"image" | "file">("file");
  const uploadRef = useRef<(files: File[], pos: number) => void>(() => {});
  const editorRef = useRef<TipTapEditor | null>(null);

  const onSaveStateRef = useRef(onSaveState);
  onSaveStateRef.current = onSaveState;
  const onSaveErrorRef = useRef(onSaveError);
  onSaveErrorRef.current = onSaveError;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const waitForRenameRef = useRef(waitForRename);
  waitForRenameRef.current = waitForRename;
  const onRenameRewroteOwnRef = useRef(onRenameRewroteOwn);
  onRenameRewroteOwnRef.current = onRenameRewroteOwn;
  const onOutsideAdoptedRef = useRef(onOutsideAdopted);
  onOutsideAdoptedRef.current = onOutsideAdopted;
  const onConflictBackupRef = useRef(onConflictBackup);
  onConflictBackupRef.current = onConflictBackup;
  const onHeadingResultRef = useRef(onHeadingResult);
  onHeadingResultRef.current = onHeadingResult;
  const onAttachmentErrorRef = useRef(onAttachmentError);
  onAttachmentErrorRef.current = onAttachmentError;
  const onCreateBoardRef = useRef(onCreateBoard);
  onCreateBoardRef.current = onCreateBoard;
  const onCreateBaseRef = useRef(onCreateBase);
  onCreateBaseRef.current = onCreateBase;
  const onInsertTemplateRef = useRef(onInsertTemplate);
  onInsertTemplateRef.current = onInsertTemplate;
  useEffect(() => {
    setPageTemplateHandler((request) => onInsertTemplateRef.current?.(request));
  }, []);
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const onOpenTagRef = useRef(onOpenTag);
  onOpenTagRef.current = onOpenTag;
  useEffect(() => setTagOpener((tag) => onOpenTagRef.current?.(tag)), []);
  const onExitTopRef = useRef(onExitTop);
  onExitTopRef.current = onExitTop;
  const exitTopExtension = useMemo(() => createExitTopExtension(onExitTopRef), []);
  const versionRef = useRef(page.updated);
  /** #5vjgzpbb: the page whose live session found this device a read member; it never saves that page. */
  const readMemberRef = useRef<string | null>(null);
  // D20: a rename changes the id while this editor stays mounted; always save
  // to the current one.
  const pageIdRef = useRef(page.id);
  pageIdRef.current = page.id;
  // #kzkvfbg7: a live page keeps its session through a rename; its live state follows the new id.
  const liveIdRef = useRef(page.id);
  useEffect(() => {
    carryLivePage(liveIdRef.current, page.id);
    liveIdRef.current = page.id;
  }, [page.id]);
  const forceRef = useRef(false);

  // A rename/reload from App updates the version this editor must send, but
  // never back to an older one than this editor already saved (#d5e4mawv):
  // a stale list from the disk poll would turn the next save into a 409.
  useEffect(() => {
    if (!versionRef.current || page.updated > versionRef.current) versionRef.current = page.updated;
  }, [page.updated]);
  // Identifies this editor's saves to the server (see spec/api `writer`).
  const writerRef = useRef(newWriterId());
  // #z9hufufn: writes sent and not yet answered (a held save isn't one).
  const sendingRef = useRef(0);

  const saveState = useMemo(
    () => liveSaveState((state) => onSaveStateRef.current(state), () => rememberedLivePageState(pageIdRef.current).active),
    [],
  );
  useEffect(() => () => saveState.cancel(), [saveState]);

  const autosave = useMemo(() => {
    const instance = new Autosave({
      save: async (content) => {
        // #tzw8mjnd: never write a destroyed character. The normal save-error notice is shown.
        refuseLoneSurrogate(content);
        const force = forceRef.current;
        try {
          const renaming = waitForRenameRef.current?.(pageIdRef.current);
          if (renaming) {
            const renamed = await renaming;
            if (renamed?.rewroteOwn && renamed.appliedInPlace && typeof renamed.written === "string") {
              // #z9hufufn: the editor already took the rewrite in place (applyOwnRewrite, before this
              // save was released), merged with the typing. This held text is stale: not sent. The
              // server's text is the baseline; the merged text, if it differs, is saved next.
              pageIdRef.current = renamed.id;
              return renamed.written;
            }
            if (renamed?.rewroteOwn) {
              // #ekp8ns58: the rename rewrote this page's own body; this text was typed during it and
              // still has the old links. Sending it with the answer's version would put them back (D37).
              // Not sent: the app's "replace" reload keeps it in History first and loads the rewrite. The
              // drop asks for that reload itself, so it never happens without one.
              pageIdRef.current = renamed.id;
              onRenameRewroteOwnRef.current?.(renamed.id);
              return;
            }
            if (renamed) {
              pageIdRef.current = renamed.id;
              // The rename is the newest write of this page (our edits were flushed before it).
              if (renamed.updated) versionRef.current = renamed.updated;
            }
          }
          const savedId = pageIdRef.current;
          // #z9hufufn: a write on its way to the server (not one held for a rename).
          sendingRef.current += 1;
          let updated: Awaited<ReturnType<typeof api.updatePage>>;
          try {
            updated = await api.updatePage(savedId, {
              content,
              expectedUpdated: versionRef.current,
              writer: writerRef.current,
              ...(force ? { force: true } : {}),
            });
          } finally {
            sendingRef.current -= 1;
          }
          forceRef.current = false;
          versionRef.current = updated.updated;
          // Report which page this was: by now another page may be open.
          onSavedRef.current?.(updated, savedId);
          const merged = updated.renameLinksMerged && updated.renameLinksMerged.links > 0 ? updated.renameLinksMerged : undefined;
          // The notice ("Your text was kept, with the new link…") is for Keep mine. A plain save a rename's
          // link changes were merged into (#z9hufufn) was never in conflict: the links follow silently.
          if (updated.conflictBackup || (merged && force)) onConflictBackupRef.current?.(updated.conflictBackup ?? null, force ? merged : undefined);
          // N10: the server kept a rename's link changes in what we sent. Show them in the editor
          // now (in place), and take the text written as the saved baseline, so the next save
          // never writes the old link back.
          if (merged && typeof updated.content === "string" && updated.content !== content) {
            const instance = editorRef.current;
            if (instance) applyMergedRenameLinks(instance, content, updated.content, renameMergeIo);
            return updated.content;
          }
        } catch (error) {
          if (!force) forceRef.current = false;
          throw error;
        }
      },
      // Leaving the page (#3t6v62cb): a keepalive PUT, always conditional.
      // After a write still in flight, the version we hold is the one that
      // write replaced; the server accepts it from this same editor (`writer`)
      // only while the file is still exactly that write (#d5e4mawv).
      exitSave: (content) => {
        const savedId = pageIdRef.current;
        const request = api.updatePageOnExit(savedId, {
          content,
          expectedUpdated: versionRef.current,
          writer: writerRef.current,
        });
        // If the page stays after all (a `mailto:` link fires beforeunload),
        // the app learns the new version like after any save, so the disk
        // poll never mistakes our own write for an outside change.
        return (
          request?.then((updated) => {
            versionRef.current = updated.updated;
            onSavedRef.current?.(updated, savedId);
          }) ?? null
        );
      },
      isConflict: (error) => error instanceof ApiRequestError && error.status === 409,
      onError: (error) => onSaveErrorRef.current?.(error),
      onState: saveState.onState,
      ...testSaveDelay(),
    });
    instance.reset(page.content);
    return instance;
    // One instance per mount: App keys the editor by page session, and a
    // rename (new id, same page) must not reset it to stale content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Node views read page resolution and attachment metadata from this store.
  useEffect(() => {
    setWikiLinkEnvironment({
      pageId: page.id,
      pages,
      attachments,
      ...(page.fileLinks ? { fileLinks: page.fileLinks } : {}),
      openLink: onOpenLink,
      ...(onOpenImage ? { openImage: onOpenImage } : {}),
      createLink: onCreateLink,
      reportError: (message) => onAttachmentErrorRef.current?.(message),
      addAttachment: (attachment) => {
        setAttachments((list) =>
          list.some((item) => item.path === attachment.path) ? list : [...list, attachment],
        );
        // #4usgpjh8: the `![[` menu offers the new file too.
        loadLinkableFiles(page.id, true);
      },
    });
  }, [page.id, page.fileLinks, pages, attachments, onOpenLink, onOpenImage, onCreateLink]);

  // #4usgpjh8: the vault's files for the `![[` menu, with links from this page.
  useEffect(() => loadLinkableFiles(page.id), [page.id]);

  useEffect(() => {
    let cancelled = false;
    void api
      .listAttachments()
      .then((list) => {
        if (!cancelled) setAttachments(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // The slash items ask this picker to open a file dialog.
  useEffect(() => {
    setAttachmentPicker((kind) => {
      pickerKind.current = kind;
      const input = fileInputRef.current;
      if (!input) return;
      input.value = "";
      input.accept = kind === "image" ? "image/*" : "";
      input.click();
    });
  }, []);

  // `/web` asks for a URL with a one-line dialog (spec/web-embeds §3.1).
  useEffect(() => {
    setWebEmbedUrlPrompt((onUrl) => setWebEmbedPrompt(() => onUrl));
    return () => setWebEmbedUrlPrompt(null);
  }, []);

  // The paste chip goes away on the next keystroke or click elsewhere.
  useEffect(() => {
    if (!pasteChip) return;
    const dismiss = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.(".web-embed-paste-chip")) return;
      setPasteChip(null);
    };
    document.addEventListener("keydown", dismiss, true);
    document.addEventListener("mousedown", dismiss, true);
    document.addEventListener("scroll", dismiss, true);
    return () => {
      document.removeEventListener("keydown", dismiss, true);
      document.removeEventListener("mousedown", dismiss, true);
      document.removeEventListener("scroll", dismiss, true);
    };
  }, [pasteChip]);

  const refreshAttachments = useCallback(async () => {
    try {
      setAttachments(await api.listAttachments());
    } catch {
      // The editor keeps working with the rows it already has.
    }
  }, []);

  const uploadFiles = useCallback(
    async (files: File[], pos: number) => {
      const editor = editorRef.current;
      if (!editor) return;
      let insertPos = pos;
      for (const file of files.slice(0, 12)) {
        if (file.size > 25 * 1024 * 1024) {
          onAttachmentErrorRef.current?.("File is too large (max 25 MB)");
          continue;
        }

        const { id } = insertUploadPlaceholder(editor, file, insertPos);
        const placeholder = findUploadNode(editor.state.doc, id);
        if (placeholder) insertPos = placeholder.pos + placeholder.node.nodeSize;

        try {
          const attachment = await api.uploadAttachment(file);
          finishUpload(editor, id, attachment);
          await refreshAttachments();
        } catch (error) {
          removeUpload(editor, id);
          onAttachmentErrorRef.current?.(errorMessage(error));
        }
      }
    },
    [refreshAttachments],
  );

  useEffect(() => {
    uploadRef.current = (files, pos) => void uploadFiles(files, pos);
  }, [uploadFiles]);

  // The gallery/carousel views add picked images inside their own block.
  const uploadIntoImageBlock = useCallback(
    async (files: File[], blockPos: number) => {
      const editor = editorRef.current;
      if (!editor) return;
      for (const file of files.slice(0, 12)) {
        if (file.size > 25 * 1024 * 1024) {
          onAttachmentErrorRef.current?.("File is too large (max 25 MB)");
          continue;
        }
        const id = insertImagePlaceholderInBlock(editor, file, blockPos);
        if (!id) continue;
        try {
          const attachment = await api.uploadAttachment(file);
          finishUpload(editor, id, attachment);
          await refreshAttachments();
        } catch (error) {
          removeUpload(editor, id);
          onAttachmentErrorRef.current?.(errorMessage(error));
        }
      }
    },
    [refreshAttachments],
  );

  useEffect(() => {
    setImageBlockUploader((blockPos, files) => void uploadIntoImageBlock(files, blockPos));
  }, [uploadIntoImageBlock]);

  // ---------- `/` menu ----------

  const showMenu = (props: SuggestionProps<SlashItem>) => {
    const next: SlashMenuState = {
      items: props.items,
      // #gdk8rv3n: sections stay in order; the best match is the one highlighted.
      index: bestSlashIndex(props.items, props.query),
      ...menuRect(props),
      caretTop: props.clientRect?.()?.top ?? 0,
      command: (item) => props.command(item),
    };
    menuRef.current = next;
    setMenu(next);
  };

  const hideMenu = () => {
    menuRef.current = null;
    setMenu(null);
  };

  const handlersRef = useRef<SlashHandlers>({
    onStart: showMenu,
    onUpdate: showMenu,
    onKeyDown: () => false,
    onExit: hideMenu,
  });

  handlersRef.current = {
    onStart: showMenu,
    onUpdate: showMenu,
    onExit: hideMenu,
    onKeyDown: ({ event }: SuggestionKeyDownProps) => {
      const current = menuRef.current;
      if (!current || current.items.length === 0) return false;

      if (event.key === "Escape") {
        hideMenu();
        return true;
      }

      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const index = (current.index + delta + current.items.length) % current.items.length;
        const next = { ...current, index };
        menuRef.current = next;
        setMenu(next);
        return true;
      }

      if (event.key === "Enter") {
        const item = current.items[current.index];
        if (!item) return false;
        hideMenu();
        current.command(item);
        return true;
      }

      return false;
    },
  };

  const slashExtension = useMemo(() => createSlashExtension(handlersRef), []);

  // ---------- `[[` menu ----------

  const showLinkMenu = (props: SuggestionProps<LinkSuggestion>) => {
    const next: LinkMenuState = {
      items: props.items,
      index: 0,
      ...menuRect(props),
      command: (item) => props.command(item),
    };
    linkMenuRef.current = next;
    setLinkMenu(next);
  };

  const hideLinkMenu = () => {
    linkMenuRef.current = null;
    setLinkMenu(null);
  };

  const linkHandlersRef = useRef<LinkMenuHandlers>({
    onStart: showLinkMenu,
    onUpdate: showLinkMenu,
    onKeyDown: () => false,
    onExit: hideLinkMenu,
  });

  linkHandlersRef.current = {
    onStart: showLinkMenu,
    onUpdate: showLinkMenu,
    onExit: hideLinkMenu,
    onKeyDown: ({ event }: SuggestionKeyDownProps) => {
      const current = linkMenuRef.current;
      if (!current || current.items.length === 0) return false;

      if (event.key === "Escape") {
        hideLinkMenu();
        return true;
      }

      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const index = (current.index + delta + current.items.length) % current.items.length;
        const next = { ...current, index };
        linkMenuRef.current = next;
        setLinkMenu(next);
        return true;
      }

      if (event.key === "Enter") {
        const item = current.items[current.index];
        if (!item) return false;
        hideLinkMenu();
        current.command(item);
        return true;
      }

      return false;
    },
  };

  const wikiLinkExtension = useMemo(
    () => createWikiLinkExtension(linkHandlersRef),
    [],
  );

  // ---------- `:` emoji suggestions (#6v8tyxfd) ----------

  const [emojiMenu, setEmojiMenu] = useState<EmojiMenuState | null>(null);
  const emojiMenuRef = useRef<EmojiMenuState | null>(null);
  // Esc keeps the typed text and closes the menu for this `:query` only.
  const emojiDismissedAt = useRef<number | null>(null);

  const showEmojiMenu = (props: SuggestionProps<EmojiEntry>) => {
    if (emojiDismissedAt.current === props.range.from || props.items.length === 0) {
      emojiMenuRef.current = null;
      setEmojiMenu(null);
      return;
    }
    const previous = emojiMenuRef.current;
    const next: EmojiMenuState = {
      items: props.items,
      index: previous ? Math.min(previous.index, props.items.length - 1) : 0,
      ...menuRect(props),
      command: (item) => props.command(item),
    };
    if (previous && previous.items !== props.items) next.index = 0;
    emojiMenuRef.current = next;
    setEmojiMenu(next);
  };

  const hideEmojiMenu = () => {
    emojiMenuRef.current = null;
    setEmojiMenu(null);
  };

  const emojiHandlersRef = useRef<EmojiHandlers>({
    onStart: showEmojiMenu,
    onUpdate: showEmojiMenu,
    onKeyDown: () => false,
    onExit: hideEmojiMenu,
  });

  emojiHandlersRef.current = {
    onStart: (props) => {
      emojiDismissedAt.current = null;
      showEmojiMenu(props);
    },
    onUpdate: showEmojiMenu,
    onExit: () => {
      emojiDismissedAt.current = null;
      hideEmojiMenu();
    },
    onKeyDown: ({ event, range }: SuggestionKeyDownProps) => {
      const current = emojiMenuRef.current;
      if (!current || current.items.length === 0) return false;
      if (event.key === "Escape") {
        emojiDismissedAt.current = range.from;
        hideEmojiMenu();
        return true;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const index = (current.index + delta + current.items.length) % current.items.length;
        const next = { ...current, index };
        emojiMenuRef.current = next;
        setEmojiMenu(next);
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const item = current.items[current.index];
        if (!item) return false;
        hideEmojiMenu();
        current.command(item);
        return true;
      }
      return false;
    },
  };

  const emojiExtension = useMemo(() => createEmojiExtension(emojiHandlersRef), []);

  // `/emoji`: the full picker at the caret.
  const [emojiPicker, setEmojiPicker] = useState<{ left: number; top: number; pos: number } | null>(
    null,
  );
  const emojiPickerRef = useRef<HTMLDivElement | null>(null);

  // `/whiteboard` → New board here (and `/template`): create the board, then
  // embed it where the command was typed (D30).
  useEffect(() => {
    setWhiteboardCreator((request) => {
      const instance = editorRef.current;
      const create = onCreateBoardRef.current;
      if (!instance || !create) return;
      const pos = instance.state.selection.from;
      void create(request).then((board) => {
        const current = editorRef.current;
        if (!board || !current || current.isDestroyed) return;
        const pages = pagesRef.current.some((item) => item.id === board.id)
          ? pagesRef.current
          : [...pagesRef.current, board];
        const at = Math.min(pos, current.state.doc.content.size);
        current
          .chain()
          .focus()
          .insertContentAt(at, { type: "boardEmbed", attrs: boardEmbedAttrs(board, pages) })
          .run();
      });
    });
    setBoardEmbedActions({
      createBoard: async (title) => (await onCreateBoardRef.current?.({ title })) ?? null,
    });
    setDatabaseCreator(() => {
      const instance = editorRef.current;
      const create = onCreateBaseRef.current;
      if (!instance || !create) return;
      const pos = instance.state.selection.from;
      void create().then((base) => {
        const current = editorRef.current;
        if (!base || !current || current.isDestroyed) return;
        const pages = pagesRef.current.some((item) => item.id === base.id) ? pagesRef.current : [...pagesRef.current, base];
        const at = Math.min(pos, current.state.doc.content.size);
        current
          .chain()
          .focus()
          .insertContentAt(at, { type: "baseEmbed", attrs: { target: linkTargetFor(base, pages).target, view: "", raw: "" } })
          .run();
      });
    });
  }, []);

  useEffect(() => {
    setEmojiPickerOpener(() => {
      const instance = editorRef.current;
      if (!instance) return;
      const pos = instance.state.selection.from;
      const coords = instance.view.coordsAtPos(pos);
      const height = 420;
      const top =
        coords.bottom + 6 + height > window.innerHeight
          ? Math.max(8, coords.top - 6 - height)
          : coords.bottom + 6;
      setEmojiPicker({ left: Math.min(coords.left, window.innerWidth - 380), top, pos });
    });
  }, []);

  useEffect(() => {
    if (!emojiPicker) return;
    const onPointerDown = (event: MouseEvent) => {
      if (emojiPickerRef.current?.contains(event.target as Node)) return;
      setEmojiPicker(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [emojiPicker]);

  // ---------- editor ----------

  const editor = useEditor({
    immediatelyRender: false,
    // #acx8dmzx: don't re-render this whole component on every transaction (every key). The parts
    // that show editor state (selection toolbar, gutter, table controls, page ink) listen to the
    // editor themselves; this component only reads it in effects and handlers.
    shouldRerenderOnTransaction: false,
    editable: !readOnly,
    extensions: [
      ReloadFreeze,
      StarterKit.configure({
        heading: false,
        orderedList: false,
        horizontalRule: false,
        paragraph: false,
        text: false,
        hardBreak: false,
        bulletList: false,
        codeBlock: false,
        // Registered below: nested `>>` markers kept as written (#ftx3awn7).
        blockquote: false,
        // Registered below as the innermost mark (editor/highlight.ts).
        code: false,
        // Registered below: a new line after them starts plain (#hz23dqif).
        bold: false,
        italic: false,
        strike: false,
      }),
      PlainSplitBold,
      PlainSplitItalic,
      PlainSplitStrike,
      InnermostCode,
      NotionCodeBlock,
      MarkdownBulletList,
      GumplyTable,
      GumplyTableRow,
      GumplyTableHeader,
      GumplyTableCell,
      // All six levels, as Markdown and Obsidian have: H4–H6 must load as headings and save
      // byte-exact (#6rbi25wy, D37). The menus still offer H1–H3; `####` + space makes an H4.
      MarkdownHeading.configure({ levels: [1, 2, 3, 4, 5, 6] }),
      MarkdownOrderedList,
      MarkdownHorizontalRule,
      MarkdownMarkup,
      MarkdownListSource,
      MarkdownBlockJoins,
      MarkdownBlockSource,
      MarkdownSourceCarry,
      CarrySourcesBeforeView,
      MarkdownBlockquote,
      EmptyLineParagraph,
      MarkdownText,
      MarkdownHardBreak,
      BreakAwareEnter,
      RawBlock,
      RawInline,
      createLiveExtension({
        pageId: page.id,
        path: `${page.id}.md`,
        kind: page.kind ?? "page",
        enabled: !readOnly,
        currentPageId: () => pageIdRef.current,
        onWaiting: (waiting) => { if (waiting) autosave.hold(); else autosave.release(); },
        // #icrzufn7: a reopen lands this page's own pending saves, not every open page's.
        flushSaves: async () => {
          await autosave.flush();
          return !autosave.hasFailed();
        },
        ...(refreshBeforeReopen ? { refreshBeforeReopen } : {}),
        onReadOnly: (isReadOnly) => { readMemberRef.current = isReadOnly ? page.id : null; },
        onOutsideAccounted: (version, fileText) => {
          if (versionRef.current && version <= versionRef.current) return;
          versionRef.current = version;
          // With nobody typing the page's text equals its last save, but no longer the file's: the
          // save below must compare with the file, or the file would keep the copied text.
          if (fileText !== undefined) autosave.rebase(fileText);
          // #be2fiifc: a read member's device never writes the page (#5vjgzpbb); the app only
          // learns the file's version, as when a save has nothing to write.
          if (readMemberRef.current === page.id) {
            onOutsideAdoptedRef.current?.(pageIdRef.current, version);
            return;
          }
          // The outside edit is in the text, or in a conflict copy. Save from its version, which
          // also settles a save that met the file before that.
          const instance = editorRef.current;
          if (!instance) return;
          void autosave.retryWith(() => readMarkdown(instance)).then(() => {
            // Nothing was written from that version, so no save tells the app what the file holds now.
            if (versionRef.current === version) onOutsideAdoptedRef.current?.(pageIdRef.current, version);
          });
        },
      }),
      Callout,
      CalloutTitle,
      // spec/columns: Pandoc fenced-div columns (#d93qerr7).
      Columns,
      Column,
      // format v1.5: exact-form gallery/carousel callouts (D50).
      Gallery,
      Carousel,
      MarkdownLink,
      MarkdownTaskList,
      AccessibleTaskItem.configure({
        nested: true,
        a11y: {
          checkboxLabel: (node, checked) => taskCheckboxLabel(node.textContent, checked),
        },
      }),
      // #eps9wgvi: tiptap Placeholder's decorations, without walking every block per update.
      CaretPlaceholder.configure({
        showOnlyCurrent: true,
        placeholder: ({ node, editor: instance, pos }) => {
          if (node.type.name === "heading") return `Heading ${node.attrs.level}`;
          if (node.type.name !== "paragraph") return "";
          // Only top-level paragraphs get the hint (list items/quote lines don't).
          return instance.state.doc.resolve(pos + 1).depth === 1
            ? "Type '/' for commands…"
            : "";
        },
      }),
      ImageBlock,
      BoardEmbed,
      WebEmbed,
      BaseEmbed,
      PageEmbed,
      TagChips,
      BlockIdChips,
      SearchReveal,
      Highlight,
      Spoiler,
      ...ColorMarks,
      LinkShortcut,
      InlineImage,
      FileAttachment,
      Markdown.configure({
        html: false,
        linkify: true,
        breaks: false,
        transformPastedText: true,
        tightLists: true,
      }),
      WikiLink,
      slashExtension,
      wikiLinkExtension,
      emojiExtension,
      BlockEditing,
      ListTabKeys,
      KeepTabInPage,
      DocEdgeKeys,
      MarkdownTaskListFix,
      TaskListTight,
      TaskShortcut,
      ShortcutHistory,
      exitTopExtension,
    ],
    content: page.content,
    editorProps: {
      attributes: {
        class: "gumply-editor",
        "aria-label": t("page.contentLabel"),
        "data-testid": "editor-content",
      },
      // Pasted HTML tables become a GFM table block (#y5iqswjf).
      // #2e82b7a7: pare a pasted paragraph of the parser's source marker; pasted nodes are new.
      transformPasted: stripBlockSourceMarkers,
      transformPastedHTML: (html) =>
        pastedTablesToMarkdown(html, (markdown) => {
          const storage = editorRef.current?.storage as unknown as {
            markdown?: { parser?: { parse(content: string): string } };
          };
          return storage?.markdown?.parser?.parse(markdown) ?? markdown;
        }),
      handlePaste: (view, event) => {
        const files = Array.from(event.clipboardData?.files ?? []);
        // §3.1: a bare https URL pasted onto an empty top-level line (or an
        // empty line directly in a column) stays a link, with a Link/Embed chip.
        const pasted = event.clipboardData?.getData("text/plain")?.trim() ?? "";
        const instance = editorRef.current;
        if (files.length === 0 && instance && /^https:\/\/\S+$/i.test(pasted) && webEmbedUrl(pasted) instanceof URL && instance.state.selection.empty) {
          const { $from } = instance.state.selection;
          const parent = $from.parent;
          const inColumn = $from.depth === 3 && $from.node(2).type.name === "column";
          if (parent.type.name === "paragraph" && parent.content.size === 0 && ($from.depth === 1 || inColumn)) {
            event.preventDefault();
            const from = $from.pos;
            instance
              .chain()
              .focus()
              .insertContent({ type: "text", text: pasted, marks: [{ type: "link", attrs: { href: pasted } }] })
              .run();
            const to = instance.state.selection.from;
            const coords = instance.view.coordsAtPos(to);
            setPasteChip({ left: coords.left, top: coords.bottom + 6, url: pasted, from, to });
            return true;
          }
        }
        // A GFM cell holds one line: multi-line text pasted into a table
        // cell is joined with spaces instead of splitting the table (#7witbbun).
        if (files.length === 0 && instance?.isActive("table")) {
          const text = event.clipboardData?.getData("text/plain") ?? "";
          if (/\n/.test(text.trim())) {
            event.preventDefault();
            instance.commands.insertContent({ type: "text", text: text.trim().replace(/\s*\n+\s*/g, " ") });
            return true;
          }
        }
        if (files.length === 0) return false;
        event.preventDefault();
        uploadRef.current(files, view.state.selection.from);
        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        if (moved) return false;
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (files.length === 0) return false;
        event.preventDefault();
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
        uploadRef.current(files, at?.pos ?? view.state.selection.from);
        return true;
      },
    },
    onCreate: ({ editor: instance }) => {
      // Write lists back with the page's own bullet marker and indent.
      setListStyle(instance, page.content);
      // Untouched tables are written back byte-for-byte (#7witbbun).
      registerTableSources(instance.state.doc, lastParsedTableSources());
      // #2e82b7a7: untouched paragraphs/headings too, whatever their inline spelling.
      registerBlockSources(instance.state.doc);
      // L-E1: carry block and table sources in the document, so a Yjs peer can keep bytes (D37).
      // Bookkeeping only: no update event, no undo step (see carrySourcesOnLoad).
      carrySourcesOnLoad(instance);
    },
    onUpdate: ({ editor: instance, transaction }) => {
      if (readOnly) return;
      // #5vjgzpbb: a read member's live page follows the room on screen only; its file keeps the
      // synced version, and sync brings the owner's commit.
      if (readMemberRef.current === page.id) return;
      // #gb77kfhz: TipTap emits an update for a transaction a filter refused (a frozen editor):
      // the document is still the one it started from, nothing changed, nothing to save.
      if (instance.state.doc === transaction.before) return;
      // #acx8dmzx: the text is read when the save needs it, not on every key (a whole-page
      // serialisation: ~50 ms per key on a 1 MB page). #tzw8mjnd: a read that is refused (a lone
      // surrogate) still shows the normal save error, via `fail`, never "Saved".
      autosave.scheduleRead(() => readMarkdown(instance));
    },
  });

  editorRef.current = editor;

  useEffect(() => {
    // Reload, close and quit flush this page too (#3t6v62cb).
    const saver: PendingSaver = {
      kind: "page",
      isDirty: () => autosave.isDirty(),
      hasFailed: () => autosave.hasFailed(),
      hasConflict: () => autosave.state === "conflict",
      flush: () => autosave.flush(),
      flushOnExit: () => autosave.flushOnExit(),
    };
    const unregister = registerSaver(saver);
    // #5tuxvscu: a closed page's last write is waited for until it lands, so a flush asked for
    // right after the page closed (quit, a live page's release) waits for it too.
    return () => retireSaver(autosave, saver, unregister);
  }, [autosave]);

  useEffect(() => {
    if (readOnly) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && layoutKey(event) === "s") {
        event.preventDefault();
        void autosave.flush();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [autosave, readOnly]);

  useEffect(() => {
    if (!editor || readOnly) return;
    onReady?.({
      outline: () => outlineOf(editor.state.doc),
      subscribeOutline: (listener) => {
        let frame = 0;
        const onUpdate = () => {
          if (frame) return;
          frame = requestAnimationFrame(() => {
            frame = 0;
            listener();
          });
        };
        editor.on("update", onUpdate);
        return () => {
          editor.off("update", onUpdate);
          if (frame) cancelAnimationFrame(frame);
        };
      },
      headingElement: (pos) => {
        const dom = editor.view.nodeDOM(pos);
        return dom instanceof HTMLElement ? dom : null;
      },
      revealHeading: (pos) => {
        const node = editor.state.doc.nodeAt(pos);
        if (!node || node.type.name !== "heading") return;
        // The caret at the heading's end, without the editor's own scroll.
        const end = pos + node.nodeSize - 1;
        editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end)));
        editor.view.focus();
        const dom = editor.view.nodeDOM(pos);
        if (dom instanceof HTMLElement) revealNearTop(dom);
      },
      revealImage: (path) => {
        let position: number | null = null;
        editor.state.doc.descendants((node, pos) => {
          if (position !== null) return false;
          if (node.type.name !== "image" && node.type.name !== "inlineImage") return true;
          const obsidian = obsidianVaultPath(node.attrs.obsidian as string | null);
          const resolved = obsidian !== undefined ? obsidian : resolveLink(String(node.attrs.src ?? ""));
          if (resolved === path) {
            position = pos;
            return false;
          }
          return true;
        });
        if (position === null) return false;
        const at = position;
        // A closed Gumply toggle (a foldable callout) keeps its body in the DOM
        // but hidden. Opening is a decoration, not a doc change, so nothing saves.
        const $pos = editor.state.doc.resolve(at);
        const closed: number[] = [];
        for (let depth = $pos.depth; depth > 0; depth -= 1) {
          const node = $pos.node(depth);
          if (node.type.name !== "callout" || !isFoldable(node)) continue;
          const calloutPos = $pos.before(depth);
          if (!isCalloutOpen(editor.state, calloutPos, node)) closed.push(calloutPos);
        }
        for (const calloutPos of closed.reverse()) toggleCalloutAt(editor.view, calloutPos);
        let tries = 0;
        const scroll = () => {
          const dom = editor.view.nodeDOM(at);
          const element = dom instanceof HTMLElement ? dom : null;
          const target = element?.matches("img") ? element : (element?.querySelector("img") ?? element);
          if (target) {
            target.scrollIntoView({ block: "center", behavior: scrollBehavior() });
            return;
          }
          if (tries++ < 5) window.requestAnimationFrame(scroll);
        };
        window.requestAnimationFrame(scroll);
        return true;
      },
      insertBlock: (key) => {
        const item = SLASH_ITEMS.find((candidate) => candidate.key === key);
        if (!item) return false;
        const { $from } = editor.state.selection;
        const emptyText = $from.parent.isTextblock && $from.parent.content.size === 0 && $from.parent.type.name === "paragraph";
        if (!emptyText) {
          const block = blockAt(editor.state.doc, $from.pos);
          const paragraph = editor.state.schema.nodes.paragraph;
          if (!block || !paragraph) return false;
          const tr = editor.state.tr.insert(block.to, paragraph.create());
          tr.setSelection(TextSelection.create(tr.doc, block.to + 1));
          editor.view.dispatch(tr);
        }
        editor.view.focus();
        const at = editor.state.selection.from;
        item.run(editor, { from: at, to: at });
        return true;
      },
      turnInto: (kind) => {
        const block = blockAt(editor.state.doc, editor.state.selection.from);
        return block ? turnIntoBlock(editor, block, kind) : false;
      },
      flush: () => autosave.flush(),
      retrySave: () => autosave.retryWith(() => readMarkdown(editor)),
      retire: () => autosave.retire(),
      // No update event: a freeze is not an edit (it would schedule a save). #gb77kfhz: commands
      // (toolbar, palette, menus) are refused too, not only keys.
      freeze: () => {
        setReloadFrozen(editor.view, true);
        editor.setEditable(false, false);
      },
      thaw: () => {
        setReloadFrozen(editor.view, false);
        editor.setEditable(!readOnly, false);
      },
      pageId: page.id,
      // Synchronous on purpose: TipTap's focus() command waits a frame, and
      // keys typed right after Enter in the title were lost meanwhile (#d636gdxx).
      focusBody: () => focusStartNow(editor),
      getMarkdown: () => readMarkdown(editor),
      getSelection: () => ({
        from: editor.state.selection.from,
        to: editor.state.selection.to,
      }),
      // Synchronous (#chbpc9yb), as focusBody is (#d636gdxx): TipTap's focus()
      // waits a frame, and a key typed meanwhile went to <body>.
      focusAt: (position: number) => {
        if (editor.isDestroyed) return;
        const { state, view } = editor;
        const at = Math.min(Math.max(position, 0), state.doc.content.size);
        view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(at))).scrollIntoView());
        view.focus();
        requestAnimationFrame(() => {
          if (editor.isDestroyed) return;
          const active = document.activeElement;
          if (active === null || active === document.body) view.focus();
        });
      },
      isDirty: () => autosave.isDirty(),
      applyOwnRewrite: async (written: string, updated: string, from: string | undefined) => {
        // The rewrite started from this editor's baseline only if the server's starting version is the
        // one it holds (a save from elsewhere in between, e.g. a second window, means it isn't).
        if (editor.isDestroyed || from === undefined || from !== versionRef.current) return false;
        // A write of this editor still on its way: its answer would move the version and the baseline
        // after the merge was planned on them (@opus-hunter). The reload handles it instead.
        if (sendingRef.current > 0) return false;
        // Never under an IME composition (ru phonetic, CJK): a transaction then can cancel or double it.
        if (editor.view.composing) {
          // The page's version effect may move `versionRef` to this very answer meanwhile (the rename has
          // already shown it): that's allowed; any other version means something else wrote (@opus-hunter).
          const held = versionRef.current;
          const ended = await new Promise<boolean>((resolve) => {
            const dom = editor.view.dom;
            const timer = window.setTimeout(() => {
              dom.removeEventListener("compositionend", done);
              resolve(false);
            }, 10_000);
            function done() {
              window.clearTimeout(timer);
              dom.removeEventListener("compositionend", done);
              // ProseMirror applies the composed text right after compositionend.
              window.setTimeout(() => resolve(true), 0);
            }
            dom.addEventListener("compositionend", done);
          });
          const now = versionRef.current;
          if (!ended || editor.isDestroyed || sendingRef.current > 0 || !(now === held || now === updated)) return false;
        }
        const sent = autosave.baseline();
        let current: string;
        try {
          current = renameMergeIo.read(editor);
        } catch {
          // A refused text cannot be merged in place: the caller reloads instead.
          return false;
        }
        // Typed since the last save: the rename's line changes must carry over whole, else reload.
        if (current !== sent && !mergesWhole(sent, written, current)) return false;
        autosave.rebase(written);
        versionRef.current = updated;
        applyMergedRenameLinks(editor, sent, written, renameMergeIo);
        return true;
      },
      keepMine: async () => {
        forceRef.current = true;
        await autosave.retry();
      },
      mergePropertiesVersion: (version) => { versionRef.current = version; },
      adoptRecreatedFile: async (id: string, updated: string) => {
        // Set both now: App's state update for them renders later.
        pageIdRef.current = id;
        versionRef.current = updated;
        await autosave.retry();
      },
    });
  }, [editor, autosave, onReady, page.id, readOnly]);

  // #5nykir64: while a suggestion menu is open, the editor is a combobox that controls it and
  // points at the keyboard's option (WAI-ARIA 1.2), so screen readers hear the options.
  const comboBase = useId();
  const slashListId = listboxIdFrom(comboBase, "slash");
  const linkListId = listboxIdFrom(comboBase, "link");
  const emojiListId = listboxIdFrom(comboBase, "emoji");
  const openList: { id: string; items: readonly unknown[]; index: number } | null = menu
    ? { id: slashListId, items: menu.items, index: menu.index }
    : emojiMenu
      ? { id: emojiListId, items: emojiMenu.items, index: emojiMenu.index }
      : linkMenu
        ? { id: linkListId, items: linkMenu.items, index: linkMenu.index }
        : null;
  const openListId = openList?.id ?? null;
  const activeOptionId = openList && openList.items.length > 0 ? optionId(openList.id, Math.min(openList.index, openList.items.length - 1)) : null;
  useEffect(() => {
    const root = editor?.view.dom;
    if (!root) return;
    applyCombobox(root, openListId ? { listboxId: openListId, activeId: activeOptionId } : null);
  }, [editor, openListId, activeOptionId]);
  useEffect(() => {
    const root = editor?.view.dom;
    return () => {
      if (root) applyCombobox(root, null);
    };
  }, [editor]);

  // `[[Page#Heading]]`: scroll to the heading, or report it missing.
  useEffect(() => {
    if (!editor || !headingToReveal) return;

    // `#^id` (#5dpxwac4): the block that ends with ` ^id`; an id alone on a
    // line names the block above it. Headings match by their words.
    const block = headingToReveal.trim().startsWith("^") ? headingToReveal.trim().slice(1) : null;
    const wanted = headingKey(headingToReveal);
    const marker = block ? new RegExp(`(?:^|\\s)\\^${block.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`) : null;
    let headingPos: number | null = null;
    let previousBlock: number | null = null;

    editor.state.doc.descendants((node, pos) => {
      if (headingPos !== null) return false;
      if (marker) {
        if (!node.isTextblock) return true;
        const text = node.textContent;
        if (marker.test(text)) {
          headingPos = text.trim().startsWith("^") && previousBlock !== null ? previousBlock : pos;
          return false;
        }
        if (text.trim() !== "") previousBlock = pos;
        return false;
      }
      if (node.type.name === "heading" && headingKey(node.textContent) === wanted) {
        headingPos = pos;
        return false;
      }
      return true;
    });

    if (headingPos === null) {
      onHeadingResultRef.current?.(false);
      return;
    }

    const dom = editor.view.nodeDOM(headingPos);
    if (dom instanceof HTMLElement) {
      dom.scrollIntoView({ block: "center", behavior: scrollBehavior() });
    }
    onHeadingResultRef.current?.(true);
  }, [editor, headingToReveal]);

  // A body match opened from Ctrl+K (#rfg9y92w): scroll to it, put the caret
  // at its start and mark it briefly. A decoration only, so nothing is saved.
  useEffect(() => {
    if (!editor || !revealText) return;
    if (!revealSearchMatch(editor, revealText)) return;
    const timer = window.setTimeout(() => clearSearchReveal(editor), SEARCH_REVEAL_MS);
    return () => {
      window.clearTimeout(timer);
      clearSearchReveal(editor);
    };
  }, [editor, revealText, revealToken]);

  return (
    <div className={`editor-host${readOnly ? " is-read-only" : ""}`}>
      <input
        ref={fileInputRef}
        type="file"
        hidden
        data-testid="attachment-input"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (files.length > 0 && editor) {
            uploadRef.current(files, editor.state.selection.from);
          }
        }}
      />
      <LiveUnavailableNote pageId={page.id} />
      <EditorContent editor={editor} />
      {/* After the editor in DOM order, so the ink toolbar never sits before the
          body in the Tab order; its fixed position is unchanged. */}
      {editor ? <PageInk pageId={page.id} editor={editor} readOnly={readOnly} /> : null}
      {editor && !readOnly ? <BlockGutter editor={editor} /> : null}
      {editor && !readOnly ? <TableControls editor={editor} /> : null}
      {/* A trashed page is read-only: no formatting, and the browser's own
          right-click menu (Copy, Select all) instead of ours (#bg3cb83t). */}
      {editor && !readOnly ? <SelectionToolbar editor={editor} /> : null}
      {editor && !readOnly ? <EditorContextMenu editor={editor} /> : null}
      {menu ? (
        <SlashMenu
          id={slashListId}
          items={menu.items}
          index={menu.index}
          left={menu.left}
          top={menu.top}
          caretTop={menu.caretTop}
          onSelect={(item) => {
            hideMenu();
            menu.command(item);
          }}
          onHover={(index) => {
            const current = menuRef.current;
            if (!current) return;
            const next = { ...current, index };
            menuRef.current = next;
            setMenu(next);
          }}
        />
      ) : null}
      {emojiMenu ? (
        <EmojiMenu
          id={emojiListId}
          items={emojiMenu.items}
          index={emojiMenu.index}
          left={emojiMenu.left}
          top={emojiMenu.top}
          onSelect={(item) => {
            hideEmojiMenu();
            emojiMenu.command(item);
          }}
          onHover={(index) => {
            const current = emojiMenuRef.current;
            if (!current) return;
            const next = { ...current, index };
            emojiMenuRef.current = next;
            setEmojiMenu(next);
          }}
        />
      ) : null}
      {emojiPicker && editor ? (
        <div
          ref={emojiPickerRef}
          className="editor-emoji-popover"
          style={{ left: emojiPicker.left, top: emojiPicker.top }}
        >
          <EmojiPicker
            label={t("emoji.insert")}
            testId="editor-emoji-picker"
            onSelect={(emoji) => {
              const pos = Math.min(emojiPicker.pos, editor.state.doc.content.size);
              setEmojiPicker(null);
              // The picker already records the emoji as recent.
              editor.chain().focus().insertContentAt(pos, emoji).run();
            }}
            onClose={() => {
              setEmojiPicker(null);
              editor.commands.focus();
            }}
          />
        </div>
      ) : null}
      {linkMenu ? (
        <LinkMenu
          id={linkListId}
          items={linkMenu.items}
          index={linkMenu.index}
          left={linkMenu.left}
          top={linkMenu.top}
          onSelect={(item) => {
            hideLinkMenu();
            linkMenu.command(item);
          }}
          onHover={(index) => {
            const current = linkMenuRef.current;
            if (!current) return;
            const next = { ...current, index };
            linkMenuRef.current = next;
            setLinkMenu(next);
          }}
        />
      ) : null}
      {pasteChip ? (
        <div
          className="web-embed-paste-chip"
          style={{ position: "fixed", left: pasteChip.left, top: pasteChip.top }}
          data-testid="web-embed-paste-chip"
        >
          <button type="button" data-testid="web-embed-paste-link" onClick={() => setPasteChip(null)}>
            {t("webEmbed.pasteLink")}
          </button>
          <button
            type="button"
            data-testid="web-embed-paste-embed"
            onClick={() => {
              const chip = pasteChip;
              const current = editorRef.current;
              setPasteChip(null);
              if (!chip || !current) return;
              current
                .chain()
                .focus()
                .deleteRange({ from: chip.from, to: chip.to })
                .insertContentAt(chip.from, { type: "webEmbed", attrs: { src: chip.url, height: 400, source: null } })
                .run();
            }}
          >
            {t("webEmbed.pasteEmbed")}
          </button>
        </div>
      ) : null}
      {webEmbedPrompt ? (
        <WebEmbedUrlDialog
          onDone={(url) => {
            const callback = webEmbedPrompt;
            setWebEmbedPrompt(null);
            if (url) callback?.(url);
          }}
        />
      ) : null}
    </div>
  );
}
