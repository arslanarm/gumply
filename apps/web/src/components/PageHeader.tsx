import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  frontmatterKey,
  normalizeTags,
  PAGE_BACKGROUND_GRADIENTS,
  PAGE_COLORS,
  type Page,
  type PageBackground,
  type PageBackgroundGradient,
  type PageColor,
  type PageId,
} from "@gumply/core";
import { plannedTitleRename } from "../lib/rename.js";
import { loadEmojiData } from "../lib/emoji/data.js";
import { preloadGraph } from "../lazy-parts.js";
import { cycleTarget, tabbables, useModal } from "../lib/modal.js";
import { placeMenu, type MenuPlacement } from "../lib/menu-placement.js";
import { EmojiPicker } from "./EmojiPicker.js";
import { colorRgb } from "./PageCover.js";
import { backgroundWash } from "../lib/page-background.js";
import { Icon } from "./Icon.js";
import { LiveWith } from "../editor/live/LiveWith.js";
import { LivePageStates } from "../editor/live/LivePageStates.js";
import { dateFormat, t, useT } from "../i18n/index.js";

export interface PageHeaderProps {
  page: Page;
  onRename: (title: string) => Promise<void>;
  onSetIcon?: (icon: string | null) => Promise<void>;
  onDelete: () => void;
  /** Website pages: turn the site on (ask for a URL) or off (§3.5). */
  onShowWebsite?: () => void;
  onShowNormal?: () => void;
  website?: boolean;
  /** Enter in the title moves the caret into the first body block. */
  onStartBody: () => void;
  /** Local graph panel is open for this page. */
  localGraphOpen?: boolean;
  onToggleLocalGraph?: () => void;
  /** v0.8 D1: the Outline tab of the right-hand column. */
  outlineOpen?: boolean;
  onToggleOutline?: () => void;
  /**
   * Focus and select the title for a new/empty page. Set false when the page
   * was opened by deleting another page: focus must stay in the sidebar.
   */
  autoFocusTitle?: boolean;
  /**
   * Open with the title in edit mode (selected, so typing names it). Defaults
   * to "the page has no body yet". Boards have no body, so the app passes
   * this explicitly: only a board created just now (#ksx7szar).
   */
  editTitleOnOpen?: boolean;
  /** Bumped when the body asks for the title (ArrowUp/Backspace at its top). */
  focusTitleSignal?: number;
  /**
   * Identity of the open page for this session. Unlike `page.id` it survives a
   * rename (D20: the id follows the title), so renaming never resets the
   * header or re-focuses the title.
   */
  sessionKey?: string;
  /**
   * v0.7 C: the page is a daily note. ‹ › open the previous/next daily note
   * that exists (browsing never creates files), disabled at the ends.
   */
  daily?: { previous: PageId | null; next: PageId | null; onOpen: (id: PageId) => void };
  /** v0.7 F (#385sexd6): "Add cover" (pages without a cover). */
  onAddCover?: (anchor: HTMLElement) => void;
  /** v0.7 F / #6vgk9krn: the page background, and setting it (null = default). */
  background?: PageBackground | null;
  onSetBackground?: (background: PageBackground | null) => void;
  /** #6vgk9krn: preview the draft on the page while the picker is open (undefined = clear). */
  onPreviewBackground?: (background: PageBackground | null | undefined) => void;
  /** Shown when the page has no icon of its own (the Banners plugin's `banner_icon`), read-only. */
  fallbackIcon?: string | null;
}

/** Same background choice (used for the pressed state and preview). */
function sameBackground(a: PageBackground | null | undefined, b: PageBackground | null | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === "color" && b.kind === "color") return a.name === b.name;
  if (a.kind === "preset" && b.kind === "preset") return a.name === b.name;
  if (a.kind === "custom" && b.kind === "custom") {
    return a.angle === b.angle && a.stops.length === b.stops.length && a.stops.every((stop, index) => stop === b.stops[index]);
  }
  return false;
}

function formatUpdated(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return t("time.justNow");
  // Cached per language (#7h5utv23).
  return dateFormat({ dateStyle: "medium", timeStyle: "short" }).format(date);
}

/** Title, rename affordance and metadata for the open page. */
export function PageHeader({
  page,
  onRename,
  onSetIcon,
  onDelete,
  onShowWebsite,
  onShowNormal,
  website,
  onStartBody,
  localGraphOpen = false,
  onToggleLocalGraph,
  outlineOpen = false,
  onToggleOutline,
  autoFocusTitle = true,
  editTitleOnOpen,
  focusTitleSignal = 0,
  sessionKey,
  daily,
  onAddCover,
  background = null,
  onSetBackground,
  onPreviewBackground,
  fallbackIcon = null,
}: PageHeaderProps) {
  useT();
  const isEmpty = page.content.trim().length === 0;
  const startsEditing = editTitleOnOpen ?? isEmpty;
  const [editing, setEditing] = useState(startsEditing);
  const [draft, setDraft] = useState(page.title);
  const [iconOpen, setIconOpen] = useState(false);
  const [backgroundOpen, setBackgroundOpen] = useState(false);
  const [backgroundDraft, setBackgroundDraft] = useState<PageBackground | null | undefined>(background);
  const backgroundRef = useRef<HTMLDivElement | null>(null);
  const backgroundMenuRef = useRef<HTMLDivElement | null>(null);
  // #zm263czx: Delete lives in the header's "…" menu, away from Rename, so a
  // misclick can't trash the page in one click. Rendered always (hidden when
  // closed) so the menu keeps its place measured by placeMenu.
  const [moreOpen, setMoreOpen] = useState(false);
  const [morePlacement, setMorePlacement] = useState<MenuPlacement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const moreListRef = useRef<HTMLDivElement | null>(null);
  /** A raw `background:` that Gumply doesn't understand: no option is pressed. */
  const backgroundProperty = page.properties?.find((property) => property.key === "background");
  const unknownBackground =
    background === null &&
    backgroundProperty !== undefined &&
    backgroundProperty.value !== null &&
    backgroundProperty.value !== undefined &&
    String(backgroundProperty.value).trim() !== "";
  // Focus moves into the picker and returns to the Background button on close.
  useModal(backgroundMenuRef, { active: backgroundOpen, modal: false });
  const applyRef = useRef<() => void>(() => {});

  // Keyboard: open on the pressed option (or the first), Tab cycles inside.
  useEffect(() => {
    if (!backgroundOpen) return;
    const menu = backgroundMenuRef.current;
    if (!menu) return;
    const target = menu.querySelector<HTMLElement>('[aria-pressed="true"]') ?? menu.querySelector<HTMLElement>("button");
    target?.focus();
  }, [backgroundOpen]);

  // A page switch must never apply (or preview) the previous page's draft.
  useEffect(() => {
    setBackgroundOpen(false);
    onPreviewBackground?.(undefined);
  }, [page.id, onPreviewBackground]);

  // #zm263czx: a page switch closes the "…" menu too.
  useEffect(() => {
    setMoreOpen(false);
  }, [page.id]);

  // Measure the open "…" menu and place it under its button (flipped up near
  // the bottom), the same way the sidebar's row menus go (#sjts42ue).
  useLayoutEffect(() => {
    if (!moreOpen) {
      setMorePlacement(null);
      return;
    }
    const list = moreListRef.current;
    const button = moreButtonRef.current;
    if (!list || !button) return;
    list.style.maxHeight = "";
    const size = { width: list.offsetWidth, height: list.scrollHeight };
    setMorePlacement(placeMenu({ button: button.getBoundingClientRect() }, size, { width: window.innerWidth, height: window.innerHeight }));
  }, [moreOpen]);

  // Close on outside click, Escape (back to the "…" button), Tab or focus
  // leaving the menu, scrolling and resizing; arrows/Home/End move inside.
  useEffect(() => {
    if (!moreOpen) return;
    const inside = (target: EventTarget | null) =>
      target instanceof Node && (moreListRef.current?.contains(target) || moreButtonRef.current?.contains(target));
    const onPointerDown = (event: MouseEvent) => {
      if (!inside(event.target)) setMoreOpen(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!inside(event.target)) setMoreOpen(false);
    };
    const onScroll = (event: Event) => {
      // Scrolling inside a tall menu is fine; the page moving under it isn't.
      if (event.target instanceof Node && moreListRef.current?.contains(event.target)) return;
      setMoreOpen(false);
    };
    const onResize = () => setMoreOpen(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMoreOpen(false);
        moreButtonRef.current?.focus();
        return;
      }
      if (event.key === "Tab") {
        // Let Tab move on; just don't leave the fixed menu behind.
        setMoreOpen(false);
        return;
      }
      const list = moreListRef.current;
      const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
      if (!list || !keys.includes(event.key)) return;
      const items = [...list.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      if (items.length === 0) return;
      event.preventDefault();
      if (event.key === "Home" || event.key === "End") {
        items[event.key === "Home" ? 0 : items.length - 1]?.focus();
        return;
      }
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      items[(index + step + items.length) % items.length]?.focus();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [moreOpen]);

  // Focus the first item once the list is placed: while it's still
  // visibility:hidden, .focus() is a no-op (#zm263czx review). #x6p477n2 (@lead): never Delete,
  // so a key pressed right after opening can't trash the page; with nothing else in the menu the
  // list itself takes focus, and ↓ reaches Delete.
  useEffect(() => {
    if (!moreOpen || !morePlacement) return;
    const list = moreListRef.current;
    (list?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(.menu-danger)') ?? list)?.focus();
  }, [moreOpen, morePlacement]);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const iconControlRef = useRef<HTMLDivElement | null>(null);
  const iconButtonRef = useRef<HTMLButtonElement | null>(null);
  // The title this edit session started from. Commit compares against this,
  // not the live prop, so a rename from the sidebar cannot be reverted by a
  // stale header draft blurring afterwards (#n8kk26sc).
  const draftOriginRef = useRef(page.title);

  // Caret placement without select-all: coming up from the body (end of
  // the title) or a click on the title (where the user clicked).
  const caretAtEnd = useRef(false);
  const skipBlurCommit = useRef(false);
  const pendingCaret = useRef<number | null>(null);
  const focusTitleAt = (offset?: number) => {
    const input = titleInputRef.current;
    if (!input) return;
    const at = Math.min(offset ?? input.value.length, input.value.length);
    caretAtEnd.current = true;
    input.focus();
    input.setSelectionRange(at, at);
    caretAtEnd.current = false;
  };
  const focusTitleAtEnd = () => focusTitleAt();

  // Only a signal raised while this header is mounted counts: the header
  // remounts on page switches and must not replay an old request (that put
  // the caret after "Untitled" on the next new page).
  const handledSignal = useRef(focusTitleSignal);
  // Layout effect + App's flushSync: the title is focused before the next
  // key event, so fast typing after ArrowUp never lands in the body.
  useLayoutEffect(() => {
    if (focusTitleSignal === handledSignal.current) return;
    handledSignal.current = focusTitleSignal;
    if (editing) {
      focusTitleAtEnd();
      return;
    }
    pendingCaret.current = page.title.length;
    draftOriginRef.current = page.title;
    setDraft(page.title);
    setEditing(true);
    // Only a new signal should move focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTitleSignal]);

  useLayoutEffect(() => {
    if (!editing || pendingCaret.current === null) return;
    const offset = pendingCaret.current;
    pendingCaret.current = null;
    focusTitleAt(offset);
  }, [editing]);

  // Like Notion, one click on the title edits it with the caret where the
  // user clicked (#smwaixfp item 7); the pencil still selects all.
  const editAtPointer = (event: React.MouseEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const heading = event.currentTarget;
    let offset = page.title.length;
    const doc = document as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    };
    const position = doc.caretPositionFromPoint?.(event.clientX, event.clientY);
    if (position && heading.contains(position.offsetNode)) {
      offset = position.offset;
    } else {
      const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
      if (range && heading.contains(range.startContainer)) offset = range.startOffset;
    }
    pendingCaret.current = offset;
    startEditing();
  };

  // Focus the title for new/empty pages only; existing pages keep focus free.
  useEffect(() => {
    draftOriginRef.current = page.title;
    setDraft(page.title);
    setEditing(startsEditing);
    // Reset only when another page opens, not on autosave or a rename.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey ?? page.id]);

  // Follow an external rename while the draft is still untouched, so the
  // header shows the new title and the next commit starts from it.
  useEffect(() => {
    if (!editing || draft !== draftOriginRef.current) return;
    draftOriginRef.current = page.title;
    setDraft(page.title);
  }, [page.title, editing, draft]);

  // Never steal focus from an input the user is already using (e.g. an inline
  // sidebar rename that started while this page was still loading).
  useEffect(() => {
    if (!editing || !autoFocusTitle) return;
    const active = document.activeElement;
    const busy =
      active instanceof HTMLElement &&
      (active.tagName === "INPUT" ||
        active.tagName === "TEXTAREA" ||
        // The body was focused on purpose (e.g. a page opened from a link).
        active.closest(".ProseMirror") !== null ||
        active.closest('[data-testid^="page-rename-input-"]') !== null);
    if (busy) return;
    titleInputRef.current?.focus();
    titleInputRef.current?.select();
  }, [editing, autoFocusTitle]);

  useEffect(() => {
    if (!iconOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (iconControlRef.current && !iconControlRef.current.contains(event.target as Node)) {
        setIconOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIconOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [iconOpen]);

  useEffect(() => {
    if (!backgroundOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      // An outside click applies the draft (and writes only if it changed).
      if (backgroundRef.current && !backgroundRef.current.contains(event.target as Node)) applyRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setBackgroundOpen(false);
        onPreviewBackground?.(undefined);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [backgroundOpen, onPreviewBackground]);

  // Live preview on the page; the file is written only by Apply.
  useEffect(() => {
    if (backgroundOpen) onPreviewBackground?.(backgroundDraft);
  }, [backgroundOpen, backgroundDraft, onPreviewBackground]);
  useEffect(() => {
    if (!backgroundOpen) onPreviewBackground?.(undefined);
  }, [backgroundOpen, onPreviewBackground]);

  const openBackgroundPicker = () => {
    setBackgroundDraft(unknownBackground ? undefined : background);
    setBackgroundOpen(true);
  };
  const applyBackground = () => {
    const unchanged =
      backgroundDraft === undefined || (unknownBackground ? false : sameBackground(backgroundDraft, background));
    if (!unchanged) onSetBackground?.(backgroundDraft ?? null);
    setBackgroundOpen(false);
    onPreviewBackground?.(undefined);
  };
  applyRef.current = applyBackground;
  const cancelBackground = () => {
    setBackgroundOpen(false);
    onPreviewBackground?.(undefined);
  };
  const custom = backgroundDraft?.kind === "custom" ? backgroundDraft : null;
  const customStops = custom?.stops ?? ["#eef2ff", "#fdf2f8"];
  const customAngle = custom?.angle ?? 135;
  const setCustom = (next: { angle?: number; stops?: string[] }) => {
    setBackgroundDraft({ kind: "custom", angle: next.angle ?? customAngle, stops: next.stops ?? [...customStops] });
  };
  const dotBackground =
    background?.kind === "color"
      ? `rgb(${colorRgb(background.name)})`
      : background
        ? backgroundWash(background)
        : undefined;

  const chooseIcon = (icon: string | null) => {
    setIconOpen(false);
    if (onSetIcon) void onSetIcon(icon);
  };

  const startEditing = () => {
    draftOriginRef.current = page.title;
    setDraft(page.title);
    setEditing(true);
  };

  const commit = () => {
    const title = plannedTitleRename(draft, draftOriginRef.current);
    setEditing(false);
    if (title !== null) {
      draftOriginRef.current = title;
      void onRename(title);
    } else {
      setDraft(page.title);
    }
  };

  const cancel = () => {
    setEditing(false);
    setDraft(page.title);
  };

  // Frontmatter tags are shown in the Tags property (v0.7 A); the header
  // keeps the inline #tags from the body.
  // `tags` in any case, the first in file order (#ippqkgus).
  const tagsKey = frontmatterKey((page.properties ?? []).map((property) => property.key), "tags");
  const propertyTags = page.properties?.find((property) => property.key === tagsKey)?.value;
  // The tags the property shows: a list, or what Gumply reads from a string (`five, six` → five, six; #6imze6ux).
  const shownAsProperty = new Set(normalizeTags(propertyTags ?? null).map((tag) => tag.toLowerCase()));
  const headerTags = page.tags.filter((tag) => !shownAsProperty.has(tag.toLowerCase()));

  return (
    <header className="page-header">
      <div className="page-heading">
        <div className="page-icon-control" ref={iconControlRef}>
          <button
            type="button"
            className={`page-icon-button${page.icon || fallbackIcon ? " has-icon" : ""}`}
            data-testid="page-icon-button"
            data-tooltip={page.icon ? t("page.changeIcon") : t("page.addIcon")}
            // Without an icon the visible "Add icon" is the name (WCAG 2.5.3, #jchhjepb);
            // an emoji alone needs the label.
            aria-label={page.icon || fallbackIcon ? t("page.changeIconLabel") : undefined}
            aria-expanded={iconOpen}
            aria-haspopup="dialog"
            ref={iconButtonRef}
            // Start fetching the emoji list before the click lands.
            onPointerEnter={() => void loadEmojiData().catch(() => undefined)}
            onFocus={() => void loadEmojiData().catch(() => undefined)}
            onClick={() => setIconOpen((open) => !open)}
          >
            {page.icon || fallbackIcon ? (
              <span className="page-icon-large" data-testid={page.icon ? undefined : "page-banner-icon"}>
                {page.icon ?? fallbackIcon}
              </span>
            ) : (
              <span className="page-icon-add">
                <Icon name="plus" size={13} /> {t("page.addIcon")}
              </span>
            )}
          </button>
          {onAddCover ? (
            <button type="button" className="page-look-add" data-testid="add-cover-button" onClick={(event) => onAddCover(event.currentTarget)}>
              <span className="page-icon-add">
                <Icon name="image" size={13} /> {t("cover.add")}
              </span>
            </button>
          ) : null}
          {onSetBackground ? (
            <div className="page-background-control" ref={backgroundRef}>
              <button
                type="button"
                className="page-look-add"
                data-testid="page-background-button"
                aria-expanded={backgroundOpen}
                aria-haspopup="dialog"
                onClick={() => (backgroundOpen ? applyBackground() : openBackgroundPicker())}
              >
                <span className={`page-icon-add${background ? " is-set" : ""}`}>
                  <span className="page-background-dot" aria-hidden="true" style={dotBackground ? { background: dotBackground } : undefined} />{" "}
                  {t("background.button")}
                </span>
              </button>
              {backgroundOpen ? (
                <div
                  className="page-background-menu"
                  role="dialog"
                  aria-label={t("background.label")}
                  data-testid="page-background-menu"
                  ref={backgroundMenuRef}
                  onKeyDown={(event) => {
                    if (event.key !== "Tab") return;
                    const menu = backgroundMenuRef.current;
                    if (!menu) return;
                    const items = tabbables(menu);
                    const active = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1;
                    const next = cycleTarget(items.length, active, event.shiftKey);
                    if (next === -1) return;
                    event.preventDefault();
                    items[next]!.focus();
                  }}
                >
                  <p className="page-background-heading">{t("background.colors")}</p>
                  <div className="page-background-grid">
                    {([null, ...PAGE_COLORS] as Array<PageColor | null>).map((color) => {
                      const value: PageBackground | null = color ? { kind: "color", name: color } : null;
                      return (
                        <button
                          key={color ?? "default"}
                          type="button"
                          aria-pressed={sameBackground(backgroundDraft, value)}
                          className={`page-background-option${sameBackground(backgroundDraft, value) ? " is-current" : ""}`}
                          data-testid={`page-background-${color ?? "default"}`}
                          onClick={() => setBackgroundDraft(value)}
                        >
                          <span
                            className={`page-background-swatch${color ? "" : " is-default"}`}
                            aria-hidden="true"
                            style={color ? { background: `rgba(${colorRgb(color)}, 0.16)` } : undefined}
                          />
                          {color ? t(`format.colors.${color}`) : t("format.colorDefault")}
                        </button>
                      );
                    })}
                  </div>

                  <p className="page-background-heading">{t("background.gradients")}</p>
                  <div className="page-background-gradients">
                    {(PAGE_BACKGROUND_GRADIENTS as readonly PageBackgroundGradient[]).map((name) => {
                      const value: PageBackground = { kind: "preset", name };
                      return (
                        <button
                          key={name}
                          type="button"
                          aria-pressed={sameBackground(backgroundDraft, value)}
                          className={`page-background-gradient${sameBackground(backgroundDraft, value) ? " is-current" : ""}`}
                          data-testid={`page-background-gradient-${name}`}
                          style={{ background: backgroundWash(value) }}
                          onClick={() => setBackgroundDraft(value)}
                        >
                          {t(`background.gradientNames.${name}`)}
                        </button>
                      );
                    })}
                  </div>

                  <p className="page-background-heading">{t("background.custom")}</p>
                  <div className="page-background-custom">
                    {customStops.map((stop, index) => (
                      <label key={index} className="page-background-stop">
                        <input
                          type="color"
                          value={stop}
                          aria-label={t("background.stop", { number: index + 1 })}
                          data-testid={`page-background-stop-${index + 1}`}
                          onChange={(event) => {
                            const stops = [...customStops];
                            stops[index] = event.target.value;
                            setCustom({ stops });
                          }}
                        />
                        {t("background.stop", { number: index + 1 })}
                      </label>
                    ))}
                    <button
                      type="button"
                      className="page-background-small"
                      data-testid="page-background-add-stop"
                      onClick={() =>
                        setCustom(
                          customStops.length < 3
                            ? { stops: [...customStops, "#dbeafe"] }
                            : { stops: customStops.slice(0, 2) },
                        )
                      }
                    >
                      {customStops.length < 3 ? t("background.addStop") : t("background.twoStops")}
                    </button>
                    <label className="page-background-angle">
                      {t("background.angle")}
                      <input
                        type="number"
                        min={0}
                        max={360}
                        step={1}
                        value={customAngle}
                        data-testid="page-background-angle"
                        onChange={(event) => {
                          const angle = Math.min(360, Math.max(0, Math.round(Number(event.target.value) || 0)));
                          setCustom({ angle });
                        }}
                      />
                    </label>
                  </div>

                  <div className="page-background-actions">
                    <button type="button" className="button-secondary" data-testid="page-background-cancel" onClick={cancelBackground}>
                      {t("common.cancel")}
                    </button>
                    <button type="button" className="button-primary" data-testid="page-background-apply" onClick={applyBackground}>
                      {t("background.apply")}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
          {iconOpen ? (
            <div className="page-icon-popover">
              <EmojiPicker
                label={t("page.iconLabel")}
                testId="page-icon-picker"
                onSelect={chooseIcon}
                onRemove={page.icon ? () => chooseIcon(null) : undefined}
                onClose={() => {
                  setIconOpen(false);
                  iconButtonRef.current?.focus();
                }}
              />
            </div>
          ) : null}
        </div>

        {editing ? (
          <div className="page-title-block" data-testid="page-title">
            <input
              ref={titleInputRef}
              className="page-title-input"
              data-testid="page-title-input"
              value={draft}
              placeholder={t("defaults.untitledPage")}
              onFocus={(event) => {
                if (!caretAtEnd.current) event.currentTarget.select();
              }}
              onChange={(event) => setDraft(event.target.value)}
              onBlur={() => {
                if (!skipBlurCommit.current) commit();
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === "ArrowDown") {
                  // Ignore Enter while an IME is composing (e.g. Japanese).
                  if (event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  commit();
                  // Focus the body now so keys typed right after Enter land
                  // there; the blur this causes must not commit a second time.
                  skipBlurCommit.current = true;
                  onStartBody();
                  skipBlurCommit.current = false;
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  cancel();
                }
              }}
            />
            <span className="visually-hidden">{draft.trim().length > 0 ? draft : t("defaults.untitledPage")}</span>
          </div>
        ) : (
          <h1
            className="page-title"
            data-testid="page-title"
            onMouseDown={editAtPointer}
          >
            {page.title}
          </h1>
        )}

        <LiveWith pageId={page.id} />
        <LivePageStates pageId={page.id} />

        <div
          className="page-header-actions"
          onMouseDown={
            editing
              ? (event) => {
                  // Keep focus in the title input so blurring does not swap the
                  // input for the <h1> (and shift this row) before the click lands.
                  event.preventDefault();
                }
              : undefined
          }
        >
          {onToggleOutline ? (
            <button
              type="button"
              className={`button-secondary local-graph-toggle outline-toggle${outlineOpen ? " is-active" : ""}`}
              data-testid="outline-toggle"
              aria-pressed={outlineOpen}
              onClick={onToggleOutline}
            >
              {t("outline.title")}
            </button>
          ) : null}
          {onToggleLocalGraph ? (
            <button
              type="button"
              className={`button-secondary local-graph-toggle${localGraphOpen ? " is-active" : ""}`}
              data-testid="local-graph-toggle"
              aria-pressed={localGraphOpen}
              onPointerEnter={preloadGraph}
              onFocus={preloadGraph}
              onClick={onToggleLocalGraph}
            >
              {t("page.localGraph")}
            </button>
          ) : null}
          <button
            type="button"
            className="icon-button"
            data-testid="rename-page-button"
            data-tooltip={t("page.rename")}
            aria-label={t("page.rename")}
            onClick={startEditing}
          >
            <Icon name="pencil" size={16} />
          </button>
          <button
            type="button"
            className="icon-button"
            ref={moreButtonRef}
            data-testid="page-more-button"
            data-tooltip={t("page.moreActions")}
            aria-label={t("page.moreActions")}
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((open) => !open)}
          >
            <Icon name="more" size={16} />
          </button>
        </div>
      </div>
      {createPortal(
        <div
          ref={moreListRef}
          className={`page-menu-list${morePlacement?.above ? " is-above" : ""}`}
          role="menu"
          tabIndex={-1}
          aria-label={t("sidebar.actionsFor", { title: page.title })}
          aria-hidden={moreOpen ? undefined : true}
          data-testid="page-more-menu"
          style={
            moreOpen
              ? morePlacement
                ? { left: morePlacement.left, top: morePlacement.top, maxHeight: morePlacement.maxHeight }
                : { left: 0, top: 0, visibility: "hidden" }
              : { display: "none" }
          }
        >
          {website === false && onShowWebsite ? (
            <button
              type="button"
              role="menuitem"
              data-testid="page-show-website"
              onClick={() => {
                setMoreOpen(false);
                onShowWebsite();
              }}
            >
              {t("webPage.show")}
            </button>
          ) : null}
          {website && onShowNormal ? (
            <button
              type="button"
              role="menuitem"
              data-testid="page-show-normal"
              onClick={() => {
                setMoreOpen(false);
                onShowNormal();
              }}
            >
              {t("webPage.showNormal")}
            </button>
          ) : null}
          {/* #x6p477n2 (@lead): Delete is last, after a separator, and never the item focused on open. */}
          {(website === false && onShowWebsite) || (website && onShowNormal) ? <div className="page-menu-separator" role="separator" /> : null}
          <button
            type="button"
            role="menuitem"
            className="menu-danger"
            data-testid="delete-page-button-page"
            onClick={() => {
              setMoreOpen(false);
              onDelete();
            }}
          >
            {t("page.deletePage")}
          </button>
        </div>,
        document.body,
      )}

      <div className="page-meta">
        {daily ? (
          <span className="daily-nav" data-testid="daily-nav" aria-label={t("daily.label")} role="group">
            <button
              type="button"
              className="daily-nav-button"
              data-testid="daily-previous"
              aria-label={t("daily.previous")}
              data-tooltip={t("daily.previous")}
              disabled={!daily.previous}
              onClick={() => daily.previous && daily.onOpen(daily.previous)}
            >
              <Icon name="chevronLeft" size={14} />
            </button>
            <button
              type="button"
              className="daily-nav-button"
              data-testid="daily-next"
              aria-label={t("daily.next")}
              data-tooltip={t("daily.next")}
              disabled={!daily.next}
              onClick={() => daily.next && daily.onOpen(daily.next)}
            >
              <Icon name="chevronRight" size={14} />
            </button>
          </span>
        ) : null}
        <span className="page-meta-time">{t("page.updated", { time: formatUpdated(page.updated) })}</span>
        {headerTags.length > 0 ? (
          <span className="page-tags">
            {headerTags.map((tag) => (
              <span className="page-tag" key={tag}>
                #{tag}
              </span>
            ))}
          </span>
        ) : null}
      </div>
    </header>
  );
}
