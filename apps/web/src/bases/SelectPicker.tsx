import { useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { selectedValues, type BaseValue, type SelectSettings } from "@gumply/core";
import { Icon } from "../components/Icon.js";
import { useT } from "../i18n/index.js";

/**
 * #7prbquxu phase 3 (spec/database-tables §6, mock-up 2): a Select or Multi-select cell's editor.
 * "Search or add an option…", the options in their order with the current one(s) ticked; Enter picks the
 * highlighted match, or adds what was typed as a new option when nothing matches. A Select closes on a pick; a Multi-select stays
 * open for the next. A value outside the options (typed in Obsidian) is offered as "Add as option".
 */
/**
 * #7prbquxu (@polish-dev, @lead): where a Select cell's picker goes. Under the cell, or above it when it doesn't fit
 * below and there's more room above, never taller than the room on its side. Measured against the **visual**
 * viewport (`view`): on iOS the keyboard shrinks it, not the window, and the page may be scrolled inside it.
 * `windowHeight` turns "above" into a CSS `bottom` for the fixed position.
 */
export function pickerPlacement(
  box: { top: number; bottom: number; left: number; width: number },
  natural: number,
  view: { width: number; height: number; offsetTop: number; offsetLeft?: number },
  windowHeight: number,
): { left: number; width: number; maxHeight: number; top?: number; bottom?: number } {
  const below = view.offsetTop + view.height - box.bottom;
  const above = box.top - view.offsetTop;
  const up = below < natural + 8 && above > below;
  const width = Math.max(box.width, 224);
  const offsetLeft = view.offsetLeft ?? 0;
  const left = Math.max(offsetLeft + 8, Math.min(box.left, offsetLeft + view.width - width - 8));
  const maxHeight = Math.max(96, (up ? above : below) - 8);
  return up ? { left, width, maxHeight, bottom: windowHeight - box.top } : { left, width, maxHeight, top: box.bottom };
}

/** How long after a resize a scroll is taken as the browser's own (scroll anchoring), not the user's. */
const RESIZE_SETTLE_MS = 500;

export function SelectPicker(props: {
  settings: SelectSettings;
  value: BaseValue;
  /** The first typed character, when typing on the active cell opened the picker. */
  initialQuery?: string;
  /** Opened without a typed character (a click or a key): start on the cell's current value, so Enter keeps it. */
  startAtCurrent?: boolean;
  onChange: (next: string | string[] | null) => Promise<boolean>;
  /** Add a value to this base's options (its colour is chosen there). */
  onAddOption: (value: string) => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  const multi = props.settings.kind === "multiselect";
  const current = selectedValues(props.value);
  // A picker opened without a typed character (a click or a key) starts on the cell's value, so
  // Enter there keeps it (no extra render). A Multi-select opens on its first selected value too.
  const startsAtCurrent = props.startAtCurrent === true && (props.initialQuery ?? "").trim() === "";
  // On the current value when there is one; an empty cell starts with no active option, so the
  // screen reader isn't told Enter would pick an option it only closes on (pass 8).
  const initialHighlight = startsAtCurrent ? props.settings.options.findIndex((option) => option.value === current[0]) : 0;
  const [query, setQuery] = useState(props.initialQuery ?? "");
  const [highlight, setHighlight] = useState(initialHighlight);
  // A deliberate move (arrows) or a typed filter, after which Enter picks: a picker opened without one
  // keeps the no-change rule until then (Enter right after opening only closes it, writing nothing).
  const [navigated, setNavigated] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // A combobox (the search) that controls the listbox: a screen reader hears the options and the highlighted one
  // wherever the picker sits in the page (it is in a portal).
  const listId = useId();
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<CSSProperties>({ top: 0, left: 0 });
  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;
  // Before the next key reaches the page (typing on an active cell opens this mid-word): no letter is lost.
  useLayoutEffect(() => inputRef.current?.focus({ preventScroll: true }), []);
  // #pzqmduua: the picker lives on the page's top layer (a portal), placed by its cell. Inside the table a row's paint
  // containment and the table's own scroll box clipped it, so it was focused and taking keys but couldn't be seen.
  // Under the cell, or above it when it doesn't fit below and there's more room above; it follows a scroll.
  useLayoutEffect(() => {
    let natural: number | undefined;
    // #7prbquxu (§8 follow-up): once a **scroll** takes its cell out of the table's visible box (under the sticky
    // header, or past the bottom), the picker closes, like Escape (nothing is written), instead of floating over the
    // header. Only a scroll: opening it, or a resize (a phone's on-screen keyboard shrinking the window), just places
    // it (@polish-dev).
    const scrolledAway = () => {
      const cell = anchorRef.current?.parentElement;
      const scroller = cell?.closest(".base-table-scroll");
      if (!cell || !scroller) return false;
      const box = cell.getBoundingClientRect();
      const frame = scroller.getBoundingClientRect();
      const head = scroller.querySelector(".base-table-head")?.getBoundingClientRect().bottom ?? frame.top;
      // The footer row is sticky too (@polish-dev): a cell under it is out of view.
      const foot = scroller.querySelector(".base-table-foot")?.getBoundingClientRect().top ?? frame.bottom;
      const middle = (box.top + box.bottom) / 2;
      return middle < Math.max(frame.top, head) || middle > Math.min(frame.bottom, foot);
    };
    const placeIt = () => {
      const cell = anchorRef.current?.parentElement;
      const picker = pickerRef.current;
      if (!cell || !picker) return;
      // Its own height, from before any cap (so a scroll doesn't flip it back and forth).
      natural ??= picker.offsetHeight;
      const visual = window.visualViewport;
      const view = visual
        ? { width: visual.width, height: visual.height, offsetTop: visual.offsetTop, offsetLeft: visual.offsetLeft }
        : { width: window.innerWidth, height: window.innerHeight, offsetTop: 0 };
      setPlace(pickerPlacement(cell.getBoundingClientRect(), natural, view, window.innerHeight));
    };
    // A resize (a phone keyboard showing) can make the browser move the table's scroll by itself (scroll
    // anchoring), which fires a scroll event: one that soon after a resize only places the picker
    // (trial-main25). `visualViewport` is what a phone's keyboard resizes.
    // If that leaves the cell out of the table's visible box, the cell is brought back into it (below the sticky
    // head, which `scrollIntoView` alone ignores), so the open, focused picker is never typed into unseen
    // (@opus-hunter, @lead). When the window ends, the picker closes only if the cell is out of view still: then
    // the user scrolled it away.
    let resizedAt = -Infinity;
    let recheck: number | undefined;
    const bringBack = () => {
      const cell = anchorRef.current?.parentElement;
      const scroller = cell?.closest(".base-table-scroll");
      const head = scroller?.querySelector<HTMLElement>(".base-table-head");
      const foot = scroller?.querySelector<HTMLElement>(".base-table-foot");
      if (!cell) return;
      // Clear of both sticky rows: the head above, the foot below (@polish-dev).
      cell.style.scrollMarginTop = `${head?.offsetHeight ?? 0}px`;
      cell.style.scrollMarginBottom = `${foot?.offsetHeight ?? 0}px`;
      cell.scrollIntoView({ block: "nearest" });
      cell.style.scrollMarginTop = "";
      cell.style.scrollMarginBottom = "";
    };
    const onResize = () => {
      resizedAt = performance.now();
      if (scrolledAway()) bringBack();
      placeIt();
      window.clearTimeout(recheck);
      recheck = window.setTimeout(() => {
        if (scrolledAway()) closeRef.current();
      }, RESIZE_SETTLE_MS + 50);
    };
    const onScroll = () => {
      const settling = performance.now() - resizedAt <= RESIZE_SETTLE_MS;
      if (!settling && scrolledAway()) {
        closeRef.current();
        return;
      }
      if (settling && scrolledAway()) bringBack();
      placeIt();
    };
    placeIt();
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    return () => {
      window.clearTimeout(recheck);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
    };
  }, []);

  const trimmed = query.trim();
  const shown = useMemo(
    () => props.settings.options.filter((option) => option.value.toLowerCase().includes(trimmed.toLowerCase())),
    [props.settings.options, trimmed],
  );
  const exact = props.settings.options.some((option) => option.value === trimmed);
  // #pzqmduua: when nothing matches, Enter adds the query; that item is then the active option, so a screen reader
  // hears what Enter will do (and it's shown highlighted).
  const adding = shown.length === 0 && trimmed !== "" && !exact;
  const unknown = current.filter((item) => !props.settings.options.some((option) => option.value === item));

  const pick = async (value: string, fromKeyboard = false) => {
    // Enter on the option that's already selected closes without rewriting it; a click on
    // the tick still clears a single Select.
    if (!multi && fromKeyboard && current[0] === value) {
      props.onClose();
      return;
    }
    let next: string | string[] | null;
    if (multi) next = current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
    else next = current[0] === value ? null : value;
    const saved = await props.onChange(next);
    if (saved && !multi) props.onClose();
    if (multi) setQuery("");
  };
  const add = async (value: string) => {
    await props.onAddOption(value);
    await pick(value, true);
  };

  const picker = (
    <div
      ref={pickerRef}
      className="base-select-picker"
      style={place}
      data-testid="base-select-picker"
      role="dialog"
      aria-label={t("bases.selectSearch")}
      onBlur={(event) => {
        // The cell closes its editor when focus leaves it; focus moving inside the picker (in a portal now, so
        // outside the cell's DOM) mustn't count as leaving.
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) event.stopPropagation();
      }}
    >
      <input
        ref={inputRef}
        className="base-input"
        data-testid="base-select-search"
        placeholder={t("bases.selectSearch")}
        aria-label={t("bases.selectSearch")}
        role="combobox"
        aria-expanded={true}
        aria-autocomplete="list"
        aria-controls={listId}
        aria-activedescendant={shown[highlight] ? `${listId}-${highlight}` : adding ? `${listId}-add` : undefined}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setHighlight(0);
          setNavigated(true);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setNavigated(true);
            // From no active option (an empty cell), the first Down lands on option 0.
            setHighlight((at) => (at < 0 ? Math.min(0, shown.length - 1) : Math.min(at + 1, Math.max(shown.length - 1, 0))));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setNavigated(true);
            // From no active option, Up lands on the last.
            setHighlight((at) => (at < 0 ? shown.length - 1 : Math.max(at - 1, 0)));
          } else if (event.key === "Enter" && !event.ctrlKey && !event.metaKey) {
            // (Ctrl/Cmd+Enter goes on to the cell: it closes the picker and opens the row, #qchedmun R5.)
            event.preventDefault();
            // A picker opened without a typed character applies the single-Select rule to Multi too:
            // Enter right after opening only closes it, so the key or click can't add or remove a value
            // (#1.0 hunt finding 1). A deliberate arrow move or a typed filter opts into picking.
            if (startsAtCurrent && !navigated && trimmed === "") {
              props.onClose();
              return;
            }
            // The highlighted match first (typing "C" and Enter picks "Cook"); a new option only when nothing
            // matches. Adding next to a match is the "Add “…”" item.
            if (shown[highlight]) void pick(shown[highlight]!.value, true);
            else if (trimmed && !exact) void add(trimmed);
          } else if (event.key === "Escape") {
            event.preventDefault();
            props.onClose();
          }
        }}
      />
      <div className="base-select-options" id={listId} role="listbox" aria-multiselectable={multi || undefined}>
        {shown.map((option, index) => {
          const selected = current.includes(option.value);
          return (
            <button
              key={option.value}
              id={`${listId}-${index}`}
              type="button"
              role="option"
              aria-selected={selected}
              className={`base-select-option${index === highlight ? " is-highlighted" : ""}`}
              data-testid={`base-select-option-${option.value}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void pick(option.value)}
            >
              <span className="base-option" data-color={option.color}>
                {option.value}
              </span>
              {selected ? <Icon name="checkSquare" size={14} /> : null}
            </button>
          );
        })}
        {trimmed && !exact ? (
          <button
            id={`${listId}-add`}
            type="button"
            role="option"
            aria-selected={false}
            className={`base-select-option is-add${adding ? " is-highlighted" : ""}`}
            data-testid="base-select-add"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void add(trimmed)}
          >
            <Icon name="plus" size={14} />
            {t("bases.selectAdd", { value: trimmed })}
          </button>
        ) : null}
        {unknown.map((item) => (
          <button
            key={`unknown-${item}`}
            type="button"
            role="option"
            aria-selected={false}
            className="base-select-option is-add"
            data-testid="base-select-add-unknown"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void props.onAddOption(item)}
          >
            <span className="base-option is-unknown">{item}</span>
            {t("bases.selectAddAsOption")}
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <>
      <span ref={anchorRef} hidden />
      {createPortal(picker, document.body)}
    </>
  );
}
