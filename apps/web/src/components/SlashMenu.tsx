import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon, type IconName } from "./Icon.js";
import { groupSlashItems, type GroupedSlashItem } from "../editor/slash-items.js";
import { useActiveOptionVisible, usePointerMovedSinceOpen } from "./use-active-option.js";
import { useT } from "../i18n/index.js";
import { optionId } from "../lib/editor-combobox.js";

export interface SlashMenuProps {
  items: readonly GroupedSlashItem[];
  index: number;
  left: number;
  /** Where the menu opens: just below the caret line. */
  top: number;
  /** The caret line's top: the menu opens above it when there's no room below (#gdk8rv3n). */
  caretTop?: number;
  onSelect: (item: GroupedSlashItem) => void;
  onHover: (index: number) => void;
  /** The listbox id the editor's combobox attributes point at (#5nykir64). */
  id: string;
}

const SLASH_ICONS: Record<string, IconName> = {
  text: "text",
  "heading-1": "heading",
  "heading-2": "heading",
  "heading-3": "heading",
  "bullet-list": "list",
  "ordered-list": "listOrdered",
  todo: "checkSquare",
  quote: "quote",
  code: "code",
  mermaid: "graph",
  math: "hash",
  equation: "hash",
  divider: "minus",
  table: "table",
  "columns-2": "sidebar",
  "columns-3": "sidebar",
  "columns-4": "sidebar",
  callout: "callout",
  toggle: "toggle",
  spoiler: "spoiler",
  note: "pencil",
  tip: "flame",
  warning: "alert",
  image: "image",
  gallery: "image",
  carousel: "image",
  file: "file",
  "page-preview": "file",
  "page-template": "pageTemplate",
  "web-page": "externalLink",
  database: "database",
  "embed-database": "database",
  // Boards (#ux5cukze): the board icon, not the page one.
  whiteboard: "board",
  "embed-whiteboard": "board",
  "board-template": "board",
};

/** Room kept between the menu and the window's edge. */
const EDGE = 8;

/** Floating `/` menu, in sections (#gdk8rv3n). Positioned from the suggestion's client rect. */
export function SlashMenu({ items, index, left, top, caretTop, onSelect, onHover, id }: SlashMenuProps) {
  const t = useT();
  const pointerMoved = usePointerMovedSinceOpen();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [atBottom, setAtBottom] = useState(false);
  const [above, setAbove] = useState(false);
  useActiveOptionVisible(menuRef, index, items.length);
  // Moving up onto a section's first block shows the section's title too.
  useEffect(() => {
    const menu = menuRef.current;
    const option = menu?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
    const title = option?.previousElementSibling;
    if (!menu || !(title instanceof HTMLElement) || !title.classList.contains("slash-menu-group-title")) return;
    const above = menu.getBoundingClientRect().top - title.getBoundingClientRect().top;
    if (above > 0) menu.scrollTop -= above;
  }, [index]);

  // #t25yqzpj: the fade says "more below"; at the very bottom there is none.
  const measure = () => {
    const menu = menuRef.current;
    if (!menu) {
      setOverflowing(false);
      setAtBottom(true);
      return;
    }
    setOverflowing(menu.scrollHeight > menu.clientHeight + 1);
    setAtBottom(menu.scrollTop + menu.clientHeight >= menu.scrollHeight - 1);
  };

  useEffect(() => {
    measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length]);

  // Near the bottom of the window the menu opens above the caret line, if there is more room there.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || caretTop === undefined) return;
    const height = menu.offsetHeight;
    const below = window.innerHeight - top - EDGE;
    const room = caretTop - 6 - EDGE;
    setAbove(height > below && room > below);
  }, [top, caretTop, items.length]);

  const height = menuRef.current?.offsetHeight ?? 0;
  const style = above && caretTop !== undefined ? { left, top: Math.max(EDGE, caretTop - 6 - height) } : { left, top };
  let flat = -1;

  return (
    <div
      ref={menuRef}
      className={`slash-menu${overflowing ? " is-scrollable" : ""}${above ? " is-above" : ""}`}
      data-testid="slash-menu"
      data-placement={above ? "above" : "below"}
      id={id}
      role="listbox"
      aria-label={t("slash.menuLabel")}
      style={style}
      onScroll={measure}
    >
      {groupSlashItems(items).map((section) => {
        const headerId = `${id}-group-${section.group}`;
        return (
          <Fragment key={section.group}>
            <div className="slash-menu-group" role="group" aria-labelledby={headerId} data-testid={`slash-menu-group-${section.group}`}>
              <div className="slash-menu-group-title" id={headerId} role="presentation">
                {t(`slash.groups.${section.group}`)}
              </div>
              {section.items.map((item) => {
                flat += 1;
                const itemIndex = flat;
                return (
                  <button
                    key={item.key}
                    type="button"
                    role="option"
                    id={optionId(id, itemIndex)}
                    aria-selected={itemIndex === index}
                    className={`slash-menu-item${itemIndex === index ? " is-active" : ""}`}
                    data-testid={`slash-menu-item-${item.key}`}
                    // Keep editor focus so the suggestion command still applies.
                    onMouseDown={(event) => {
                      event.preventDefault();
                      onSelect(item);
                    }}
                    onMouseMove={(event) => {
                      if (pointerMoved(event) && itemIndex !== index) onHover(itemIndex);
                    }}
                  >
                    <span className="slash-menu-icon">
                      {item.key === "emoji" ? (
                        <span className="slash-menu-emoji" aria-hidden="true">😀</span>
                      ) : item.key.startsWith("heading-") ? (
                        <span className="slash-menu-glyph" aria-hidden="true">H{item.key.slice(-1)}</span>
                      ) : (
                        <Icon name={SLASH_ICONS[item.key] ?? "file"} size={16} />
                      )}
                    </span>
                    <span className="slash-menu-copy">
                      <span className="slash-menu-title">{item.title}</span>
                      <span className="slash-menu-hint">{item.hint}</span>
                    </span>
                    {item.shortcut ? (
                      <kbd className="slash-menu-shortcut" data-testid={`slash-menu-shortcut-${item.key}`}>
                        {item.shortcut}
                      </kbd>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </Fragment>
        );
      })}
      {overflowing && !atBottom ? <div className="slash-menu-fade" data-testid="slash-menu-fade" aria-hidden="true" /> : null}
    </div>
  );
}
