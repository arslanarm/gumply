import { useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "./Icon.js";
import type { SlashItem } from "../editor/slash-items.js";
import { useActiveOptionVisible, usePointerMovedSinceOpen } from "./use-active-option.js";
import { useT } from "../i18n/index.js";
import { optionId } from "../lib/editor-combobox.js";

export interface SlashMenuProps {
  items: readonly SlashItem[];
  index: number;
  left: number;
  top: number;
  onSelect: (item: SlashItem) => void;
  onHover: (index: number) => void;
  /** The listbox id the editor's combobox attributes point at (#5nykir64). */
  id: string;
}

const SLASH_ICONS: Record<string, IconName> = {
  "heading-1": "heading",
  "heading-2": "heading",
  "heading-3": "heading",
  "bullet-list": "list",
  "ordered-list": "listOrdered",
  todo: "checkSquare",
  quote: "quote",
  code: "code",
  divider: "minus",
  table: "table",
  callout: "callout",
  toggle: "toggle",
  note: "pencil",
  tip: "flame",
  warning: "alert",
  // Boards (#ux5cukze): the board icon, not the page one.
  whiteboard: "board",
  "embed-whiteboard": "board",
  "board-template": "board",
};

/** Floating `/` menu. Positioned from the suggestion's client rect. */
export function SlashMenu({ items, index, left, top, onSelect, onHover, id }: SlashMenuProps) {
  const t = useT();
  const pointerMoved = usePointerMovedSinceOpen();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [atBottom, setAtBottom] = useState(false);
  useActiveOptionVisible(menuRef, index, items.length);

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

  return (
    <div
      ref={menuRef}
      className={`slash-menu${overflowing ? " is-scrollable" : ""}`}
      data-testid="slash-menu"
      id={id}
      role="listbox"
      aria-label={t("slash.menuLabel")}
      style={{ left, top }}
      onScroll={measure}
    >
      {items.map((item, itemIndex) => (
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
            ) : (
              <Icon name={SLASH_ICONS[item.key] ?? "file"} size={17} />
            )}
          </span>
          <span className="slash-menu-copy">
            <span className="slash-menu-title">{item.title}</span>
            <span className="slash-menu-hint">{item.hint}</span>
          </span>
        </button>
      ))}
      {overflowing && !atBottom ? <div className="slash-menu-fade" data-testid="slash-menu-fade" aria-hidden="true" /> : null}
    </div>
  );
}
