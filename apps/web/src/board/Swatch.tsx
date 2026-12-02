/** A colour swatch button for the context toolbars. */
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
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
export function CustomColorSwatch({ value, label, onPreview, onCommit, testId, className, onOpen, onClose }: {
  value: string | undefined;
  label: string;
  onPreview: (hex: string) => void;
  onCommit: (hex: string) => void;
  testId: string;
  className: string;
  /** The native picker is opening (the host should stay mounted while it is up). */
  onOpen?: () => void;
  /** It closed: committed, or cancelled (the window got focus back). */
  onClose?: () => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const picking = useRef(false);
  const normalized = value && /^#[0-9a-f]{6}$/.test(value) ? value : "#000000";
  const [current, setCurrent] = useState(normalized);
  useEffect(() => {
    setCurrent(normalized);
  }, [normalized]);
  const markOpen = useCallback(() => {
    if (picking.current) return;
    picking.current = true;
    openRef.current?.();
  }, []);
  const markClosed = useCallback(() => {
    if (!picking.current) return;
    picking.current = false;
    closeRef.current?.();
  }, []);
  useEffect(() => {
    const field = inputRef.current;
    if (!field) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const commit = () => {
      commitRef.current(field.value);
      markClosed();
    };
    // The picker closed without a commit (Escape, click elsewhere, a cancel):
    // the input blurs when the page itself keeps focus (an in-page picker); a
    // separate OS window also takes the window focus away, so wait for that.
    const onBlur = () => {
      if (!document.hasFocus()) return;
      clearTimeout(timer);
      timer = setTimeout(markClosed, 0);
    };
    // An OS picker is a separate window: when the window gets focus back the
    // dialog is gone, whether the user committed or cancelled. Let a queued
    // `change` (the commit) run first.
    const onWindowFocus = () => {
      clearTimeout(timer);
      timer = setTimeout(markClosed, 0);
    };
    field.addEventListener("change", commit);
    field.addEventListener("blur", onBlur);
    window.addEventListener("focus", onWindowFocus);
    return () => {
      clearTimeout(timer);
      field.removeEventListener("change", commit);
      field.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onWindowFocus);
      // The host unmounting (Escape closes the palette) loses `picking` with
      // the element; tell the host now so it never stays pinned open.
      markClosed();
    };
  }, [markClosed]);
  return (
    <label className={className} title={label} onClick={markOpen}>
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
