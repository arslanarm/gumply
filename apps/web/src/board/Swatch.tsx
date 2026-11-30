/** A colour swatch button for the context toolbars. */
import type { CSSProperties } from "react";
import { PALETTE, solidColor } from "./colors.js";
import { useT } from "../i18n/index.js";

export function Swatch({ value, label, active, onPick, defaultLook = "paper" }: {
  value: string | undefined;
  label: string;
  active: boolean;
  onPick: (value: string | undefined) => void;
  /** How the "default" swatch is painted: sticky paper, or the theme-following ink. */
  defaultLook?: "paper" | "ink";
}) {
  const isDefault = value === undefined;
  const inkDefault = isDefault && defaultLook === "ink";
  return (
    <button
      type="button"
      className={`board-swatch${active ? " is-active" : ""}${isDefault ? " is-default" : ""}${inkDefault ? " is-ink" : ""}`}
      style={{ "--swatch": solidColor(value) ?? "var(--board-ink)" } as CSSProperties}
      aria-label={label}
      aria-pressed={active}
      data-tooltip={label}
      data-testid={`board-color-${value ?? "default"}`}
      onClick={() => onPick(value)}
    />
  );
}

/** Default plus the six presets. */
export function Palette({ current, onPick, defaultLook = "paper", defaultLabel }: {
  current: string | null | undefined;
  onPick: (value: string | undefined) => void;
  defaultLook?: "paper" | "ink";
  /** Names the default swatch when it means the theme-following ink, not sticky paper. */
  defaultLabel?: string;
}) {
  useT();
  return (
    <div className="board-context-group">
      {PALETTE.map((entry) => (
        <Swatch
          key={entry.value ?? "default"}
          value={entry.value}
          label={entry.value === undefined ? defaultLabel ?? entry.label : entry.label}
          active={current === entry.value}
          onPick={onPick}
          defaultLook={defaultLook}
        />
      ))}
    </div>
  );
}
