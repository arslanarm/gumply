/** A colour swatch button for the context toolbars. */
import { useEffect, useRef, useState, type CSSProperties } from "react";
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

/**
 * The "+" swatch: a native colour input styled like a swatch (#yydg5ysh).
 * The input stays focusable; the label makes the whole dot open the picker.
 *
 * A picker drag fires `input` for every step: `onPreview` follows the colour
 * live (so the pen previews it), but `onCommit` runs only on the native
 * `change` (the picker closes/commits), so one drag adds one recent colour.
 */
export function CustomColorSwatch({ value, label, onPreview, onCommit, testId, className }: {
  value: string | undefined;
  label: string;
  onPreview: (hex: string) => void;
  onCommit: (hex: string) => void;
  testId: string;
  className: string;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  const normalized = value && /^#[0-9a-f]{6}$/.test(value) ? value : "#000000";
  const [current, setCurrent] = useState(normalized);
  useEffect(() => {
    setCurrent(normalized);
  }, [normalized]);
  useEffect(() => {
    const field = inputRef.current;
    if (!field) return;
    const commit = () => commitRef.current(field.value);
    field.addEventListener("change", commit);
    return () => field.removeEventListener("change", commit);
  }, []);
  return (
    <label className={className} title={label}>
      <span aria-hidden="true">+</span>
      <input
        ref={inputRef}
        type="color"
        className="visually-hidden"
        aria-label={label}
        value={current}
        data-testid={testId}
        onChange={(event) => {
          setCurrent(event.target.value);
          onPreview(event.target.value);
        }}
      />
    </label>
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
