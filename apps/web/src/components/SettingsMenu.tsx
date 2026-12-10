/**
 * Settings popover (#7h5utv23): the interface language, what opens on startup,
 * and the appearance (theme, page font and width, v0.9 F #if236h9k); then the
 * dialogs (AI apps, version history, updates). The topbar keeps its one-click
 * theme toggle, and Cmd+K → "Language…" opens this too.
 */
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { LANGUAGES, useLanguage, useT, type LanguagePreference } from "../i18n/index.js";
import { chooseLanguage, languagePreference } from "../i18n/preference.js";
import { browserStorage, chooseTheme, loadThemePreference, themeName, type ThemePreference } from "../lib/theme.js";
import { setWebEmbedsShown, webEmbedsShown } from "../lib/web-embeds.js";
import { chooseLinkColor, loadLinkColor, type LinkColor } from "../lib/link-color.js";
import { COLOR_NAMES } from "../editor/color.js";
import {
  choosePageFont,
  choosePageWidth,
  loadPageFont,
  loadPageWidth,
  loadStartupMode,
  PAGE_FONTS,
  PAGE_WIDTHS,
  saveStartupMode,
  STARTUP_MODES,
  type PageFont,
  type PageWidth,
  type StartupMode,
} from "../lib/page-appearance.js";
import { Icon } from "./Icon.js";
import { useModal } from "../lib/modal.js";
import { apiTransportFetch, workerTransportEnabled } from "../api/worker-transport.js";
import { ExportError, exportVault } from "../lib/export-vault.js";
import { ImportError, importVaultFromFiles, importVaultFromZip } from "../lib/import-vault.js";
import { persistMessageKey, storageEstimate, storedPersistResult, type StorageEstimate } from "../lib/browser-start.js";

const THEMES: readonly ThemePreference[] = ["system", "light", "dark"];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function SettingsMenu({
  open,
  onOpenChange,
  onOpenMcp,
  onOpenHistory,
  onOpenUpdates,
  onOpenSync,
  onOpenAccount,
  startupPage,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A3: Settings → AI apps (MCP)…. */
  onOpenMcp?: () => void;
  /** D41: Settings → Version history (size, clear, the Syncthing hint). */
  onOpenHistory?: () => void;
  /** spec/auto-update: Settings → Updates… (desktop installs that update or are told). */
  onOpenUpdates?: () => void;
  /** C3 (dev flag): Settings → Sync… and Devices. */
  onOpenSync?: () => void;
  /** B8: Sign in, this browser as a device, shared computer, forget. */
  onOpenAccount?: () => void;
  /** v0.9 F: the page chosen for startup in this vault (its title, or null), and how to pick one. */
  /** `missing`: a page was chosen but is no longer in the vault (#chbpc9yb). */
  startupPage?: { title: string | null; missing?: boolean; onChoose: () => void };
}) {
  const t = useT();
  // Re-render when the language changes (the selected option moves).
  useLanguage();
  const [language, setLanguagePreference] = useState<LanguagePreference>(languagePreference);
  const [theme, setTheme] = useState<ThemePreference>(() => loadThemePreference(browserStorage()));
  const [font, setFont] = useState<PageFont>(loadPageFont);
  const [width, setWidth] = useState<PageWidth>(loadPageWidth);
  const [linkColor, setLinkColor] = useState<LinkColor>(loadLinkColor);
  const [webEmbeds, setWebEmbeds] = useState(webEmbedsShown);
  const [startup, setStartup] = useState<StartupMode>(loadStartupMode);
  const isBrowser = workerTransportEnabled();
  const [estimate, setEstimate] = useState<StorageEstimate | null>(null);
  const [includeHistory, setIncludeHistory] = useState(false);
  const [exportState, setExportState] = useState<"idle" | "working" | "done" | "cancelled" | "zip64" | "error">("idle");
  const [exportWarning, setExportWarning] = useState(false);
  const zipInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [importState, setImportState] = useState<"idle" | "working" | "done" | "quota" | "failed" | "cleanup">("idle");
  const [importTooLarge, setImportTooLarge] = useState(0);
  const [importSkipped, setImportSkipped] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const firstRef = useRef<HTMLSelectElement>(null);
  // A popover, not a modal: focus moves in on open and back to the Settings
  // button on Escape (#vefk9dwg); Tab may leave it.
  const popoverRef = useRef<HTMLDivElement>(null);
  useModal(popoverRef, { active: open, modal: false });

  useEffect(() => {
    if (!open) return;
    setLanguagePreference(languagePreference());
    setTheme(loadThemePreference(browserStorage()));
    setFont(loadPageFont());
    setWidth(loadPageWidth());
    setLinkColor(loadLinkColor());
    setStartup(loadStartupMode());
    if (isBrowser) void storageEstimate().then(setEstimate);
    firstRef.current?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) onOpenChange(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onOpenChange(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, onOpenChange]);

  const pickTheme = (next: ThemePreference) => {
    chooseTheme(next);
    setTheme(next);
  };

  const pickFont = (next: PageFont) => {
    choosePageFont(next);
    setFont(next);
  };
  const pickWidth = (next: PageWidth) => {
    choosePageWidth(next);
    setWidth(next);
  };
  const pickLinkColor = (next: LinkColor) => {
    chooseLinkColor(next);
    setLinkColor(next);
  };
  const pickStartup = (next: StartupMode) => {
    saveStartupMode(next);
    setStartup(next);
  };

  const themeRow = (
    <div className="settings-row">
      <span className="settings-label" id="settings-theme-label">
        {t("settings.theme.title")}
      </span>
      <div className="settings-segments" role="radiogroup" aria-labelledby="settings-theme-label">
        {THEMES.map((option) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={theme === option}
            className={`settings-segment${theme === option ? " is-active" : ""}`}
            data-testid={`settings-theme-${option}`}
            onClick={() => pickTheme(option)}
          >
            {themeName(option)}
          </button>
        ))}
      </div>
    </div>
  );
  // Roving tabindex: the group is one Tab stop; ←/→ (also ↑/↓) move and pick, as a radio group.
  const onLinkColorKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    if (buttons.length === 0) return;
    event.preventDefault();
    const current = Math.max(0, buttons.indexOf(document.activeElement as HTMLButtonElement));
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : event.key === "ArrowLeft" || event.key === "ArrowUp"
            ? (current - 1 + buttons.length) % buttons.length
            : (current + 1) % buttons.length;
    buttons[next]?.focus();
    buttons[next]?.click();
  };
  const linkColorRow = (
    <div className="settings-row">
      <span className="settings-label" id="settings-link-color-label">
        {t("settings.linkColor.title")}
      </span>
      <div
        className="settings-colors"
        role="radiogroup"
        aria-labelledby="settings-link-color-label"
        onKeyDown={onLinkColorKeyDown}
      >
        {([null, ...COLOR_NAMES] as LinkColor[]).map((name) => {
          const selected = linkColor === name;
          const label = name
            ? t("settings.linkColor.option", { name: t(`format.colors.${name}`) })
            : t("settings.linkColor.default");
          return (
            <button
              key={name ?? "default"}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              className={`color-swatch${selected ? " is-selected" : ""}`}
              aria-label={label}
              data-tooltip={label}
              data-testid={`settings-link-color-${name ?? "default"}`}
              onClick={() => pickLinkColor(name)}
            >
              {/* The letter previews the readable colour this option applies (not the raw palette),
                  so it matches the result and passes the Settings contrast check. */}
              <span
                className="color-sample is-text"
                aria-hidden="true"
                style={{ color: name ? `var(--link-${name})` : "var(--accent)" }}
              >
                A
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
  const webEmbedsRow = (
    <div className="settings-row">
      <label className="settings-label" htmlFor="settings-web-embeds">{t("settings.webEmbeds")}</label>
      <span className="settings-control">
        <input
          id="settings-web-embeds"
          type="checkbox"
          checked={webEmbeds}
          data-testid="settings-web-embeds"
          onChange={(event) => {
            setWebEmbeds(event.target.checked);
            setWebEmbedsShown(event.target.checked);
          }}
        />
        <span className="settings-hint">{t("settings.webEmbedsHint")}</span>
      </span>
    </div>
  );
  const fontRow = (
    <div className="settings-row">
      <span className="settings-label" id="settings-font-label">
        {t("settings.font.title")}
      </span>
      <div className="settings-segments" role="radiogroup" aria-labelledby="settings-font-label">
        {PAGE_FONTS.map((option) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={font === option}
            className={`settings-segment is-font-sample${font === option ? " is-active" : ""}`}
            data-testid={`settings-font-${option}`}
            onClick={() => pickFont(option)}
          >
            <span className={`font-sample is-${option}`} aria-hidden="true">
              Ag
            </span>
            <span className="font-name">{t(`settings.font.${option}`)}</span>
          </button>
        ))}
      </div>
    </div>
  );
  const widthRow = (
    <div className="settings-row">
      <span className="settings-label" id="settings-width-label">
        {t("settings.width.title")}
      </span>
      <div className="settings-segments" role="radiogroup" aria-labelledby="settings-width-label">
        {PAGE_WIDTHS.map((option) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={width === option}
            className={`settings-segment${width === option ? " is-active" : ""}`}
            data-testid={`settings-width-${option}`}
            onClick={() => pickWidth(option)}
          >
            {t(`settings.width.${option}`)}
          </button>
        ))}
      </div>
    </div>
  );
  const startupRow = (
    <div className="settings-row">
      <label className="settings-label" htmlFor="settings-startup">
        {t("settings.startup.title")}
      </label>
      <select
        id="settings-startup"
        className="settings-select"
        data-testid="settings-startup"
        value={startup}
        onChange={(event) => {
          const next = event.target.value as StartupMode;
          pickStartup(next);
          // Choosing "A page I choose" with none chosen yet opens the picker at once.
          if (next === "page" && startupPage && !startupPage.title) {
            onOpenChange(false);
            startupPage.onChoose();
          }
        }}
      >
        {STARTUP_MODES.map((option) => (
          <option key={option} value={option}>
            {t(`settings.startup.${option}`)}
          </option>
        ))}
      </select>
      {startup === "page" && startupPage ? (
        <button
          type="button"
          className="settings-startup-page"
          data-testid="settings-startup-choose"
          onClick={() => {
            onOpenChange(false);
            startupPage.onChoose();
          }}
        >
          <span className={`settings-startup-page-title${startupPage.missing ? " is-missing" : ""}`} data-testid="settings-startup-page-title">
            {startupPage.title ?? (startupPage.missing ? t("settings.startup.gone") : t("settings.startup.none"))}
          </span>
          <span className="settings-startup-page-action">{t("settings.startup.choose")}</span>
        </button>
      ) : null}
    </div>
  );

  const runExport = async () => {
    setExportState("working");
    setExportWarning(false);
    try {
      const result = await exportVault({
        includeHistory,
        fetchImpl: apiTransportFetch,
        onWarning: (code) => {
          if (code === "no-stream") setExportWarning(true);
        },
      });
      setExportState(result === "exported" ? "done" : "cancelled");
    } catch (error) {
      console.error("[gumply] export failed:", error);
      setExportState(error instanceof ExportError && error.code === "zip64" ? "zip64" : "error");
    }
  };

  const runImport = async (run: () => Promise<{ result: { tooLarge: string[]; refused: string[] } }>) => {
    setImportState("working");
    try {
      const outcome = await run();
      setImportTooLarge(outcome.result.tooLarge.length);
      setImportSkipped(outcome.result.refused.length);
      setImportState("done");
      // The imported vault is now active: boot the app on it.
      setTimeout(() => location.reload(), 300);
    } catch (error) {
      setImportState(
        error instanceof ImportError && error.code === "quota"
          ? "quota"
          : error instanceof ImportError && error.code === "cleanup"
            ? "cleanup"
            : "failed",
      );
    }
  };

  const persistResult = storedPersistResult();
  const browserImportRow = isBrowser ? (
    <div className="settings-browser" data-testid="settings-browser-import">
      <p className="settings-section-title">{t("browser.importTitle")}</p>
      <input
        ref={zipInputRef}
        type="file"
        accept=".zip,application/zip"
        hidden
        data-testid="import-zip-input"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void runImport(() => importVaultFromZip(file));
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        hidden
        {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
        data-testid="import-folder-input"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (files.length > 0) void runImport(() => importVaultFromFiles(files));
        }}
      />
      <div className="settings-browser-actions">
        <button type="button" className="button-secondary" data-testid="import-zip" disabled={importState === "working"} onClick={() => zipInputRef.current?.click()}>
          {t("browser.importZip")}
        </button>
        <button type="button" className="button-secondary" data-testid="import-folder" disabled={importState === "working"} onClick={() => folderInputRef.current?.click()}>
          {t("browser.importFolder")}
        </button>
      </div>
      {importState === "working" ? <p className="settings-hint" data-testid="import-status">{t("browser.importInProgress")}</p> : null}
      {importState === "done" ? (
        <p className="settings-hint" data-testid="import-status">
          {t("browser.importDone")}
          {importTooLarge > 0 ? ` ${t("browser.importTooLarge", { count: importTooLarge })}` : ""}
          {importSkipped > 0 ? ` ${t("browser.importSkipped", { count: importSkipped })}` : ""}
        </p>
      ) : null}
      {importState === "quota" ? <p className="settings-hint" data-testid="import-status">{t("browser.importQuota")}</p> : null}
      {importState === "cleanup" ? <p className="settings-hint" data-testid="import-status">{t("browser.importCleanupFailed")}</p> : null}
      {importState === "failed" ? <p className="settings-hint" data-testid="import-status">{t("browser.importFailed")}</p> : null}
    </div>
  ) : null;

  const browserExportRow = isBrowser ? (
    <div className="settings-browser" data-testid="settings-browser-export">
      <p className="settings-section-title">{t("browser.exportTitle")}</p>
      <label className="settings-hint">
        <input
          type="checkbox"
          data-testid="export-include-history"
          checked={includeHistory}
          onChange={(event) => setIncludeHistory(event.target.checked)}
        />{" "}
        {t("browser.exportIncludeHistory")}
      </label>
      <button type="button" className="button-primary" data-testid="export-vault" disabled={exportState === "working"} onClick={() => void runExport()}>
        {exportState === "working" ? t("browser.exportInProgress") : t("browser.exportButton")}
      </button>
      {exportState === "done" ? <p className="settings-hint" data-testid="export-status">{t("browser.exportDone")}</p> : null}
      {exportState === "cancelled" ? <p className="settings-hint" data-testid="export-status">{t("browser.exportCancelled")}</p> : null}
      {exportWarning ? <p className="settings-hint" data-testid="export-warning">{t("browser.exportNoStreamWarning")}</p> : null}
      {exportState === "zip64" ? <p className="settings-hint" data-testid="export-status">{t("browser.exportTooLarge")}</p> : null}
      {exportState === "error" ? <p className="settings-hint" data-testid="export-status">{t("browser.exportFailed")}</p> : null}
    </div>
  ) : null;

  const browserStorageRow = isBrowser ? (
    <div className="settings-browser" data-testid="settings-browser-storage">
      <p className="settings-section-title">{t("browser.storageTitle")}</p>
      <p className="settings-hint" data-testid="settings-browser-note">
        {t("browser.storageNote")}
      </p>
      {persistResult ? (
        <p className="settings-hint" data-testid="settings-browser-persist">
          {t(persistMessageKey(persistResult))}
        </p>
      ) : null}
      {estimate && estimate.used !== null && estimate.available !== null ? (
        <p className="settings-hint" data-testid="settings-browser-usage">
          {t("browser.storageUsage", { used: formatBytes(estimate.used), available: formatBytes(estimate.available) })}
        </p>
      ) : null}
    </div>
  ) : null;

  return (
    <div className="settings" ref={ref}>
      <button
        type="button"
        className={`icon-button${open ? " is-active" : ""}`}
        data-testid="settings-button"
        data-tooltip={t("settings.title")}
        aria-label={t("settings.title")}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        {/* A gear: the popover holds Language, Theme and AI apps, not just the language (#jn9vhndu). */}
        <Icon name="settings" size={16} />
      </button>
      {open ? (
        <div className="settings-popover" ref={popoverRef} role="dialog" aria-label={t("settings.title")} data-testid="settings-popover">
          <label className="settings-row">
            <span className="settings-label">{t("settings.language")}</span>
            <select
              ref={firstRef}
              className="settings-select"
              data-testid="settings-language"
              value={language}
              onChange={(event) => {
                const next = event.target.value as LanguagePreference;
                setLanguagePreference(next);
                void chooseLanguage(next);
              }}
            >
              <option value="system">{t("settings.languageSystem")}</option>
              {LANGUAGES.map((option) => (
                <option key={option.code} value={option.code} lang={option.code}>
                  {option.name}
                </option>
              ))}
            </select>
          </label>
          {/* Layout B (@lead, #if236h9k): startup next to language, then the visual settings together. */}
          {startupRow}
          {browserStorageRow}
          {browserExportRow}
          {browserImportRow}
          <p className="settings-section-title">{t("settings.appearance")}</p>
          {themeRow}
          {linkColorRow}
          {webEmbedsRow}
          {fontRow}
          {widthRow}
          {onOpenMcp ? (
            <button
              type="button"
              className="settings-link"
              data-testid="settings-mcp"
              onClick={() => {
                onOpenChange(false);
                onOpenMcp();
              }}
            >
              <Icon name="graph" size={15} />
              <span>{t("settings.mcp.open")}</span>
              <Icon name="chevronRight" size={14} />
            </button>
          ) : null}
          {onOpenHistory ? (
            <button
              type="button"
              className="settings-link"
              data-testid="settings-history"
              onClick={() => {
                onOpenChange(false);
                onOpenHistory();
              }}
            >
              <Icon name="clock" size={15} />
              <span>{t("history.title")}</span>
              <Icon name="chevronRight" size={14} />
            </button>
          ) : null}
          {onOpenSync ? (
            <button
              type="button"
              className="settings-link"
              data-testid="settings-sync"
              onClick={() => {
                onOpenChange(false);
                onOpenSync();
              }}
            >
              <Icon name="download" size={15} />
              <span>{t("settings.sync.open")}</span>
              <Icon name="chevronRight" size={14} />
            </button>
          ) : null}
          {onOpenAccount ? (
            <button
              type="button"
              className="settings-link"
              data-testid="settings-account"
              onClick={() => {
                onOpenChange(false);
                onOpenAccount();
              }}
            >
              <Icon name="download" size={15} />
              <span>{t("browserAccount.title")}</span>
              <Icon name="chevronRight" size={14} />
            </button>
          ) : null}
          {onOpenUpdates ? (
            <button
              type="button"
              className="settings-link"
              data-testid="settings-updates"
              onClick={() => {
                onOpenChange(false);
                onOpenUpdates();
              }}
            >
              <Icon name="download" size={15} />
              <span>{t("settings.updates.open")}</span>
              <Icon name="chevronRight" size={14} />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
