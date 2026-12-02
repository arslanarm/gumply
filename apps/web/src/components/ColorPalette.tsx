/**
 * The colour palette (#h368c8ni), shared by the selection toolbar and the
 * editor's right-click menu: the last used colour first, then Text colour
 * and Background, each Default plus Obsidian's palette (and gray).
 *
 * Keyboard: arrows move through the grid (Left/Right in a row, Up/Down
 * between rows), Enter or Space applies, Escape is handled by the menu
 * around it.
 */
import type { Editor } from "@tiptap/core";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { t } from "../i18n/index.js";
import {
  applyColor,
  applyColorValue,
  COLOR_NAMES,
  currentColor,
  customColorValue,
  normalizeCustomHex,
  paletteName,
  type ColorKind,
  type ColorName,
} from "../editor/color.js";
import { CustomColorSwatch } from "../board/Swatch.js";

export interface ColorChoice {
  kind: ColorKind;
  /** null: Default (no colour), or a custom colour when `custom` is set. */
  name: ColorName | null;
  /** A custom colour as `#rrggbb`; fixed, never theme-adapted. */
  custom?: string | null;
}

const LAST_USED_KEY = "gumply.lastColor";
const RECENT_KEY = "gumply.recentTextColors";
const MAX_RECENT = 6;

/** The short "recent custom colours" list, newest first (same shape as the pen's). */
export function recentCustomColors(): string[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(RECENT_KEY) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    const colors: string[] = [];
    for (const item of raw) {
      const hex = normalizeCustomHex(item);
      if (hex && !colors.includes(hex)) colors.push(hex);
      if (colors.length === MAX_RECENT) break;
    }
    return colors;
  } catch {
    return [];
  }
}

function rememberRecentCustom(hex: string): string[] {
  const colors = [hex, ...recentCustomColors().filter((item) => item !== hex)].slice(0, MAX_RECENT);
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(colors));
  } catch {
    // Storage full or blocked: the list just doesn't grow.
  }
  return colors;
}

export function lastUsedColor(): ColorChoice | null {
  try {
    const value = JSON.parse(window.localStorage.getItem(LAST_USED_KEY) ?? "null") as ColorChoice | null;
    if (!value || (value.kind !== "text" && value.kind !== "background")) return null;
    if ((COLOR_NAMES as readonly string[]).includes(String(value.name))) {
      return { kind: value.kind, name: value.name as ColorName };
    }
    const custom = normalizeCustomHex(value.custom);
    if (custom) return { kind: value.kind, name: null, custom };
  } catch {
    // Unreadable: no last colour.
  }
  return null;
}

function rememberColor(choice: ColorChoice): void {
  const custom = normalizeCustomHex(choice.custom);
  if (!choice.name && !custom) return;
  try {
    window.localStorage.setItem(LAST_USED_KEY, JSON.stringify({ kind: choice.kind, name: choice.name, custom }));
  } catch {
    // Storage full or blocked: nothing to remember.
  }
}

/** "Red text", "Default background"… */
export function colorLabel(choice: ColorChoice): string {
  const custom = normalizeCustomHex(choice.custom);
  const name = custom ?? (choice.name ? t(`format.colors.${choice.name}`) : t("format.colorDefault"));
  return t(choice.kind === "text" ? "format.textColorNamed" : "format.backgroundNamed", { name });
}

/** Colour the selection and remember the choice (palette or custom). */
export function pickColor(editor: Editor, choice: ColorChoice): void {
  const custom = normalizeCustomHex(choice.custom);
  if (custom) applyColorValue(editor, choice.kind, customColorValue(choice.kind, custom));
  else applyColor(editor, choice.kind, choice.name);
  rememberColor({ ...choice, custom });
}

/** The small "A" sample of a choice, styled by the palette CSS. */
export function ColorSample({ choice }: { choice: ColorChoice }) {
  const custom = normalizeCustomHex(choice.custom);
  const style = custom
    ? choice.kind === "text"
      ? { color: custom }
      : { background: customColorValue("background", custom) ?? undefined }
    : undefined;
  return (
    <span
      className={`color-sample is-${choice.kind}`}
      data-palette={custom ? "custom" : choice.name ?? "default"}
      style={style}
      aria-hidden="true"
    >
      A
    </span>
  );
}

export interface ColorPaletteProps {
  editor: Editor;
  /** After a colour is applied. */
  onPick: () => void;
  /** Focus the first swatch on open (keyboard use). */
  autoFocus?: boolean;
  testId?: string;
  /** A native custom-colour picker is opening: keep the host mounted. */
  onPickerOpen?: () => void;
  /** It closed (committed or cancelled). */
  onPickerClose?: () => void;
}

export function ColorPalette({ editor, onPick, autoFocus, testId = "color-palette", onPickerOpen, onPickerClose }: ColorPaletteProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const last = lastUsedColor();
  const currentValue: Record<ColorKind, string | null> = {
    text: currentColor(editor, "text"),
    background: currentColor(editor, "background"),
  };
  const current: Record<ColorKind, ColorName | null> = {
    text: paletteName("text", currentValue.text),
    background: paletteName("background", currentValue.background),
  };
  const [recent, setRecent] = useState<string[]>(() => recentCustomColors());

  useEffect(() => {
    if (autoFocus) ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [autoFocus]);

  const pick = (choice: ColorChoice) => {
    pickColor(editor, choice);
    onPick();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const rows = [...(ref.current?.querySelectorAll<HTMLElement>(".color-palette-row") ?? [])].map((row) => [
      ...row.querySelectorAll<HTMLButtonElement>("button"),
    ]);
    const active = document.activeElement as HTMLButtonElement | null;
    let rowIndex = rows.findIndex((row) => row.includes(active!));
    if (rowIndex < 0) return;
    event.preventDefault();
    event.stopPropagation();
    let column = rows[rowIndex]!.indexOf(active!);
    if (event.key === "ArrowLeft") column -= 1;
    else if (event.key === "ArrowRight") column += 1;
    else if (event.key === "Home") column = 0;
    else if (event.key === "End") column = rows[rowIndex]!.length - 1;
    else rowIndex = (rowIndex + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
    const row = rows[rowIndex]!;
    // Wrap within the row; keep the column when changing rows (clamped).
    if (column < 0) column = row.length - 1;
    if (column >= row.length) column = event.key === "ArrowRight" ? 0 : row.length - 1;
    row[column]?.focus();
  };

  const swatch = (choice: ColorChoice, extraClass = "") => {
    const custom = normalizeCustomHex(choice.custom);
    const selected = custom
      ? currentValue[choice.kind] === customColorValue(choice.kind, custom)
      : current[choice.kind] === choice.name;
    const label = colorLabel(choice);
    return (
      <button
        key={`${choice.kind}-${custom ?? choice.name ?? "default"}`}
        type="button"
        className={`color-swatch${selected ? " is-selected" : ""}${extraClass}`}
        aria-label={label}
        aria-pressed={selected}
        data-tooltip={label}
        data-testid={`color-${choice.kind}-${custom ? `custom-${custom.slice(1)}` : choice.name ?? "default"}`}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => pick(choice)}
      >
        <ColorSample choice={choice} />
      </button>
    );
  };

  const section = (kind: ColorKind) => (
    <div className="color-palette-section" role="group" aria-label={t(kind === "text" ? "format.textColor" : "format.background")}>
      <div className="color-palette-title">{t(kind === "text" ? "format.textColor" : "format.background")}</div>
      <div className="color-palette-row">
        {[null, ...COLOR_NAMES].map((name) => swatch({ kind, name }))}
      </div>
      {recent.length > 0 ? (
        <>
          <div className="color-palette-title">{t("format.recentCustomColors")}</div>
          <div className="color-palette-row">
            {recent.map((hex) => swatch({ kind, name: null, custom: hex }))}
          </div>
        </>
      ) : null}
      <CustomColorSwatch
        value={recent[0]}
        label={t("format.customColor")}
        onPreview={() => undefined}
        onCommit={(hex) => {
          const custom = normalizeCustomHex(hex);
          if (!custom) return;
          setRecent(rememberRecentCustom(custom));
          pick({ kind, name: null, custom });
        }}
        testId={`color-custom-${kind}`}
        className="color-swatch color-swatch-custom"
        onOpen={onPickerOpen}
        onClose={onPickerClose}
      />
    </div>
  );

  return (
    <div ref={ref} className="color-palette" data-testid={testId} aria-label={t("format.colorLabel")} onKeyDown={onKeyDown}>
      {last ? (
        <div className="color-palette-section" role="group" aria-label={t("format.lastUsed")}>
          <div className="color-palette-title">{t("format.lastUsed")}</div>
          <div className="color-palette-row">
            <button
              type="button"
              className="color-last"
              data-testid="color-last-used"
              aria-label={`${t("format.lastUsed")}: ${colorLabel(last)}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pick(last)}
            >
              <ColorSample choice={last} />
              <span>{colorLabel(last)}</span>
            </button>
          </div>
        </div>
      ) : null}
      {section("text")}
      {section("background")}
    </div>
  );
}
