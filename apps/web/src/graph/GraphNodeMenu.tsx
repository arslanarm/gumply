/**
 * #9ig2rdw5: a graph page's own menu (right-click on it): open it, pin it where it is, or let it go. Styled as the
 * sidebar's page menu; focus starts on its first item, the arrows move, Escape or a click elsewhere closes it.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n/index.js";
import { placeMenu, type MenuPlacement } from "../lib/menu-placement.js";

export interface GraphNodeMenuProps {
  title: string;
  pinned: boolean;
  /** Where it opens, in viewport px. */
  x: number;
  y: number;
  onOpen: () => void;
  onTogglePin: () => void;
  onClose: () => void;
}

export function GraphNodeMenu(props: GraphNodeMenuProps) {
  const t = useT();
  const listRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<MenuPlacement | null>(null);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const rect = list.getBoundingClientRect();
    setPlacement(placeMenu({ point: { x: props.x, y: props.y } }, { width: rect.width, height: rect.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [props.x, props.y]);
  // Focus once it's placed: a menu still hidden while it's measured can't take the focus.
  const placed = placement !== null;
  useEffect(() => {
    if (placed) listRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [placed]);

  useEffect(() => {
    const close = (event: Event) => {
      if (listRef.current?.contains(event.target as Node)) return;
      props.onClose();
    };
    document.addEventListener("pointerdown", close, true);
    window.addEventListener("blur", props.onClose);
    return () => {
      document.removeEventListener("pointerdown", close, true);
      window.removeEventListener("blur", props.onClose);
    };
  }, [props.onClose]); // eslint-disable-line react-hooks/exhaustive-deps

  const item = (testId: string, label: string, action: () => void) => (
    <button
      type="button"
      role="menuitem"
      data-testid={testId}
      onClick={() => {
        props.onClose();
        action();
      }}
    >
      {label}
    </button>
  );

  return createPortal(
    <div
      ref={listRef}
      className="page-menu-list is-at-pointer"
      role="menu"
      aria-label={t("graph.nodeMenu.label", { title: props.title })}
      data-testid="graph-node-menu"
      style={placement ? { left: placement.left, top: placement.top, maxHeight: placement.maxHeight } : { left: 0, top: 0, visibility: "hidden" }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        const items = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
        const at = items.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === "Escape") {
          event.preventDefault();
          props.onClose();
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const next = (at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
          items[next]?.focus();
        } else if (event.key === "Tab") {
          props.onClose();
        }
      }}
    >
      {item("graph-node-menu-open", t("graph.nodeMenu.open"), props.onOpen)}
      {item("graph-node-menu-pin", props.pinned ? t("graph.nodeMenu.unpin") : t("graph.nodeMenu.pin"), props.onTogglePin)}
    </div>,
    document.body,
  );
}
