/**
 * Gumply desktop (D26): an Electron shell around the existing server.
 *
 * - The server runs in-process on 127.0.0.1 with a random free port and the
 *   chosen vault, and also serves the built web app, so the window loads one
 *   origin and all the web app's security rules (#rv57cvhm) apply unchanged.
 * - The window is sandboxed (contextIsolation, no Node, sandbox) with no
 *   preload API. It never navigates off the app origin: web and mail links
 *   open in the system browser, vault files in their default app.
 * - Settings (last/recent vaults, window state) live in `userData`, never in
 *   a vault.
 */
import "@gumply/sync-engine";
import { appendFileSync, createReadStream, createWriteStream, existsSync, fstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { homedir, hostname, tmpdir } from "node:os";
import { randomBytes, X509Certificate } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, Menu, nativeTheme, net, safeStorage, screen, session, shell, webFrameMain, type MenuItemConstructorOptions } from "electron";
import { startGumplyServer, type RunningServer } from "../../server/src/start.js";
import { instanceIdIn } from "../../server/src/instance-id.js";
import { logUnhandledRejections } from "../../server/src/last-resort.js";
import type { DesktopUpdates } from "../../server/src/desktop-updates.js";
import { applyUiStateChange, type UiState, type UiStateChange, type UiStateStore } from "../../server/src/ui-state.js";
import {
  loadSettings,
  saveSettings,
  withOpenedVault,
  withoutRecentVault,
  type DesktopSettings,
  type WindowState,
} from "./settings.js";
import { isAppDownload, isPrintDownload, pdfName, suggestedName } from "./downloads.js";
import { describeFlushes, flushAllSaved, flushSaved, NO_ANSWER, unsavedWindowNames, type WindowFlush } from "./flush-report.js";
import { desktopT, resolveDesktopLanguage } from "./i18n.js";
import { spellcheckLanguages } from "./spellcheck.js";
import { appFrameUrl, classifyNavigation, embedFrameUrl, isEmbedFrameName, mayReadClipboard, nestedFrameUrl, userGuideUrl, vaultFileAction, webEmbedFailureKind, newWindowUrl } from "./urls.js";
import { LogFile, redactForLog } from "./log-file.js";
import { exitMcp, hasFusermount, MCP_MODE_USAGE, mcpLaunchCommand, mcpModeArgs, mcpTracer, userNamespacesWork, type McpModeArgs } from "./mcp-mode.js";
import { runMcp } from "../../mcp/src/run.js";
import { clearStalePendingUpdate, installKind, listWindowsProcesses, REQUEST_HEADERS, RELEASES_URL, UpdateController, updaterCacheBase, type UpdaterLike } from "./updates.js";
import { UPDATE_PUBLIC_KEYS } from "./update-keys.js";
import { HttpStatusError, installerName, makeVerifier, publicKeyEntry, readCapped, SIGNED_FILE_TIMEOUT_MS } from "./update-signature.js";
import { SyncAuth } from "./sync-auth.js";
import { installSyncBridge, publishSyncState } from "./sync-bridge.js";
import { installVaultBridge } from "./vault-bridge.js";
import { reorderRecentVaults, vaultRailName, vaultRailStatus, type VaultRailEntry } from "./vault-rail.js";
import { VaultSwitcher } from "./vault-switch.js";
import { SafeStorageTokenStore } from "./sync-token-store.js";
import { SyncKeysStore } from "./sync/keys-store.js";
import { SyncSetup } from "./sync/setup.js";
import { createEngineHost, type SyncEngineHost } from "./sync/engine-host.js";
import { closeAfterSettle } from "./sync/quit.js";
import { createC3Handlers } from "./sync/bridge-handlers.js";
import { createLinkHandlers } from "./sync/link-handlers.js";
import { createSyncPorts } from "./sync/ports-impl.js";
import { startLinkEvents } from "./sync/link-events.js";
import type { SyncEvent } from "./sync/types.js";
import { openVaultStore } from "./sync/open-vault-store.js";
import { closeOpenBinding, runOpenVaultRound } from "./sync/host-start.js";
import { createHostKeeper } from "./sync/host-keeper.js";
import { startSyncTriggers } from "./sync/sync-triggers.js";
import { createLiveBridge, type LiveBridge } from "@gumply/sync-engine/live/live-bridge";
import { manifestBaseFor } from "@gumply/sync-engine/live/live-map-base";
import { createLiveLeft } from "@gumply/sync-engine/live/live-left";
import { createLiveOutside } from "@gumply/sync-engine/live/live-outside";
import { createLiveFolderGuard } from "./sync/live-folder-guard.js";
import { findBindingFor, type FoundBinding } from "./sync/binding-match.js";
import { FOLDER_REPLACED } from "./sync/engine/folder-id.js";
import { loadBindings } from "./sync/engine/onboarding.js";
import { createLiveOutbox } from "@gumply/sync-engine/live/live-outbox";
import { snapshotDifferingJoiner } from "@gumply/sync-engine/live/live-bind-snapshot";
import { LiveDocStore } from "@gumply/sync-engine/live/live-doc";
import { recordLiveSession } from "@gumply/sync-engine/live/live-history";
import type { VaultStore } from "../../server/src/vault-store.js";
import type { Binding } from "./sync/engine/onboarding.js";
import { loadIndex } from "./sync/engine/local-index.js";
import { deriveFrameKey } from "@gumply/sync-crypto";
import { ShareController } from "./sync/share.js";
import { accountEmail } from "./sync/member-names.js";
import { SharedVaults } from "./sync/shared-vaults.js";
import { parseFrontmatter } from "@gumply/core";
import { createHttpRemote } from "@gumply/sync-engine";
import { linuxPasswordStoreSwitch } from "./sync/password-store.js";
import { dbusCall, shouldWakeSecretService, wakeSecretService } from "./sync/keyring-wake.js";
import { plainTextStoreAllowed, resolveSyncConfig, syncConfigured, syncDisabledLogLine } from "./sync/server-config.js";

/**
 * Launch phases with the process's age in ms (#tcw8r7vc), kept for the
 * desktop tests: a slow first launch then says which phase was slow.
 */
const launchPhases: Array<[string, number]> = [];
(globalThis as { __gumplyLaunchPhases?: Array<[string, number]> }).__gumplyLaunchPhases = launchPhases;
/**
 * The app's log file (#yw65mcv9), or null in `--mcp` mode and if it couldn't
 * be opened. Set up once the mode is known, below.
 */
let logFile: LogFile | null = null;
function launchPhase(phase: string): void {
  const at = Math.round(process.uptime() * 1000);
  launchPhases.push([phase, at]);
  logFile?.write(`launch ${phase} ${at} ms`);
}
launchPhase("main-loaded");

// Tests only (spec/web-embeds §4): the local `*.gumply.test` HTTPS fixtures use
// a self-signed certificate, mapped to loopback by the test's resolver rule.
// Trust that one certificate, only under the test env var, never every cert.
const webEmbedTestCertificate = (() => {
  if (process.env.GUMPLY_WEB_EMBED_TEST !== "1" || !process.env.GUMPLY_WEB_EMBED_CERT) return null;
  try {
    return new X509Certificate(readFileSync(process.env.GUMPLY_WEB_EMBED_CERT)).fingerprint256;
  } catch {
    return null;
  }
})();
if (process.env.GUMPLY_WEB_EMBED_TEST === "1") {
  if (process.env.GUMPLY_WEB_EMBED_RESOLVER) {
    app.commandLine.appendSwitch("host-resolver-rules", process.env.GUMPLY_WEB_EMBED_RESOLVER);
  }
}
app.on("certificate-error", (event, _contents, url, _error, certificate, callback) => {
  if (!webEmbedTestCertificate) return callback(false);
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return callback(false);
  }
  if (!host.endsWith(".gumply.test")) return callback(false);
  try {
    if (new X509Certificate(certificate.data).fingerprint256 !== webEmbedTestCertificate) return callback(false);
  } catch {
    return callback(false);
  }
  event.preventDefault();
  callback(true);
});

const here = dirname(fileURLToPath(import.meta.url));
/** The built web app, copied next to this bundle by scripts/build.mjs. */
const WEB_ROOT = join(here, "web");
const isDev = !app.isPackaged;
let keyringWakeResult: string | null = null;
/**
 * Sync sign-in (C2) uses the OS keychain in packaged builds. Dev/tests that run
 * without a keyring ask for Chromium's `basic_text` store; the packaged branch
 * never reaches this, and the flag is checked again where auth is created.
 */
const allowPlainTextStore = plainTextStoreAllowed(isDev, process.env);
if (allowPlainTextStore) {
  app.commandLine.appendSwitch("password-store", "basic");
} else {
  // L2: Linux desktops outside GNOME/KDE need libsecret named explicitly, or
  // Chromium falls back to basic_text even with a Secret Service running.
  const store = linuxPasswordStoreSwitch({ platform: process.platform, env: process.env, argv: process.argv });
  if (store) app.commandLine.appendSwitch("password-store", store);
  // L3: wake the Secret Service before Electron picks the backend. Logged once
  // logging opens; bounded to 2 s and never a hard startup requirement.
  if (shouldWakeSecretService({ platform: process.platform, store, env: process.env })) {
    keyringWakeResult = wakeSecretService({ call: dbusCall() });
  }
}

/**
 * THIRD_PARTY_NOTICES (#mbim529b): shipped next to the app as a .txt (opens
 * on every OS without asking which app to use); in dev, the repo's .md.
 */
export function noticesPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "THIRD_PARTY_NOTICES.txt")
    : join(here, "..", "..", "..", "THIRD_PARTY_NOTICES.md");
}

// One settings folder in dev and packaged builds: ~/.config/Gumply on Linux
// (dev would otherwise use the package name, "@gumply/desktop").
// #35q6kt6e: a rejection nothing handled (in the shell or the in-process
// server) is logged, never the end of the app. Installed once per process.
logUnhandledRejections();
app.setName("Gumply");
// Tests (and anyone who wants a separate profile) can move the settings.
if (process.env.GUMPLY_DESKTOP_USER_DATA) app.setPath("userData", resolve(process.env.GUMPLY_DESKTOP_USER_DATA));
/**
 * #vduteee7 (@graph-dev's review): the app's own data folder, read before `--mcp` swaps `userData` for a throwaway
 * one (A3). This installation's id lives here, for the window's server and for `--mcp` alike, so a rename an MCP
 * process leaves half done is the app's to finish. A3 still holds: `--mcp` only ever creates the one `instance-id`
 * file here, and only on a rename it journals (`ensure()`); never settings.
 */
const appUserData = app.getPath("userData");

/**
 * A3: `--mcp` launches never touch the app's settings folder (recent vaults,
 * window state). Chromium still keeps some state of its own (Local State,
 * GPU cache, crash reports): it goes to a throwaway folder, removed on exit.
 */
// The first user argument: after the executable when packaged, after the app folder in development.
const mcpMode = mcpModeArgs(process.argv, app.isPackaged ? 1 : 2);

// GUMPLY_MCP_TRACE=<file>: the --mcp support trace (docs/mcp.md), a no-op when unset.
const trace = mcpTracer(process.env.GUMPLY_MCP_TRACE, appendFileSync);
if (mcpMode && process.env.GUMPLY_MCP_TRACE) {
  const fdKind = (fd: number): string => {
    try {
      const stats = fstatSync(fd);
      return stats.isFIFO() ? "fifo" : stats.isCharacterDevice() ? "char" : stats.isFile() ? "file" : stats.isSocket() ? "socket" : "other";
    } catch (error) {
      return `error:${(error as NodeJS.ErrnoException).code ?? "?"}`;
    }
  };
  trace(`gumply ${app.getVersion()} argv=${JSON.stringify(process.argv)} packaged=${app.isPackaged} mcp=${JSON.stringify(mcpMode)} fds=${[0, 1, 2].map(fdKind).join(",")}`);
}
let mcpThrowaway: string | null = null;
if (mcpMode) {
  // A process stopped by a signal can't clean up: older leftovers go now.
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  try {
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith("gumply-mcp-")) continue;
      const path = join(tmpdir(), name);
      if (statSync(path).mtimeMs < dayAgo) rmSync(path, { recursive: true, force: true });
    }
  } catch {
    // Not ours to fail on.
  }
  const throwaway = mkdtempSync(join(tmpdir(), "gumply-mcp-"));
  mcpThrowaway = throwaway;
  app.setPath("userData", throwaway);
  app.setPath("sessionData", throwaway);
  app.setPath("crashDumps", join(throwaway, "Crashpad"));
  app.disableHardwareAcceleration();
  const removeThrowaway = () => rmSync(throwaway, { recursive: true, force: true });
  process.on("exit", removeThrowaway);
  app.on("will-quit", removeThrowaway);
}

/** G2: per launch; the app's page gets it from /api/health and names print hand-offs with it. */
const printToken = randomBytes(12).toString("hex");

let settings: DesktopSettings;
let server: RunningServer | null = null;
let vaultPath: string | null = null;
/**
 * #vhdp68sm (N8): the app's windows, all on the same vault and server. The first is the main
 * window: its size and position are remembered, and it's the one a vault switch reloads. Commands
 * from the menu go to the window in front.
 */
const windows = new Set<BrowserWindow>();
let mainWindow: BrowserWindow | null = null;
/**
 * #gdsdpi7a: how to bring a window back after a crash or a hang. Each window
 * registers one; a second launch uses it to reload the app and clear the
 * crash-page state instead of only focusing a dead window.
 */
const windowRevive = new WeakMap<BrowserWindow, (forceCrash: boolean) => void>();

/** Every window still open. */
function liveWindows(): BrowserWindow[] {
  return [...windows].filter((win) => !win.isDestroyed());
}

/** The window in front (focused), else the main one, else any: menus, dialogs and commands go here. */
function activeWindow(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && windows.has(focused) && !focused.isDestroyed()) return focused;
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  return liveWindows()[0] ?? null;
}
/** Set once the pages are flushed and the app may really quit (#3t6v62cb). */
let quitting = false;
/** Auto-update (spec/auto-update, D42); null in development, unpacked and `--mcp` runs. */
let updates: UpdateController | null = null;
/** "Restart now": install at this quit, then start again. */
let restartAfterQuit = false;

/**
 * A structured line in the app's log file (#yw65mcv9). Only events from a
 * fixed allow-list go through here; free text from the server or the page
 * (titles, ids, URLs, error messages) never does. The vault, app-data and home
 * paths are redacted as a second line of defence.
 */
function logLine(message: string): void {
  logFile?.write(redactForLog(message, { vault: vaultPath, userData: appUserData, home: homedir() }));
}

/**
 * L1: packaged builds resolve the production endpoints; dev keeps the env
 * overrides. Until the deploy sets a client id, sync stays off in packaged builds.
 */
const syncConfig = resolveSyncConfig({ isDev, env: process.env });
const syncEnabled = syncConfigured(syncConfig);

/** An error as a fixed tag plus name/code: never its message or a stack with paths. */
function errorTag(error: unknown): string {
  const value = error as { name?: unknown; code?: unknown } | null;
  const name = String(value?.name ?? "Error").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40) || "Error";
  const code = value?.code;
  return typeof code === "string" || typeof code === "number" ? `${name} code=${code}` : name;
}

/** Open `<userData>/logs` and write the launch phases already recorded. */
function startLogging(): void {
  try {
    logFile = new LogFile({ dir: join(appUserData, "logs") });
    // Phases before the log existed ("main-loaded") still get a line.
    for (const [phase, at] of launchPhases) logFile.write(`launch ${phase} ${at} ms`);
    logLine(`log started, version ${app.getVersion()}, pid ${process.pid}`);
    if (keyringWakeResult) logLine(`keyring: ${keyringWakeResult}`);
  } catch (error) {
    console.error("[gumply-desktop] could not open the log file:", error);
    logFile = null;
  }
}

/** A second launch says one line and leaves the running instance's log alone. */
function noteSecondLaunch(): void {
  try {
    const log = new LogFile({ dir: join(appUserData, "logs"), rotate: false });
    log.write(`second launch pid ${process.pid}: handing over to the running instance`);
  } catch {
    // No log is not a reason to fail the launch.
  }
}

/** Help → Open Logs Folder, and the page's bridge: open `<userData>/logs` only. */
function openLogsFolder(): void {
  if (logFile) void shell.openPath(logFile.dir);
}

/**
 * The menu and dialog language (#7h5utv23): the app's `gumply:language`
 * preference (mirrored here with its other preferences, #c7fzzxk8), else the
 * system's.
 */
const LANGUAGE_KEY = "gumply:language";
function tr(key: string, vars?: Record<string, string | number>): string {
  return desktopT(resolveDesktopLanguage(settings?.uiState[LANGUAGE_KEY], app.getLocale()), key, vars);
}

function persist(next: DesktopSettings): void {
  settings = next;
  try {
    saveSettings(app.getPath("userData"), settings);
  } catch (error) {
    console.error("[gumply-desktop] could not save settings:", error);
  }
}

// --- UI preferences (#c7fzzxk8) -------------------------------------------
// The window loads the app from a random port, so its `localStorage` starts
// empty on every launch. The app mirrors its `gumply:*` keys to the server
// (`GET/PUT /api/ui/state`), which keeps them here, in the desktop settings.

type UiStateListener = (change: UiStateChange, state: UiState) => void;
const uiStateListeners = new Set<UiStateListener>();

/** React to preference changes (e.g. rebuild the menu for `gumply:language`). */
export function onUiStateChange(listener: UiStateListener): () => void {
  uiStateListeners.add(listener);
  return () => uiStateListeners.delete(listener);
}

const uiStateStore: UiStateStore = {
  get: () => settings.uiState,
  update: (change) => {
    const next = applyUiStateChange(settings.uiState, change);
    persist({ ...settings, uiState: next });
    for (const listener of uiStateListeners) listener(change, next);
    return next;
  },
};

/**
 * Spellcheck follows the app's language (1.0 N3): the interface language's
 * dictionary first, then the system's own when it's another language. macOS
 * uses the system spellchecker, which picks languages itself.
 */
function applySpellcheckLanguages(): void {
  if (process.platform === "darwin" || !app.isReady()) return;
  const spellcheck = session.defaultSession;
  const ui = resolveDesktopLanguage(settings?.uiState[LANGUAGE_KEY], app.getLocale());
  const languages = spellcheckLanguages(ui, app.getLocale(), spellcheck.availableSpellCheckerLanguages);
  if (languages.length === 0) return;
  try {
    spellcheck.setSpellCheckerLanguages(languages);
  } catch (error) {
    console.error("[gumply-desktop] could not set the spellcheck languages:", error);
  }
}

// A new interface language in the app: the menu and spellcheck follow it (#7h5utv23, N3).
onUiStateChange((change) => {
  if (change.set?.[LANGUAGE_KEY] !== undefined || change.remove?.includes(LANGUAGE_KEY)) {
    buildMenu();
    applySpellcheckLanguages();
  }
  if (change.set?.["gumply:vault-rail"] !== undefined || change.remove?.includes("gumply:vault-rail")) buildMenu();
});

/**
 * The saved theme paints the first frame: Electron's own theme follows it
 * while the page loads (the page's pre-paint script reads the system theme
 * then), and goes back to "system" once the page has its preferences.
 */
function themeForFirstPaint(): void {
  const saved = settings.uiState["gumply:theme"];
  nativeTheme.themeSource = saved === "dark" || saved === "light" ? saved : "system";
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// --- vault ---------------------------------------------------------------

async function pickExistingVault(): Promise<string | null> {
  const result = await dialog.showOpenDialog({
    title: tr("vault.openTitle"),
    message: tr("vault.openMessage"),
    buttonLabel: tr("vault.openButton"),
    properties: ["openDirectory", "createDirectory"],
  });
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]!;
}

/** Documents/Gumply, unless a vault (an accepted shared one) already lives in it: never nest them. */
function newVaultPath(): string {
  const base = join(app.getPath("documents"), "Gumply");
  return settings.recentVaults.some((vault) => resolve(vault).startsWith(base + sep)) ? `${base} (2)` : base;
}

async function pickNewVault(): Promise<string | null> {
  const result = await dialog.showSaveDialog({
    title: tr("vault.createTitle"),
    message: tr("vault.createMessage"),
    buttonLabel: tr("vault.createButton"),
    defaultPath: newVaultPath(),
    properties: ["createDirectory", "showOverwriteConfirmation"],
  });
  if (result.canceled || !result.filePath) return null;
  mkdirSync(result.filePath, { recursive: true });
  return result.filePath;
}

/** First start: explain, then open or create a vault (or quit). */
async function chooseFirstVault(): Promise<string | null> {
  for (;;) {
    const { response } = await dialog.showMessageBox({
      type: "question",
      title: tr("vault.welcomeTitle"),
      message: tr("vault.welcomeMessage"),
      detail: tr("vault.welcomeDetail"),
      buttons: [tr("vault.welcomeOpen"), tr("vault.welcomeCreate"), tr("vault.welcomeQuit")],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (response === 2) return null;
    const picked = response === 0 ? await pickExistingVault() : await pickNewVault();
    if (picked) return picked;
  }
}

/** Start the server for `target`; the switcher calls this for a switch and for a restore. */
async function startServerForVault(target: string): Promise<RunningServer> {
  launchPhase("server-starting");
  // #yw65mcv9: redaction knows the target before the server (or its log) sees it,
  // including on a vault switch.
  vaultPath = target;
  const seedDemo = await sharedVaults().mayHaveDemo(target);
  return startGumplyServer({
    vaultPath: target,
    // D47: this installation's id, in app data (never the vault).
    instanceId: instanceIdIn(appUserData),
    // A random free port; GUMPLY_DESKTOP_PORT pins one (tests, debugging).
    port: Number(process.env.GUMPLY_DESKTOP_PORT ?? 0) || 0,
    host: "127.0.0.1",
    seedDemo,
    webRoot: WEB_ROOT,
    // The installer's version (set from the release tag), not the source default.
    version: app.getVersion(),
    desktop: true,
    uiState: uiStateStore,
    // spec/auto-update: Settings → Updates and the notice (only when this install can update or be told).
    ...(updates ? { updates: updatesForServer(updates) } : {}),
    // A3: Settings → MCP shows AI apps how to start this app's --mcp mode.
    mcpCommand: mcpLaunchCommand({
      execPath: process.execPath,
      packaged: app.isPackaged,
      appPath: app.getAppPath(),
      platform: process.platform,
      ...(process.env.APPIMAGE ? { appImage: process.env.APPIMAGE, fusermount: hasFusermount(existsSync) } : {}),
      ...(process.platform === "linux" && !app.isPackaged
        ? { userNamespaces: userNamespacesWork(existsSync, (command, args) => spawnSync(command, args, { stdio: "ignore", timeout: 2000 }).status) }
        : {}),
    }),
    printToken,
    // plan/sync §13.3 U6: "Show in folder" for a conflict copy or backup.
    revealFile: (absolutePath) => shell.showItemInFolder(absolutePath),
    log: (message) => console.log(message),
    // #dw2damj8: `store-read`/`server-start-slow` go to the app's own log.
    logEvent: (code) => logLine(code),
  });
}

/** After a server is up: settings, menu, windows and sync follow the open vault. */
async function onVaultOpened(opened: RunningServer, target: string): Promise<void> {
  server = opened;
  vaultPath = target;
  launchPhase("server-started");
  logLine(`server listening on 127.0.0.1:${new URL(opened.url).port}`);
  persist(withOpenedVault(settings, target));
  buildMenu();
  broadcastVaultRail();

  themeForFirstPaint();
  // A vault switch keeps only the main window, on the new vault (other windows showed the old one).
  for (const win of liveWindows()) if (win !== mainWindow) win.destroy();
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow({ main: true });
    launchPhase("window-created");
  }
  try {
    await mainWindow!.loadURL(`${opened.url}/`);
    launchPhase("page-loaded");
  } finally {
    nativeTheme.themeSource = "system";
  }
  void runSyncHostForOpenVault();
}

/**
 * #dw2damj8: every vault switch (menu, Open recent, rail) goes through one
 * queue. A newer request replaces a queued one, and a failed start reopens the
 * previous vault instead of leaving the app without a server.
 */
const vaultSwitcher = new VaultSwitcher<RunningServer>({
  start: (target) => startServerForVault(target),
  close: async (closing) => {
    // The page still showing belongs to this server; its rail commands say "switching".
    server = null;
    if (syncHost && vaultPath) {
      clearSyncPreviews?.();
      syncTriggers?.stop();
      syncTriggers = null;
      await closeOpenBinding(syncHost, vaultPath, (code) => logLine(code));
    }
    await closing.close();
  },
  // A server that arrives after its switch timed out was never shown: close it, no teardown.
  discard: (late) => late.close(),
  log: (code) => logLine(code),
  // Save what the page still holds before switching (#3t6v62cb).
  beforeClose: async () => (await flushRenderer()) || (await confirmUnsaved("switchVaults")),
  opened: (opened, target) => onVaultOpened(opened, target),
});

/** #r4vx3dvp: a short translated reason for the failure dialog; the raw code stays in the log. */
function switchFailureReasonKey(code: string): string {
  switch (code.toUpperCase()) {
    case "EPERM":
    case "EACCES":
      return "vault.reasonPermission";
    case "ENOENT":
      return "vault.reasonMissing";
    case "TIMEOUT":
      return "vault.reasonTimeout";
    default:
      return "vault.reasonGeneric";
  }
}

async function openVault(path: string): Promise<void> {
  const target = resolve(path);
  // Opening the vault that is already open is a no-op, not a flush/close/reload.
  if (server !== null && vaultPath !== null && target === vaultPath) return;
  if (!isDirectory(target)) {
    await dialog.showMessageBox({ type: "warning", message: tr("vault.missing"), detail: target });
    persist(withoutRecentVault(settings, target));
    buildMenu();
    return;
  }
  try {
    await vaultSwitcher.request(target);
  } catch (error) {
    const failure = error as { code?: unknown; restored?: unknown };
    const code = typeof failure.code === "string" ? failure.code : "unknown";
    const reason = tr(switchFailureReasonKey(code));
    await dialog.showMessageBox({ type: "warning", message: tr("vault.openFailed", { vault: vaultRailName(target), reason }) });
    // The previous vault is back and the window was reloaded: nothing more to do.
    if (failure.restored === true) return;
    // No server at all: let the user pick a vault (or quit).
    const chosen = await chooseFirstVault();
    if (!chosen) {
      app.quit();
      return;
    }
    await openVault(chosen);
  }
}

/**
 * Ask the page to save everything now and wait for the server to confirm
 * (#3t6v62cb). The web app exposes `window.__gumplyFlush()` (no preload or
 * IPC, D26); it resolves within 10 s with whether everything is on disk
 * (#8zc7xkgq: 3 s made a slow-but-fine save on a busy machine look failed).
 */
const FLUSH_WAIT_MS = 11_000;
/** How long a window gets to answer a tiny `executeJavaScript` ping (#bc9kq334). */
const PING_WAIT_MS = 2_000;

/** Ask one window's page to save everything; its answer, or NO_ANSWER after the wait. */
async function flushWindow(win: BrowserWindow): Promise<WindowFlush> {
  const name = win.isDestroyed() ? "" : win.getTitle();
  if (win.isDestroyed()) return { name, result: true };
  // #bc9kq334: a crashed page is gone; what it held was already lost with the
  // renderer, and its reload starts clean, so it counts as saved.
  if (win.webContents.isCrashed()) return { name, result: true };
  try {
    const result: unknown = await Promise.race([
      win.webContents.executeJavaScript(
        "window.__gumplyFlush ? window.__gumplyFlush() : (document.activeElement instanceof HTMLElement && document.activeElement.blur(), new Promise((r) => setTimeout(() => r(true), 800)))",
      ),
      new Promise((resolve) => setTimeout(() => resolve(NO_ANSWER), FLUSH_WAIT_MS)),
    ]);
    return { name, result };
  } catch {
    return { name, result: true }; // the page is gone already: nothing left to save
  }
}

/**
 * Whether the window's page still answers a trivial script (#bc9kq334). A
 * slow save can miss the short wait too, so this alone never decides a page is
 * hung: {@link unresponsiveWindows} must also hold it. Crashed or destroyed
 * windows count as not answering.
 */
async function rendererAnswers(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed() || win.webContents.isCrashed()) return false;
  try {
    const answer: unknown = await Promise.race([
      win.webContents.executeJavaScript("1"),
      new Promise((resolve) => setTimeout(() => resolve(NO_ANSWER), PING_WAIT_MS)),
    ]);
    return answer !== NO_ANSWER;
  } catch {
    return false;
  }
}

/**
 * Windows Electron has reported `unresponsive` for and not `responsive` since
 * (#bc9kq334). A slow but alive page (a big save on a slow laptop) never gets
 * here, so it keeps today's flush wait and dialog; only a real hang may skip
 * the dialog and be destroyed.
 */
const unresponsiveWindows = new Set<BrowserWindow>();

/** How long a flagged page gets to answer again before it may be destroyed at quit/close. */
const HANG_RECOVERY_MS = 10_000;
/** Windows whose last flush didn't finish and didn't answer the ping (slow or hung). */
const stalledAtFlush = new Set<BrowserWindow>();
/** The stalled windows Electron has also flagged `unresponsive`: the only ones that may be destroyed. */
const hungAtFlush = new Set<BrowserWindow>();
/** A quit/close/vault-switch flush is running: the hang dialog would only get in its way. */
let lifecycleFlush = false;
/** The flush's per-window outcomes, kept for the quit/close decision. */
let lastFlush = new Map<BrowserWindow, boolean>();

/**
 * Save what the given windows (default: all of them, at once) still hold and wait for the server
 * (#3t6v62cb). True when everything is on disk. Quitting and a vault switch ask every window;
 * closing one window asks only it.
 */
async function flushRenderer(only?: BrowserWindow): Promise<boolean> {
  lifecycleFlush = true;
  try {
    return await flushRendererBody(only);
  } finally {
    lifecycleFlush = false;
  }
}

async function flushRendererBody(only?: BrowserWindow): Promise<boolean> {
  const targets = only ? [only] : liveWindows();
  // The ping runs next to the flush, so the decision below has it without a
  // second wait. The full flush wait stays: a slow page must get its chance.
  const outcomes = await Promise.all(
    targets.map(async (win) => {
      if (win.isDestroyed() || win.webContents.isCrashed()) {
        return { win, result: await flushWindow(win), answers: true };
      }
      const answers = rendererAnswers(win);
      const result = await flushWindow(win);
      return { win, result, answers: await answers };
    }),
  );
  const results = outcomes.map(({ result }) => result);
  // Why the dialog will show (#ms44vnit): logged, and readable by the tests.
  unsavedDialog.reason = describeFlushes(results, FLUSH_WAIT_MS);
  unsavedDialog.windows = unsavedWindowNames(results);
  // Counts only: window titles (which hold page names) must not reach the log.
  logLine(`flush windows=${results.length} unsaved=${unsavedDialog.windows.length}`);
  if (unsavedDialog.reason) console.warn(`Not everything is saved (${unsavedDialog.windows.length} window(s))`);
  lastFlush = new Map(outcomes.map(({ win, result }) => [win, flushSaved(result.result)]));
  stalledAtFlush.clear();
  hungAtFlush.clear();
  for (const { win, result, answers } of outcomes) {
    if (flushSaved(result.result) || answers) continue;
    stalledAtFlush.add(win);
    // Destroying needs all three: unsaved, Electron says unresponsive, and no ping.
    if (unresponsiveWindows.has(win)) hungAtFlush.add(win);
  }
  return flushAllSaved(results);
}

/**
 * Whether every window still holding unsaved work is hung (#bc9kq334). Then
 * the "couldn't be saved" dialog can't help: a hung page never sees it, and
 * waiting on a modal would block quit and the installer that asks the app to
 * close. A page that is responsive and only reports unsaved work keeps the
 * dialog.
 */
function unsavedIsOnlyHung(): boolean {
  const unsaved = [...lastFlush].filter(([, saved]) => !saved).map(([win]) => win);
  return unsaved.length > 0 && unsaved.every((win) => hungAtFlush.has(win));
}

/**
 * Give windows Electron flagged as unresponsive up to `timeoutMs` to answer
 * again. A long save on a slow laptop can be flagged and still finish a few
 * seconds later; destroying it would lose the text (#bc9kq334 review, must 1).
 * True once none of them is still flagged (or one answers a ping).
 */
async function waitForRecovery(windows: Iterable<BrowserWindow>, timeoutMs = HANG_RECOVERY_MS): Promise<boolean> {
  const alive = [...windows].filter((win) => !win.isDestroyed());
  if (alive.length === 0) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (alive.every((win) => !unresponsiveWindows.has(win))) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  // A page can answer again without a `responsive` event: check the pings too.
  for (const win of alive) {
    if (!win.isDestroyed() && (await rendererAnswers(win))) return true;
  }
  return alive.every((win) => !unresponsiveWindows.has(win));
}

/**
 * The flush before quit or close, with the hang rules (#bc9kq334):
 * saved -> proceed; an unsaved window Electron flagged gets up to
 * {@link HANG_RECOVERY_MS} to answer, then a fresh flush and today's path;
 * only a page still flagged and still silent may be destroyed. Anything else
 * keeps the "couldn't be saved" dialog, and a confirmed quit destroys the
 * silent windows so it really can exit (the installer's case).
 */
async function settleBeforeExit(action: "quit" | "close", only?: BrowserWindow): Promise<"proceed" | "cancel" | "destroy"> {
  let saved = await flushRenderer(only);
  if (saved) return "proceed";
  const hung = only ? hungAtFlush.has(only) : unsavedIsOnlyHung();
  if (hung) {
    if (await waitForRecovery(hungAtFlush)) {
      saved = await flushRenderer(only);
      if (saved) return "proceed";
    } else {
      logLine(`unsaved: page didn't answer after ${Math.round(HANG_RECOVERY_MS / 1000)} s; not waiting for it`);
      return "destroy";
    }
  }
  return (await confirmUnsaved(action)) ? "proceed" : "cancel";
}

/**
 * Whether the "couldn't be saved" dialog is up, and why the last flush
 * wasn't complete. Readable from the main process
 * (`globalThis.__gumplyUnsavedDialog`) so a test that waits for the app to
 * quit can say why it didn't, instead of timing out blind.
 */
const unsavedDialog: { open: boolean; reason: string | null; windows: string[] } = { open: false, reason: null, windows: [] };
(globalThis as { __gumplyUnsavedDialog?: typeof unsavedDialog }).__gumplyUnsavedDialog = unsavedDialog;

/** The flush failed: ask before losing those edits. */
async function confirmUnsaved(action: "switchVaults" | "close" | "quit"): Promise<boolean> {
  // N8: with several windows open, say which ones hold the unsaved work.
  const named = liveWindows().length > 1 && unsavedDialog.windows.length > 0;
  const options = {
    type: "warning" as const,
    buttons: [tr(`unsaved.${action}`), tr("unsaved.cancel")],
    defaultId: 1,
    cancelId: 1,
    message: tr("unsaved.message"),
    detail: named
      ? tr("unsaved.detailWindows", {
          detail: tr("unsaved.detail"),
          // Each name in the language's own quotes (“…” / «…»).
          windows: unsavedDialog.windows.map((name) => tr("unsaved.windowName", { name })).join(", "),
          // One window or several: ru says «в окне» / «в окнах».
          count: unsavedDialog.windows.length,
        })
      : tr("unsaved.detail"),
  };
  unsavedDialog.open = true;
  try {
    const parent = activeWindow();
    const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
    return response === 0;
  } finally {
    unsavedDialog.open = false;
  }
}

// --- window --------------------------------------------------------------

/**
 * #bc9kq334: crash and hang recovery.
 * - A renderer that goes away (not a clean exit) is reloaded once; a second
 *   crash within a minute shows a local crash page instead of reloading
 *   forever.
 * - A page that stays unresponsive for 10 s gets a native Wait / Reload dialog.
 */
const CRASH_RELOAD_WINDOW_MS = 60_000;
const HANG_ALERT_MS = 10_000;
/** A fake https origin: the crash page's links are caught before any navigation. */
const ERROR_ACTION_BASE = "https://gumply.invalid/error/";
/** The page's `window.__gumplyOpenLogs()` navigates here; caught before any navigation. */
const OPEN_LOGS_URL = "https://gumply.invalid/open-logs";
/**
 * The web app's root error screen calls this (it has no preload, D26). It
 * takes no arguments, exposes no path, and opens a new window at a sentinel
 * URL that `setWindowOpenHandler` swallows, so the page itself never navigates.
 */
const LOGS_BRIDGE = `window.__gumplyOpenLogs = () => { window.open(${JSON.stringify(OPEN_LOGS_URL)}, "_blank", "noopener"); };`;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

/** The local crash page (no network): Reload, Open Logs Folder, Quit. */
function crashPageUrl(): string {
  const language = resolveDesktopLanguage(settings?.uiState[LANGUAGE_KEY], app.getLocale());
  const html = `<!doctype html>
<html lang="${escapeHtml(language)}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escapeHtml(tr("crash.title"))}</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:#191919;color:#eee}
main{max-width:34rem;padding:2rem}
h1{font-size:1.4rem}
a.button{display:inline-block;margin:.6rem .6rem 0 0;padding:.5rem 1rem;border-radius:6px;background:#4c8bf5;color:#fff;text-decoration:none}
a.secondary{background:#3a3a3a}
</style></head><body><main>
<h1>${escapeHtml(tr("crash.title"))}</h1>
<p>${escapeHtml(tr("crash.detail"))}</p>
<p>
<a class="button" href="${ERROR_ACTION_BASE}reload">${escapeHtml(tr("crash.reload"))}</a>
<a class="button secondary" href="${ERROR_ACTION_BASE}logs">${escapeHtml(tr("crash.openLogs"))}</a>
<a class="button secondary" href="${ERROR_ACTION_BASE}quit">${escapeHtml(tr("crash.quit"))}</a>
</p></main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function initialBounds(): Partial<WindowState> {
  const saved = settings.window;
  const fallback = { width: 1280, height: 820 };
  if (!saved) return fallback;
  // Ignore a position that is off every screen (a monitor was unplugged).
  if (saved.x !== undefined && saved.y !== undefined) {
    const visible = screen.getAllDisplays().some(({ workArea }) => {
      return (
        saved.x! < workArea.x + workArea.width - 80 &&
        saved.x! + saved.width > workArea.x + 80 &&
        saved.y! < workArea.y + workArea.height - 40 &&
        saved.y! >= workArea.y - 40
      );
    });
    if (!visible) return { width: saved.width, height: saved.height };
  }
  return saved;
}

/** The scheme of a navigation target, for the web-embed log line (never the URL itself). */
function navigationScheme(target: string): string {
  const colon = target.indexOf(":");
  return colon > 0 ? target.slice(0, colon).toLowerCase() : "none";
}

/**
 * C2: the dev-only Gumply Sync sign-in. Nothing is created unless both the dev
 * flag and an issuer are set, and the main-process global is only for the
 * desktop e2e (the renderer has no preload and cannot reach it).
 */
let desktopSync: SyncSetup | null = null;
let syncHost: SyncEngineHost | null = null;
let syncHostReady: Promise<void> | null = null;
let syncHostAccount = "";
let syncHostHasAccount = false;
let syncTriggers: ReturnType<typeof startSyncTriggers> | null = null;
let liveBridge: LiveBridge | null = null;
let liveOutsideWatchOff: Array<() => void> = [];
/** #a5zrq658: a round that finds the open vault's folder replaced closes the live bridge. */
const liveFolderGuard = createLiveFolderGuard(() => {
  logLine("live: folder_replaced");
  for (const off of liveOutsideWatchOff) off();
  liveOutsideWatchOff = [];
  void liveBridge?.closeAll();
  liveBridge = null;
});
let publishLive: ((event: SyncEvent) => void) | null = null;
/**
 * Safety switch (§15.2.7/§15.7 item 14). On by default again since the live
 * data-loss fixes (#aa4fgpva, #fedvuk46, #4mftbax5, #4qkzg8zp) and the live-test
 * cleanup (#7iad9fh7); GUMPLY_LIVE_EDITING=0 turns it off (kill switch).
 */
const liveEditingEnabled = process.env.GUMPLY_LIVE_EDITING !== "0";
let clearSyncPreviews: (() => void) | null = null;
let shareController: ShareController | null = null;

function setUpSyncAuth(): void {
  if (!syncEnabled) {
    // Written here, not at module load: the log file is opened before app ready.
    logLine(syncDisabledLogLine(syncConfig));
    return;
  }
  const { issuer, apiUrl, clientId, resource } = syncConfig;
  if (!issuer) {
    logLine("sync-auth: disabled (no issuer)");
    return;
  }
  // Dev/e2e without a keyring only; packaged builds never allow plain text.
  const allowPlainText = allowPlainTextStore;
  if (allowPlainText) safeStorage.setUsePlainTextEncryption(true);
  const auth = new SyncAuth({
    issuer,
    clientId,
    ...(resource ? { resource } : {}),
    openExternal: (url) => shell.openExternal(url),
    // Logged once at sign-in; never a secret.
    storageBackend: () => (process.platform === "linux" ? safeStorage.getSelectedStorageBackend?.() ?? "unknown" : "os"),
    store: new SafeStorageTokenStore(join(app.getPath("userData"), "sync-session.json"), safeStorage, logLine, {
      // The plain-text fallback is reachable only through the dev/test env.
      allowPlainText,
    }),
    log: (code) => logLine(`sync-auth: ${code}`),
  });
  const keys = new SyncKeysStore(
    join(app.getPath("userData"), "sync-keys.json"),
    safeStorage,
    (code) => logLine(`sync-keys: ${code}`),
    { allowPlainText, platform: process.platform },
  );
  if (apiUrl) {
    const devName = process.env.GUMPLY_SYNC_DEV === "1" ? process.env.GUMPLY_DEVICE_NAME?.trim() : undefined;
    const deviceName = (devName || hostname().trim()).slice(0, 100) || "This device";
    desktopSync = new SyncSetup({
      auth,
      keys,
      deviceName,
      baseUrl: () => apiUrl,
      log: (code) => logLine(`sync-setup: ${code}`),
    });
  } else {
    logLine("sync-setup: disabled (GUMPLY_SYNC_API_URL is unset)");
  }
  (globalThis as { __gumplySync?: unknown }).__gumplySync = {
    signIn: () => auth.signIn(),
    signOut: () => auth.signOut(),
    status: () => auth.status(),
  };
  logLine("sync-auth: dev sign-in enabled");
}

/** W3: run the approved engine for the vault open in the window. */
function startSyncHost(publish: (state: SyncEvent) => void): void {
  if (!desktopSync) return;
  const setup = desktopSync;
  syncHostReady = (async () => {
    const material = await setup.keys.load();
    if (!material) return;
    const account = material.accountPublicKey && material.accountPrivatePkcs8 ? await setup.accountKeyPair().catch(() => undefined) : undefined;
    // H1: repair any self-wrappings a failed accept left behind, at startup.
    if (!shareController && account) {
      shareController = new ShareController({
        keys: setup.keys,
        account,
        accountId: material.accountId,
        remote: () => createHttpRemote(setup.linkConnection()),
        syncDir: join(app.getPath("userData"), "sync"),
        onMemberNames: (vaultId) => { void syncHost?.reloadMemberNames(vaultId).catch(() => undefined); },
      });
      // Offline at startup must not delay sync; errors are logged.
      void shareController.repairPending().catch((error: unknown) => logLine(`sync-share: ${errorTag(error)}`));
      void shareController.retryPendingRotations().catch((error: unknown) => logLine(`sync-share: ${errorTag(error)}`));
    }
    const host = createEngineHost({
      setup,
      keys: setup.keys,
      storeFor: openVaultStore(() => server, () => vaultPath),
      author: { account: material.accountId, device: material.deviceId, deviceName: material.deviceName },
      accountId: material.accountId,
      ...(account ? { account } : {}),
      syncDir: join(app.getPath("userData"), "sync"),
      isOpen: (folder) => folder === vaultPath,
      onState: (state) => {
        liveFolderGuard.onState(state);
        publish({ kind: "vault", ...state });
      },
      log: (code) => logLine(code),
    });
    syncHost = host;
    // H2: retry any key cleanup a confirmed removal left behind.
    void host.recheckShared().catch(() => undefined);
    syncHostAccount = material.accountId;
    syncHostHasAccount = Boolean(account);
  })().catch((error: unknown) => logLine(`sync-host: ${errorTag(error)}`));
}

let sharedVaultsInstance: SharedVaults | null = null;
/** #tcue7arx: accepted invitations open as new vaults of their own. */
function sharedVaults(): SharedVaults {
  sharedVaultsInstance ??= new SharedVaults({
    syncDir: join(app.getPath("userData"), "sync"),
    parents: () => [join(app.getPath("documents"), "Gumply"), app.getPath("documents"), join(app.getPath("home"), "Gumply")],
    knownVaults: () => [...settings.recentVaults, ...(vaultPath ? [vaultPath] : [])],
    nameFor: (email, own) => (own ? tr("vault.synced") : email ? tr("vault.sharedBy", { who: email }) : tr("vault.shared")),
    pickParent: async (current) => {
      const result = await dialog.showOpenDialog({
        title: tr("vault.sharedFolderTitle"),
        message: tr("vault.sharedFolderTitle"),
        buttonLabel: tr("vault.sharedFolderButton"),
        ...(current && isDirectory(current) ? { defaultPath: current } : {}),
        properties: ["openDirectory", "createDirectory"],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    },
    open: async (folder) => {
      // On the rail first: a switch the user cancels leaves it there to open later.
      persist({ ...withOpenedVault(settings, folder), lastVault: settings.lastVault });
      buildMenu();
      broadcastVaultRail();
      // Accepted again while it is already open: no switch happens, so link it now.
      if (vaultPath === folder) void runSyncHostForOpenVault();
      else await openVault(folder);
    },
    openRoot: () => vaultPath,
    host: () => syncHost,
    publish: (state) => publishLive?.(state),
    log: (code) => logLine(code),
  });
  return sharedVaultsInstance;
}

/** How long an unfinished shared vault waits before it tries to link again. */
const SHARED_RETRY_MS = 30_000;
let sharedRetry: NodeJS.Timeout | null = null;

/** W2's vault-open trigger: one round for the now-open bound vault. */
async function runSyncHostForOpenVault(): Promise<void> {
  await syncHostReady;
  const opening = vaultPath;
  if (!(await sharedVaults().finish(opening))) {
    if (sharedRetry) clearTimeout(sharedRetry);
    sharedRetry = setTimeout(() => {
      if (vaultPath === opening && syncHost) void runSyncHostForOpenVault();
    }, SHARED_RETRY_MS);
    sharedRetry.unref();
    return;
  }
  // Switched away while it was linking: the new vault's own open starts its round.
  if (vaultPath !== opening) return;
  await runOpenVaultRound({
    ready: syncHostReady,
    host: () => syncHost,
    openPath: () => vaultPath,
    log: (code) => logLine(code),
  });
  const host = syncHost;
  const store = server?.store;
  const root = vaultPath;
  if (!host || !store || !root) return;
  const binding = await host.bindingFor(root).catch(() => undefined);
  if (!binding || vaultPath !== root) return;
  syncTriggers?.stop();
  const setup = desktopSync;
  if (!setup) return;
  syncTriggers = startSyncTriggers({
    root: () => vaultPath,
    vaultId: () => binding.vaultId,
    appliedSeq: () => host.appliedSeq(binding),
    onAuthError: (error) => host.stopForAuth(binding, error),
    onForbiddenClose: () => { void host.recheckShared().catch(() => undefined); },
    onMembers: (vaultId) => { void host.refreshMemberNames(vaultId).catch(() => undefined); },
    onInvite: (inviteId) => { if (mainWindow) publishSyncState(mainWindow, { kind: "invite", inviteId }); },
    store,
    run: () => host.run(binding),
    baseUrl: () => setup.linkConnection().baseUrl(),
    getAccessToken: () => setup.linkConnection().getAccessToken(),
    getDeviceSession: () => setup.linkConnection().getDeviceSession(),
    log: (code) => logLine(code),
  });
  if (process.env.GUMPLY_SYNC_DEV === "1") {
    // E2E/dev seam: simulate the network dropping so an edit stays outbox/`.ydoc`-only.
    (globalThis as Record<string, unknown>).__gumplyDropLiveSocket = () => syncTriggers?.socket.drop();
    // #4qkzg8zp: no connection for as long as a test needs (a drop reconnects within a second).
    (globalThis as Record<string, unknown>).__gumplyHoldLiveSocket = (on: boolean) => syncTriggers?.socket.holdDown?.(on);
  }
  await startLiveBridgeFor(binding, setup, host, store);
}

/** The page's current frontmatter prefix (through the closing fence), taken from the last
 * Gumply base (the manifest version), not the current file. */
function liveFrontmatterPrefix(text: string): string {
  const close = text.indexOf("\n---\n", 4);
  return close < 0 ? "" : text.slice(0, close + 5);
}

/** L-W1: build the live bridge for the now-open bound vault (one socket, keys from the store). */
async function startLiveBridgeFor(binding: FoundBinding<Binding>, setup: SyncSetup, host: SyncEngineHost, store: VaultStore): Promise<void> {
  if (!liveEditingEnabled) return;
  for (const off of liveOutsideWatchOff) off();
  liveOutsideWatchOff = [];
  void liveBridge?.closeAll();
  liveBridge = null;
  liveFolderGuard.closed();
  // Another folder is at the bound path: its pages are not the ones other devices edit.
  if (binding.folderReplaced || host.state(binding.vaultId)?.error === FOLDER_REPLACED) return;
  const socket = syncTriggers?.socket;
  if (!socket || !publishLive) return;
  const material = await setup.keys.load();
  if (!material) return;
  const vaultKeys = await setup.keys.vaultKeysFor(binding.vaultId);
  if (vaultKeys.size === 0) return;
  const epoch = Math.max(...vaultKeys.keys());
  const vaultKey = vaultKeys.get(epoch);
  if (!vaultKey) return;
  // NOTE: frameKey/vaultKeys are captured for this open; a key rotation (R1) must re-derive
  // them, otherwise every frame is stale until the vault is reopened.
  const liveDir = join(app.getPath("userData"), "sync", binding.vaultId, "live");
  const flushRenderers = async (): Promise<void> => {
    await Promise.all(
      [...windows].map((win) =>
        win.webContents
          .executeJavaScript("window.__gumplyFlush ? window.__gumplyFlush() : undefined")
          .catch(() => undefined),
      ),
    );
  };
  const outside = createLiveOutside({
    read: (path) => store.readWithOwnHash(path),
    deliver: async (path, bytes) => { await liveBridge?.outsideWrite(path, bytes); },
    log: (code) => logLine(code),
  });
  const left = createLiveLeft({
    dir: liveDir,
    read: (path) => store.readWithOwnHash(path),
    accounted: (path) => outside.base(path),
  });
  /** Pages joined with a file that has changes the room doesn't, and that couldn't be mapped. */
  const ownChanges = new Set<string>();
  /** The index with this page marked as differing, so the shared snapshot path keeps its bytes. */
  const loadIndexDiffering = async (file: string, path: string, fileId: string) => {
    const index = await loadIndex(file).catch(() => null);
    if (!index) return null;
    return {
      rows: index.rows.map((entry) =>
        entry.fileId === fileId || entry.localPath === path || entry.path === path
          ? { ...entry, scanHash: `outside:${Date.now()}` }
          : entry,
      ),
    };
  };
  liveOutsideWatchOff.push(store.onFileActivity((changed) =>
    outside.changed(relative(resolve(binding.localFolder), resolve(changed)).split(sep).join("/"))));
  liveBridge = createLiveBridge({
    socket,
    identity: { account: material.accountId, device: material.deviceId, deviceName: material.deviceName },
    vaultId: binding.vaultId,
    frameKey: async () => ({ epoch, key: await deriveFrameKey(vaultKey, binding.vaultId) }),
    outboxFor: (fileId) =>
      createLiveOutbox({
        dir: liveDir,
        vaultId: binding.vaultId,
        fileId,
        keyForEpoch: async (value) => {
          const key = vaultKeys.get(value);
          return key ? deriveFrameKey(key, binding.vaultId) : null;
        },
      }),
    docFor: (pageKey) => new LiveDocStore({ dir: liveDir, pageKey }),
    emit: (event) => publishLive?.(event),
    log: (code) => logLine(code),
    prepare: async () => {
      await host.run(binding);
      // #4qkzg8zp e2e seam: a join as slow as under load, so typing lands while the page waits.
      const slow = (globalThis as { __gumplyLiveJoinDelayMs?: number }).__gumplyLiveJoinDelayMs;
      if (process.env.GUMPLY_SYNC_DEV === "1" && typeof slow === "number" && slow > 0) await new Promise((done) => setTimeout(done, slow));
    },
    // The idle and L-W2 last-close ends run after the renderer flushes its autosave, so the
    // commit sees the typed text (window.__gumplyFlush waits for the pending PUTs).
    flush: flushRenderers,
    commit: async () => {
      await host.run(binding);
      return { seq: await host.appliedSeq(binding) };
    },
    // #8f59xcxa: when this device is done with a session, History gets a "Live with <devices>"
    // version of the page's final bytes (after the renderer's autosave has landed them).
    onSessionEnd: async ({ path, peers }) => {
      const saved = await recordLiveSession({
        path,
        peers,
        ownAccount: material.accountId,
        personNameFor: (account) => host.personNameFor(binding.vaultId, account),
        flush: flushRenderers,
        save: (input) => store.saveLiveVersion(input),
      });
      if (saved) logLine("live_history_saved");
    },
    onReleased: () => host.run(binding),
    onPageOpen: (path) => { outside.open(path); host.addLivePage(binding.vaultId, path); },
    onPageClose: (path) => { outside.close(path); host.removeLivePage(binding.vaultId, path); },
    onLeft: (info) => left.save(info),
    mapBeforeReset: async ({ path, fileId, sessionId, serverState, history, rejoin }) => {
      ownChanges.delete(path);
      if (rejoin) return undefined;
      const since = await left.compare({ path, fileId, sessionId });
      // The room has all that the file has: it only goes on from there.
      if (since && !since.changed) return "mapped" as const;
      const file = await store.readWithOwnHash(path);
      if (!file) return "mapped" as const;
      if (!mainWindow) return undefined;
      // Compared with the file as it was when this device left the room, else with the text the
      // room started from, if that is the version this device synced. Never with the synced
      // version alone: a round may have committed the file's own changes already, and then it
      // looks clean.
      const index = await loadIndex(join(app.getPath("userData"), "sync", binding.bindingId, "index.json")).catch(() => null);
      const row = index?.rows.find((entry) => entry.fileId === fileId || entry.localPath === path || entry.path === path);
      const synced = since ? null : await manifestBaseFor(join(app.getPath("userData"), "sync", binding.bindingId), row);
      const result = await mainWindow.webContents.executeJavaScript(
        `window.__gumplyLiveMap ? window.__gumplyLiveMap(${JSON.stringify({
          mode: "join",
          pageId: path,
          serverState: Buffer.from(serverState).toString("base64"),
          ...(history ? { history: history.map((update) => Buffer.from(update).toString("base64")) } : {}),
          ...(since ? { base: Buffer.from(since.base).toString("utf8") } : {}),
          text: Buffer.from(file.bytes).toString("utf8"),
          ...(synced ? { synced: Buffer.from(synced).toString("utf8") } : {}),
        })}) : Promise.resolve({mapped:false,gone:true})`,
      ).catch(() => ({ mapped: false })) as { mapped?: boolean; gone?: boolean } | undefined;
      logLine(`live_join_map:${fileId}:mapped=${result?.mapped === true}:gone=${result?.gone === true}`);
      if (result?.mapped === true) return "mapped" as const;
      if (result?.gone === true) return "gone" as const;
      ownChanges.add(path);
      return "unmapped" as const;
    },
    onOutsideWrite: async ({ path, fileId, bytes }) => {
      const index = await loadIndex(join(app.getPath("userData"), "sync", binding.bindingId, "index.json")).catch(() => null);
      const row = index?.rows.find((entry) => entry.fileId === fileId || entry.localPath === path || entry.path === path);
      const baseBytes = outside.base(path) ?? await manifestBaseFor(join(app.getPath("userData"), "sync", binding.bindingId), row);
      const base = baseBytes && Buffer.from(baseBytes).toString("utf8");
      const text = Buffer.from(bytes).toString("utf8");
      const hash = store.contentHash(bytes);
      const version = await store.versionOfBytes(path, hash);
      const result = base === null || !mainWindow ? { mapped: false } : await mainWindow.webContents.executeJavaScript(
        `window.__gumplyLiveMap ? window.__gumplyLiveMap(${JSON.stringify({ mode: "outside", pageId: path, base, text, version, frontmatter: liveFrontmatterPrefix(base) })}) : Promise.resolve({mapped:false})`,
      ).catch(() => ({ mapped: false }));
      // Mapped: the text change is in the session, or only the properties changed and the file has
      // them already. Anything else goes to History and a conflict copy.
      logLine(`live_outside_map:${fileId}:mapped=${result?.mapped === true}:version=${version !== null}`);
      if (result?.mapped === true) return null;
      logLine(`live_outside_copy:${fileId}:bytes=${bytes.length}:sha256=${hash}`);
      const copied: { hash?: string; text?: string } = {};
      const copyPath = await snapshotDifferingJoiner({
        bindingDir: join(app.getPath("userData"), "sync", binding.bindingId),
        root: binding.localFolder,
        path,
        fileId,
        deviceName: material.deviceName,
        // The outside write has not reached the index's scan hash yet; mark this row as differing
        // so the shared snapshot path writes History + a uniquely named copy (not a hand-rolled one).
        loadIndexFile: (file) => loadIndexDiffering(file, path, fileId),
        readBytes: async (absolute) => {
          try { return new Uint8Array(await readFile(absolute)); } catch { return null; }
        },
        listTaken: async (folder) => {
          try { return readdirSync(folder ? join(binding.localFolder, folder) : binding.localFolder); } catch { return []; }
        },
        writeHistory: (data) => store.syncWrite({ path, bytes: data, kind: "page", history: "sync-before", client: material.deviceName }),
        writeCopy: async (name, data) => {
          await store.syncWriteConflictCopy(name, data);
          copied.hash = store.contentHash(data);
          copied.text = parseFrontmatter(Buffer.from(data).toString("utf8")).content;
        },
        log: (code) => logLine(code),
      });
      // The copy holds these bytes, so the editor saves on from their version. Null when the file
      // has changed again since: that write is handled next, and a save must still meet it.
      const copiedVersion = copied.hash === undefined ? null : await store.versionOfBytes(path, copied.hash);
      logLine(`live_outside_copied:${fileId}:version=${copiedVersion !== null}`);
      if (copiedVersion !== null) {
        await mainWindow?.webContents.executeJavaScript(
          `window.__gumplyLiveMap?.(${JSON.stringify({ mode: "copied", pageId: path, version: copiedVersion, text: copied.text })})`,
        ).catch(() => undefined);
      }
      return copyPath;
    },
    onBeforeBind: async ({ path, fileId }) =>
      snapshotDifferingJoiner({
        bindingDir: join(app.getPath("userData"), "sync", binding.bindingId),
        root: binding.localFolder,
        path,
        fileId,
        deviceName: material.deviceName,
        // The file's own changes may be synced already, but the room hasn't got them.
        loadIndexFile: (file) => (ownChanges.has(path) ? loadIndexDiffering(file, path, fileId) : loadIndex(file).catch(() => null)),
        readBytes: async (absolute) => {
          try {
            return new Uint8Array(await readFile(absolute));
          } catch {
            return null;
          }
        },
        listTaken: async (folder) => {
          try {
            return readdirSync(folder ? join(binding.localFolder, folder) : binding.localFolder);
          } catch {
            return [];
          }
        },
        writeHistory: (bytes) =>
          store.syncWrite({ path, bytes, kind: "page", history: "sync-before", client: material.deviceName }),
        writeCopy: (copyPath, bytes) => store.syncWriteConflictCopy(copyPath, bytes),
        log: (code) => logLine(code),
      }),
  });
  liveFolderGuard.opened(binding.vaultId);
}

async function closeSyncHost(): Promise<void> {
  await liveBridge?.closeAll();
  liveBridge = null;
  liveFolderGuard.closed();
  syncTriggers?.stop();
  syncTriggers = null;
  const host = syncHost;
  syncHost = null;
  if (!host || !vaultPath) return;
  const binding = await host.bindingFor(vaultPath).catch(() => undefined);
  if (binding) await host.close(binding).catch(() => undefined);
}

/** #5iyfksze: the vault rail's entries, with the last sync state per binding. */
async function vaultRailEntries(): Promise<VaultRailEntry[]> {
  const entries: VaultRailEntry[] = [];
  const host = syncHost;
  for (const path of settings.recentVaults) {
    let status: ReturnType<typeof vaultRailStatus> = "off";
    if (host) {
      // The sync bindings are keyed by realpath (the W2b turn-off key); a symlinked vault must still show its dot.
      let folder = resolve(path);
      try {
        folder = realpathSync(folder);
      } catch {
        // A missing folder keeps its spelled path.
      }
      const binding = await host.bindingFor(folder).catch(() => undefined);
      if (binding) status = vaultRailStatus(host.state(binding.vaultId)?.state, true);
    }
    entries.push({ path, name: vaultRailName(path), current: vaultPath !== null && resolve(path) === vaultPath, status });
  }
  return entries;
}

async function vaultRailPayload(): Promise<{ vaults: VaultRailEntry[] }> {
  return { vaults: await vaultRailEntries() };
}

let vaultRailBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
let lastVaultRailPayload = "";

/** Sync progress events arrive often: coalesce the rail recount and skip an unchanged payload. */
function scheduleVaultRailBroadcast(): void {
  if (vaultRailBroadcastTimer !== null) return;
  vaultRailBroadcastTimer = setTimeout(() => {
    vaultRailBroadcastTimer = null;
    broadcastVaultRail();
  }, 500);
  vaultRailBroadcastTimer.unref?.();
}

/** Tell every window on the app origin that the rail changed. */
function broadcastVaultRail(): void {
  void vaultRailPayload().then(
    (payload) => {
      const json = JSON.stringify(payload.vaults);
      if (json === lastVaultRailPayload) return;
      lastVaultRailPayload = json;
      const origin = server ? new URL(server.url).origin : null;
      for (const win of liveWindows()) {
        if (win.isDestroyed()) continue;
        try {
          if (origin && new URL(win.webContents.getURL()).origin === origin) win.webContents.send("gumply-vaults:changed", payload);
        } catch {
          // A destroyed or about:blank frame gets nothing.
        }
      }
    },
    () => undefined,
  );
}

function knownVault(path: string): string {
  const wanted = resolve(path);
  const found = settings.recentVaults.find((item) => resolve(item) === wanted);
  if (!found) throw Object.assign(new Error("unknown_vault"), { code: "unknown_vault" });
  return found;
}

/** #5iyfksze: the renderer's fixed rail channel; the window never sees a vault path it may not open. */
function setUpVaultBridge(): void {
  installVaultBridge({
    appOrigin: () => (server ? new URL(server.url).origin : null),
    // #dw2damj8: the old page keeps answering during a switch instead of being refused.
    isSwitching: () => vaultSwitcher.switching,
    closedOrigin: () => vaultSwitcher.lastClosedOrigin,
    log: (code) => logLine(code),
    handlers: {
      "vault.list": () => vaultRailPayload(),
      "vault.switch": async (args) => {
        await openVault(knownVault(String(args.path)));
        return vaultRailPayload();
      },
      "vault.openDialog": async () => {
        await openVaultFromMenu("open");
        return vaultRailPayload();
      },
      "vault.createDialog": async () => {
        await openVaultFromMenu("create");
        return vaultRailPayload();
      },
      "vault.showInFolder": (args) => {
        shell.showItemInFolder(knownVault(String(args.path)));
        return { shown: true };
      },
      "vault.remove": (args) => {
        persist(withoutRecentVault(settings, knownVault(String(args.path))));
        buildMenu();
        broadcastVaultRail();
        return vaultRailPayload();
      },
      "vault.reorder": (args) => {
        const paths = settings.recentVaults.map((item) => item);
        const next = reorderRecentVaults(paths, (args.paths as string[]).map((item) => knownVault(item)));
        // From the first drag on, the order is the user's: opening a vault no longer reorders it.
        persist({ ...settings, recentVaults: next, railOrderPinned: true });
        buildMenu();
        broadcastVaultRail();
        return vaultRailPayload();
      },
    },
  });
}

/** L-W1: resolve a live page's manifest fileId from its vault-relative path (open path). */
async function resolveLiveFileId(path: string): Promise<string | null> {
  const host = syncHost;
  const root = vaultPath;
  if (!host || !root) return null;
  const binding = await host.bindingFor(root).catch(() => undefined);
  if (!binding || binding.folderReplaced) return null;
  const index = await loadIndex(join(app.getPath("userData"), "sync", binding.bindingId, "index.json")).catch(() => null);
  const row = index?.rows.find((entry) => entry.kind === "page" && (entry.localPath === path || entry.path === path));
  return row && !(await host.isHeldBack(binding, row.localPath)) ? row.fileId : null;
}

/** L-W1: is the current vault read-only for this account? Fail closed (unknown ⇒ read-only). */
async function currentReadOnly(): Promise<boolean> {
  const host = syncHost;
  const root = vaultPath;
  if (!host || !root) return true;
  const binding = await host.bindingFor(root).catch(() => undefined);
  if (!binding) return true;
  const role = host.roleFor(binding.vaultId) ?? binding.role;
  return role !== "owner" && role !== "edit";
}

/** C5: the dev-only sync bridge. Handlers are filled by C5/C3; the core is always safe. */
function setUpSyncBridge(): void {
  if (!syncEnabled || !desktopSync) return;
  const publish = (state: SyncEvent): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    // Never push to a window that navigated away from the app origin.
    const origin = server ? new URL(server.url).origin : null;
    try {
      if (origin && new URL(mainWindow.webContents.getURL()).origin === origin) {
        publishSyncState(mainWindow, state);
        scheduleVaultRailBroadcast();
      }
    } catch {
      // A destroyed or about:blank frame gets nothing.
    }
  };
  publishLive = publish;
  const linkHandlers = desktopSync
    ? createLinkHandlers({
        ports: createSyncPorts(desktopSync),
        onState: (state) => {
          publish({ kind: "link", ...state });
          if (state.phase === "linked") {
            void (async () => {
              const material = await desktopSync?.keys.load();
              if (!material) return;
              await keeper.ensure(material.accountId, Boolean(material.accountPublicKey && material.accountPrivatePkcs8));
              await runSyncHostForOpenVault();
            })().catch((error: unknown) => logLine(`sync-host: ${errorTag(error)}`));
          }
        },
      })
    : null;
  let linkEvents: { stop(): void } | null = null;
  if (desktopSync && linkHandlers) {
    const connection = desktopSync.linkConnection();
    linkEvents = startLinkEvents({
      ...connection,
      onEvent: (event) => {
        if (event.outcome) {
          linkHandlers.terminal(event.outcome, event.rid);
          return;
        }
        if (event.rid && event.step === "started") {
          void linkHandlers.incoming({
            rid: event.rid,
            deviceName: "A new device",
            requestedAt: new Date().toISOString(),
          });
        }
      },
      log: (code) => logLine(code),
    });
  }
  app.once("will-quit", () => linkEvents?.stop());
  const getShare = async (): Promise<ShareController> => {
    if (shareController) return shareController;
    if (!desktopSync) throw Object.assign(new Error("not_ready"), { code: "not_ready" });
    const setup = desktopSync;
    const material = await setup.keys.load();
    if (!material) throw Object.assign(new Error("not_ready"), { code: "not_ready" });
    const account = await setup.accountKeyPair();
    shareController = new ShareController({
      keys: setup.keys,
      account,
      accountId: material.accountId,
      remote: () => createHttpRemote(setup.linkConnection()),
      syncDir: join(app.getPath("userData"), "sync"),
      log: (code) => logLine(code),
      onMemberNames: (vaultId) => { void syncHost?.reloadMemberNames(vaultId).catch(() => undefined); },
    });
    return shareController;
  };
  const keeper = createHostKeeper<SyncEngineHost>({
    current: () => (syncHost ? { host: syncHost, accountId: syncHostAccount, hasAccount: syncHostHasAccount } : null),
    create: async () => {
      startSyncHost(publish);
      await syncHostReady;
      return syncHost;
    },
    close: async () => {
      if (syncHost && vaultPath) await closeOpenBinding(syncHost, vaultPath, (code) => logLine(code));
      syncHost = null;
    },
    clear: () => { syncHost = null; },
  });
  void (async () => {
    const material = await desktopSync?.keys.load();
    if (!material) return;
    await keeper.ensure(material.accountId, Boolean(material.accountPublicKey && material.accountPrivatePkcs8));
  })();
  installSyncBridge({
    appOrigin: () => (server ? new URL(server.url).origin : null),
    handlers: {
      ...(desktopSync
        ? createC3Handlers({
            setup: desktopSync,
            share: getShare,
            publish,
            host: () => syncHost,
            currentRoot: () => vaultPath,
            ensureHost: () => {
              void (async () => {
                const material = await desktopSync?.keys.load();
                if (!material) return;
                await keeper.ensure(material.accountId, Boolean(material.accountPublicKey && material.accountPrivatePkcs8));
                void runSyncHostForOpenVault();
              })();
            },
            signOutHost: () => { void keeper.signOut(); },
            registerPreviewClear: (clear) => { clearSyncPreviews = clear; },
            onVaultOpened: () => { void runSyncHostForOpenVault(); },
            shared: sharedVaults(),
            resumeShared: () => runSyncHostForOpenVault(),
            live: () => liveBridge,
            liveFileId: resolveLiveFileId,
            liveReadOnly: currentReadOnly,
            liveEnabled: () => liveEditingEnabled,
            emailOf: (accountId) => accountEmail(join(app.getPath("userData"), "sync"), accountId),
            bindingAtPath: async (root) => {
              const { bindings } = await loadBindings(join(app.getPath("userData"), "sync")).catch(() => ({ v: 1 as const, bindings: [] }));
              const binding = await findBindingFor(bindings, root);
              return binding ? { vaultId: binding.vaultId, ...(binding.role ? { role: binding.role } : {}), ...(binding.folderReplaced ? { folderReplaced: true as const } : {}) } : undefined;
            },
          })
        : {}),
      ...(linkHandlers
        ? {
            "link.start": () => linkHandlers.start(),
            "link.approve": () => linkHandlers.approve(),
            "link.reject": () => linkHandlers.reject(),
            "link.typeCode": (args) => {
              const accepted = linkHandlers.typeCode(String((args as { code?: unknown }).code ?? ""));
              return accepted ? { ok: true } : { error: "not_ready" };
            },
            "link.cancel": () => linkHandlers.cancel(),
          }
        : {}),
    },
    log: (code) => logLine(code),
  });
  logLine("sync-bridge: enabled");
}

function createWindow({ main }: { main: boolean }): BrowserWindow {
  // Only the main window opens where it was; another opens at the default size, placed by the system.
  const bounds = main ? initialBounds() : {};
  const window = new BrowserWindow({
    ...(bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
    width: bounds.width ?? 1280,
    height: bounds.height ?? 820,
    minWidth: 400,
    minHeight: 300,
    show: false,
    title: "Gumply",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#191919" : "#ffffff",
    autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: true,
      devTools: isDev,
      // The rail needs main-process vaults; the sync bridge rides the same
      // preload only when sync is configured (a launch argument gates it).
      preload: join(here, "preload-desktop.cjs"),
      ...(syncEnabled ? { additionalArguments: ["--gumply-sync-bridge"] } : {}),
    },
  });
  windows.add(window);
  if (main) mainWindow = window;
  if (main && settings.window?.maximized) window.maximize();
  // The window title is the page's own `document.title` (the web app names
  // the page and the vault, #ux5cukze).
  window.once("ready-to-show", () => window.show());

  const contents = window.webContents;
  // #bc9kq334: reload once after a crash; a second crash within a minute shows
  // the local crash page. A page that stays hung gets a Wait / Reload dialog.
  let lastCrashAt = 0;
  let showingError = false;
  let errorUrl = "";
  let hangTimer: ReturnType<typeof setTimeout> | null = null;
  let unresponsive = false;
  /** A reload we started by killing a hung renderer; not a crash to recover from. */
  let intentionalCrash = false;

  const showCrashPage = (): void => {
    if (window.isDestroyed() || showingError) return;
    showingError = true;
    errorUrl = crashPageUrl();
    logLine("renderer crashed again within 60 s; showing the crash page");
    void window.loadURL(errorUrl).catch((error: unknown) => logLine(`crash page failed: ${errorTag(error)}`));
  };

  const handleErrorAction = (action: string): void => {
    if (action === "reload") {
      setImmediate(() => {
        if (window.isDestroyed() || !server) return;
        showingError = false;
        errorUrl = "";
        lastCrashAt = 0;
        // #bc9kq334 review (should): the page that crashed may be the last or
        // the chosen startup page; forget it so Reload lands on the start.
        try {
          uiStateStore.update({ remove: ["gumply:last-page"] });
        } catch {
          // A preference is never worth blocking the escape.
        }
        logLine("crash page: reloading the app");
        // #efti9z82: `?landing=1` makes the web app open its landing page even
        // when a chosen `startup=page`/`daily` would otherwise reopen the page
        // that just crashed (a `data:` document can't set session storage).
        void window.loadURL(`${server.url}/?landing=1#/`).catch((error: unknown) => logLine(`reload from crash page failed: ${errorTag(error)}`));
      });
    } else if (action === "logs") {
      openLogsFolder();
    } else if (action === "quit") {
      app.quit();
    }
  };

  /** Kill a busy renderer so the crash handler can load the app again (its own reload). */
  const killForReload = (): void => {
    intentionalCrash = true;
    contents.forcefullyCrashRenderer();
  };

  const showHangDialog = async (): Promise<void> => {
    // A quit/close flush is already deciding; its own hang rule takes over.
    if (window.isDestroyed() || quitting || lifecycleFlush) return;
    const options = {
      type: "warning" as const,
      buttons: [tr("hang.wait"), tr("hang.reload")],
      defaultId: 0,
      cancelId: 0,
      message: tr("hang.message"),
      detail: tr("hang.detail"),
    };
    try {
      const { response } = await dialog.showMessageBox(window, options);
      if (response === 1 && !window.isDestroyed()) {
        logLine("hang dialog: reloading the page");
        unresponsive = false;
        lastCrashAt = 0;
        // A busy renderer ignores a reload: kill it first (Electron's pattern),
        // then reload once it is really gone (the handler below); the kill is
        // ours, so it must not count as a second crash.
        killForReload();
      }
    } catch {
      // The window went away while the dialog was open.
    }
  };

  contents.on("render-process-gone", (_event, details) => {
    logLine(`render-process-gone reason=${details.reason} exitCode=${details.exitCode}`);
    unresponsiveWindows.delete(window);
    if (intentionalCrash) {
      intentionalCrash = false;
      logLine("intentional renderer kill; reloading");
      contents.reload();
      return;
    }
    if (details.reason === "clean-exit" || showingError) return;
    const now = Date.now();
    if (lastCrashAt && now - lastCrashAt < CRASH_RELOAD_WINDOW_MS) {
      showCrashPage();
      return;
    }
    lastCrashAt = now;
    const target = contents.getURL() || (server ? `${server.url}/` : "");
    logLine("renderer gone; reloading once");
    if (target) void window.loadURL(target).catch((error: unknown) => logLine(`reload after crash failed: ${errorTag(error)}`));
  });
  contents.on("unresponsive", () => {
    logLine("renderer unresponsive");
    // #bc9kq334: only a real Electron-reported hang may skip the unsaved dialog.
    unresponsiveWindows.add(window);
    if (unresponsive || hangTimer || showingError) return;
    hangTimer = setTimeout(() => {
      hangTimer = null;
      unresponsive = true;
      void showHangDialog();
    }, HANG_ALERT_MS);
  });
  contents.on("responsive", () => {
    logLine("renderer responsive");
    unresponsiveWindows.delete(window);
    if (hangTimer) {
      clearTimeout(hangTimer);
      hangTimer = null;
    }
    unresponsive = false;
  });
  // N3: Chromium starts its spellcheck service with the first page, and may set
  // its own default languages then; ours are applied again once it has loaded.
  contents.once("did-finish-load", () => applySpellcheckLanguages());
  // #bc9kq334: the page's "Open logs" bridge, on every load (and reload).
  contents.on("did-finish-load", () => {
    intentionalCrash = false;
    void contents.executeJavaScript(LOGS_BRIDGE).catch(() => undefined);
  });
  const appOrigin = () => (server ? new URL(server.url).origin : "");

  const handle = (url: string): boolean => {
    // The crash page itself, and its own buttons (no navigation goes anywhere).
    if (url === errorUrl) return true;
    if (url === OPEN_LOGS_URL) {
      openLogsFolder();
      return false;
    }
    if (url.startsWith(ERROR_ACTION_BASE)) {
      // Only the crash page's own buttons may use these URLs; a note or an
      // imported page carrying one is just an external link (#bc9kq334 review).
      if (showingError && contents.getURL() === errorUrl) {
        handleErrorAction(url.slice(ERROR_ACTION_BASE.length));
        return false;
      }
      void shell.openExternal(url);
      return false;
    }
    const action = classifyNavigation(url, appOrigin());
    if (action.kind === "app") return true;
    if (action.kind === "external") void shell.openExternal(action.url);
    else if (action.kind === "vault-file" && vaultPath) openVaultFile(action.path);
    else if (action.kind === "trash-reveal" && vaultPath) revealTrashed(action.trashId);
    return false;
  };
  // spec/web-embeds §2.4.1: a direct child of the main frame is an embed frame
  // only when the name we gave it at creation is `gumply-embed-<n>`. Other
  // direct children are the app's own frames (the print srcdoc); deeper frames
  // are the framed site's own. The map is keyed by the stable
  // `frameTreeNodeId`, so a later `window.name` change doesn't matter.
  const embedFrameTokens = new Map<number, string>();
  const isDirectChild = (frame: Electron.WebFrameMain) => frame.parent === contents.mainFrame;
  const frameDepth = (frame: Electron.WebFrameMain): "embed" | "app-frame" | "nested" => {
    if (!isDirectChild(frame)) return "nested";
    return embedFrameTokens.has(frame.frameTreeNodeId) ? "embed" : "app-frame";
  };
  const frameAllowed = (frame: Electron.WebFrameMain, url: string): boolean => {
    const depth = frameDepth(frame);
    if (depth === "embed") return embedFrameUrl(url, appOrigin());
    if (depth === "app-frame") return appFrameUrl(url, appOrigin());
    return nestedFrameUrl(url, appOrigin());
  };
  contents.on("frame-created", (_event, { frame }) => {
    if (!frame || !isDirectChild(frame)) return;
    if (isEmbedFrameName(frame.name)) embedFrameTokens.set(frame.frameTreeNodeId, frame.name);
    // Drop entries for frames that are gone (WebFrameMain has no destroyed event).
    const live = new Set(contents.mainFrame.framesInSubtree.map((child) => child.frameTreeNodeId));
    for (const id of embedFrameTokens.keys()) if (!live.has(id)) embedFrameTokens.delete(id);
  });

  contents.on("will-frame-navigate", (details) => {
    // The main frame keeps its existing `will-navigate` handling; this event
    // also fires for it, so only the subframes are guarded here.
    if (details.isMainFrame || details.isSameDocument) return;
    // Fail closed: a subframe we can't place is one we don't allow.
    if (!details.frame) {
      details.preventDefault();
      logLine(`web-embed blocked-navigation depth=unknown scheme=${navigationScheme(details.url)}`);
      return;
    }
    if (!frameAllowed(details.frame, details.url)) {
      details.preventDefault();
      logLine(`web-embed blocked-navigation depth=${frameDepth(details.frame)} scheme=${navigationScheme(details.url)}`);
    }
  });
  contents.on("will-navigate", (event, url) => {
    if (!handle(url)) event.preventDefault();
  });
  contents.on("will-redirect", (details) => {
    // A subframe redirect must never reach `classifyNavigation`/`openExternal`:
    // an ordinary https → https redirect inside the embed would otherwise be
    // cancelled and opened in the system browser (spec/web-embeds §2.0, §2.4.1).
    if (!details.isMainFrame) {
      if (details.isSameDocument) return;
      if (!details.frame) {
        details.preventDefault();
        logLine(`web-embed blocked-navigation depth=unknown scheme=${navigationScheme(details.url)}`);
        return;
      }
      if (!frameAllowed(details.frame, details.url)) {
        details.preventDefault();
        logLine(`web-embed blocked-navigation depth=${frameDepth(details.frame)} scheme=${navigationScheme(details.url)}`);
      }
      return;
    }
    if (!handle(details.url)) details.preventDefault();
  });
  const callPage = (script: string): void => {
    void contents.executeJavaScript(script).catch(() => undefined);
  };
  // spec/web-embeds §2.6: a refused or failed *embed* frame flips to a card.
  // Nested frames (ads, captchas) never do; match on the frame, never the URL.
  contents.on("did-fail-load", (_event, errorCode, _errorDescription, _validatedURL, isMainFrame, frameProcessId, frameRoutingId) => {
    if (isMainFrame) return;
    const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
    if (!frame || !isDirectChild(frame)) return;
    const token = embedFrameTokens.get(frame.frameTreeNodeId);
    const kind = webEmbedFailureKind(errorCode);
    if (!token || !kind) return;
    logLine(`web-embed refused reason=${kind}`);
    callPage(`window.__gumplyWebEmbedFailed && window.__gumplyWebEmbedFailed(${JSON.stringify(token)}, ${JSON.stringify(kind)})`);
  });

  // spec/web-embeds §3.3: Esc leaves a focused embed frame. Key events inside
  // a cross-origin frame never reach the page, but this main-process hook sees
  // them; inside HTML fullscreen Esc is left to Chromium.
  let htmlFullscreen = false;
  contents.on("enter-html-full-screen", () => {
    htmlFullscreen = true;
  });
  contents.on("leave-html-full-screen", () => {
    htmlFullscreen = false;
  });
  contents.on("before-input-event", (event, input) => {
    if (htmlFullscreen) return;
    if ((input.type !== "keyDown" && input.type !== "rawKeyDown") || input.key !== "Escape" || input.isAutoRepeat) return;
    const focused = contents.focusedFrame;
    if (!focused || focused === contents.mainFrame) return;
    let frame: Electron.WebFrameMain | null = focused;
    while (frame && frame.parent && frame.parent !== contents.mainFrame) frame = frame.parent;
    if (!frame || !isDirectChild(frame)) return;
    const token = embedFrameTokens.get(frame.frameTreeNodeId);
    if (!token) return;
    event.preventDefault();
    logLine("web-embed esc-leave");
    callPage(`window.__gumplyLeaveWebEmbed && window.__gumplyLeaveWebEmbed(${JSON.stringify(token)})`);
  });

  contents.setWindowOpenHandler(({ url }) => {
    // #bc9kq334: the logs bridge never opens a window.
    if (url === OPEN_LOGS_URL) {
      openLogsFolder();
      return { action: "deny" };
    }
    // N8: "Open in new window" (the app's own page) becomes a Gumply window on the same vault.
    const page = newWindowUrl(url, appOrigin());
    if (page) {
      openAppWindow(page);
      return { action: "deny" };
    }
    // Anything else never opens a window; links are handed to the system.
    const action = classifyNavigation(url, appOrigin());
    if (action.kind === "external") void shell.openExternal(action.url);
    else if (action.kind === "vault-file" && vaultPath) openVaultFile(action.path);
    else if (action.kind === "trash-reveal" && vaultPath) revealTrashed(action.trashId);
    return { action: "deny" };
  });

  const saveState = () => {
    // Only the main window's place is remembered (N8).
    if (window !== mainWindow || window.isDestroyed()) return;
    const maximized = window.isMaximized();
    const normal = window.getNormalBounds();
    persist({ ...settings, window: { x: normal.x, y: normal.y, width: normal.width, height: normal.height, maximized } });
  };
  // Closing the window first saves what the page still holds (#3t6v62cb).
  let closeReady = false;
  window.on("close", (event) => {
    saveState();
    if (closeReady || quitting) return;
    event.preventDefault();
    void (async () => {
      // N8: closing one window saves only what that window holds.
      const outcome = await settleBeforeExit("close", window);
      if (outcome === "cancel") return;
      closeReady = true;
      if (!window.isDestroyed() && stalledAtFlush.has(window)) {
        // A page that never answered (and the user chose to close anyway) can't
        // run its unload: destroy it so the close really happens.
        logLine("unsaved: page didn't answer; closing");
        window.destroy();
      } else if (!window.isDestroyed()) {
        window.close();
      }
    })();
  });
  // The page asks to stay ("Leave site?", only when a save can't go out):
  // Electron would just cancel the close silently, so ask natively.
  contents.on("will-prevent-unload", (event) => {
    const target = !window.isDestroyed() ? window : null;
    const options = {
      type: "warning" as const,
      buttons: [tr("unsaved.leave"), tr("unsaved.stay")],
      defaultId: 1,
      cancelId: 1,
      message: tr("unsaved.leaveMessage"),
      detail: tr("unsaved.leaveDetail"),
    };
    const choice = target ? dialog.showMessageBoxSync(target, options) : dialog.showMessageBoxSync(options);
    if (choice === 0) event.preventDefault();
  });
  window.on("closed", () => {
    windows.delete(window);
    unresponsiveWindows.delete(window);
    windowRevive.delete(window);
    // The main window went first: another one takes its place (and its remembered bounds from now on).
    if (mainWindow === window) mainWindow = [...windows].find((win) => !win.isDestroyed()) ?? null;
  });
  // #gdsdpi7a: a second launch reloads a crashed or hung window through here:
  // the app again, and the crash countdown starts fresh.
  windowRevive.set(window, (forceCrash: boolean) => {
    if (window.isDestroyed() || !server) return;
    showingError = false;
    errorUrl = "";
    lastCrashAt = 0;
    unresponsiveWindows.delete(window);
    if (forceCrash && !window.webContents.isCrashed()) {
      // A busy renderer ignores a navigation; kill it and let the crash handler
      // load the app again (its countdown was just reset).
      killForReload();
      return;
    }
    void window
      .loadURL(`${server.url}/`)
      .catch((error: unknown) => logLine(`second-instance reload failed: ${errorTag(error)}`));
  });
  return window;
}

/** N8: another window on the open vault, at `url` (the app's page; File → New Window opens its start). */
function openAppWindow(url?: string): void {
  if (!server) return;
  const win = createWindow({ main: false });
  void win.loadURL(url ?? `${server.url}/`).catch((error: unknown) => console.error("[gumply] new window failed:", error));
}

/**
 * Open a vault file the app links to (e.g. a PDF card). Documents open in
 * their default app; anything that could run (scripts, programs, launchers)
 * is only shown in the file manager. Checked on the real path, so a symlink
 * named `x.pdf` pointing at a program, or out of the vault, isn't opened.
 */
function openVaultFile(path: string): void {
  if (!vaultPath) return;
  let real: string;
  let vaultReal: string;
  try {
    real = realpathSync(resolve(vaultPath, path));
    vaultReal = realpathSync(vaultPath);
  } catch {
    return; // missing file
  }
  if (!real.startsWith(`${vaultReal}${sep}`) || !statSync(real).isFile()) return;
  if (vaultFileAction(real) === "open") void shell.openPath(real);
  else shell.showItemInFolder(real);
}

/**
 * "Show in file manager" for a trash entry (#ppag3ugh): select the trashed
 * page or board in the file manager. Only ever revealed, never opened (a
 * trashed file can be anything). The entry must be a real folder inside the
 * vault's `.trash/`, and the file must stay inside it; otherwise the entry
 * folder itself is shown, or nothing.
 */
function revealTrashed(trashId: string): void {
  if (!vaultPath || !/^[A-Za-z0-9-]+$/.test(trashId)) return;
  let entry: string;
  try {
    const trashRoot = realpathSync(join(vaultPath, ".trash"));
    entry = realpathSync(join(trashRoot, trashId));
    if (!trashRoot.startsWith(`${realpathSync(vaultPath)}${sep}`) || !entry.startsWith(`${trashRoot}${sep}`)) return;
    if (!statSync(entry).isDirectory()) return;
  } catch {
    return; // gone (restored or deleted meanwhile)
  }
  let target = entry;
  try {
    const manifest = JSON.parse(readFileSync(join(entry, "meta.json"), "utf8")) as { file?: unknown; id?: unknown };
    const file = typeof manifest.file === "string" ? manifest.file : typeof manifest.id === "string" ? `${manifest.id}.md` : null;
    if (file) {
      const real = realpathSync(resolve(entry, file));
      if (real.startsWith(`${entry}${sep}`) && statSync(real).isFile()) target = real;
    }
  } catch {
    // No usable manifest or file: show the entry folder.
  }
  shell.showItemInFolder(target);
}

/**
 * G2: print a page the web app built (G1's self-contained document, light,
 * with an @page rule) to PDF. A hidden window on its own throwaway session
 * loads only that file: no script, no preload, and every other request is
 * cancelled. Then the native Save dialog (tests: GUMPLY_DESKTOP_DOWNLOAD_DIR).
 */
async function printToPdf(htmlPath: string, name: string, scratchDir: string): Promise<void> {
  const documentUrl = pathToFileURL(htmlPath).href;
  const printSession = session.fromPartition(`gumply-print-${Date.now()}`, { cache: false });
  const blocked: string[] = [];
  printSession.webRequest.onBeforeRequest((details, callback) => {
    const allowed = details.url === documentUrl || details.url.startsWith("data:");
    if (!allowed) blocked.push(details.url);
    callback({ cancel: !allowed });
  });
  const printWindow = new BrowserWindow({
    show: false,
    webPreferences: { session: printSession, javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  printWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  printWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  try {
    await printWindow.loadURL(documentUrl);
    const pdf = await printWindow.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true });
    const testDir = process.env.GUMPLY_DESKTOP_DOWNLOAD_DIR;
    let target: string | undefined;
    if (testDir) target = join(resolve(testDir), name);
    else {
      const options = {
        title: tr("export.saveTitle"),
        defaultPath: join(app.getPath("downloads"), name),
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      };
      const parent = activeWindow();
      const answer = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
      target = answer.canceled ? undefined : answer.filePath;
    }
    if (target) writeFileSync(target, pdf);
  } finally {
    // Tests read what was refused (nothing should ever be).
    const record = globalThis as { __gumplyPrintBlocked?: string[] };
    record.__gumplyPrintBlocked = [...(record.__gumplyPrintBlocked ?? []), ...blocked];
    printWindow.destroy();
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

/** #snuin2ja: the web app's command ids (lib/commands.ts), so the menu and Cmd+K run the same action. */
function sendCommand(command: "new.page" | "new.board" | "view.search" | "view.vault-rail" | "page.import-notion" | "page.export-pdf"): void {
  // N8: the menu acts on the window in front.
  const target = activeWindow();
  if (!target) return;
  void target.webContents.executeJavaScript(
    `window.dispatchEvent(new CustomEvent("gumply:command", { detail: ${JSON.stringify(command)} }))`,
  );
}

// --- menu ----------------------------------------------------------------

async function openVaultFromMenu(kind: "open" | "create"): Promise<void> {
  const picked = kind === "open" ? await pickExistingVault() : await pickNewVault();
  if (picked) await openVault(picked);
}

function buildMenu(): void {
  const recent: MenuItemConstructorOptions[] = settings.recentVaults.map((path) => ({
    label: path,
    click: () => void openVault(path),
  }));
  const mac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [
    {
      label: tr("menu.file"),
      submenu: [
        { id: "new-page", label: tr("menu.newPage"), accelerator: "CmdOrCtrl+N", click: () => sendCommand("new.page") },
        { id: "new-whiteboard", label: tr("menu.newBoard"), accelerator: "CmdOrCtrl+Shift+N", click: () => sendCommand("new.board") },
        // N8: another window on the same vault.
        { id: "new-window", label: tr("menu.newWindow"), click: () => openAppWindow() },
        { type: "separator" },
        // B4: the in-app "Import from Notion…" dialog.
        { id: "import-notion", label: tr("menu.importNotion"), click: () => sendCommand("page.import-notion") },
        // G2: the open page as PDF (the web app's dialog, then printToPDF here).
        { id: "export-pdf", label: tr("menu.exportPdf"), click: () => sendCommand("page.export-pdf") },
        { type: "separator" },
        { id: "open-vault", label: tr("menu.openVault"), accelerator: "CmdOrCtrl+O", click: () => void openVaultFromMenu("open") },
        { label: tr("menu.createVault"), click: () => void openVaultFromMenu("create") },
        {
          label: tr("menu.openRecent"),
          submenu: [
            ...(recent.length > 0 ? recent : [{ label: tr("menu.noRecent"), enabled: false }]),
            { type: "separator" },
            {
              label: tr("menu.clearRecent"),
              enabled: recent.length > 0,
              click: () => {
                persist(withoutRecentVault(settings));
                buildMenu();
              },
            },
          ],
        },
        {
          label: tr("menu.revealVault"),
          enabled: vaultPath !== null,
          click: () => vaultPath && void shell.openPath(vaultPath),
        },
        { type: "separator" },
        { role: "quit", label: tr("menu.quit") },
      ],
    },
    // Roles get explicit labels: Electron's own are English-only.
    {
      label: tr("menu.edit"),
      submenu: [
        { role: "undo", label: tr("menu.undo") },
        { role: "redo", label: tr("menu.redo") },
        { type: "separator" },
        { role: "cut", label: tr("menu.cut") },
        { role: "copy", label: tr("menu.copy") },
        { role: "paste", label: tr("menu.paste") },
        ...(mac ? ([{ role: "pasteAndMatchStyle", label: tr("menu.pasteAndMatchStyle") }] as MenuItemConstructorOptions[]) : []),
        { role: "delete", label: tr("menu.delete") },
        { type: "separator" },
        { role: "selectAll", label: tr("menu.selectAll") },
      ],
    },
    {
      label: tr("menu.view"),
      submenu: [
        { id: "search", label: tr("menu.search"), accelerator: "CmdOrCtrl+K", click: () => sendCommand("view.search") },
        {
          id: "vault-rail",
          label: tr("menu.vaultRail"),
          type: "checkbox",
          checked: settings.uiState["gumply:vault-rail"] !== "closed",
          click: () => sendCommand("view.vault-rail"),
        },
        { type: "separator" },
        { role: "resetZoom", label: tr("menu.resetZoom") },
        { role: "zoomIn", label: tr("menu.zoomIn") },
        { role: "zoomOut", label: tr("menu.zoomOut") },
        { type: "separator" },
        { role: "togglefullscreen", label: tr("menu.fullScreen") },
        ...(isDev
          ? ([
              { type: "separator" },
              { role: "reload", label: tr("menu.reload") },
              { role: "toggleDevTools", label: tr("menu.devTools") },
            ] as MenuItemConstructorOptions[])
          : []),
      ],
    },
    {
      label: tr("menu.window"),
      submenu: [
        { role: "minimize", label: tr("menu.minimize") },
        ...(mac ? ([{ role: "zoom", label: tr("menu.zoom") }] as MenuItemConstructorOptions[]) : []),
        { role: "close", label: tr("menu.close") },
      ],
    },
    {
      role: "help",
      label: tr("menu.help"),
      submenu: [
        {
          // #6ka8s7mf: the guide on GitHub, in the app's language.
          id: "user-guide",
          label: tr("menu.userGuide"),
          click: () => void shell.openExternal(userGuideUrl(resolveDesktopLanguage(settings?.uiState[LANGUAGE_KEY], app.getLocale()))),
        },
        { type: "separator" },
        {
          // #yw65mcv9: the log the app keeps, for a blank window or a crash.
          id: "open-logs",
          label: tr("menu.openLogs"),
          enabled: logFile !== null,
          click: () => openLogsFolder(),
        },
        {
          id: "licences",
          label: tr("menu.licences"),
          click: () => {
            void shell.openPath(noticesPath()).then((error) => {
              if (error) void dialog.showMessageBox({ type: "error", message: tr("menu.licences"), detail: error });
            });
          },
        },
        ...(updates
          ? ([{ id: "check-updates", label: tr("menu.checkUpdates"), click: () => void checkForUpdatesNow() }] as MenuItemConstructorOptions[])
          : []),
        {
          id: "about",
          label: tr("menu.about"),
          click: () => void dialog.showMessageBox({ message: `Gumply ${app.getVersion()}`, detail: tr("about.detail") }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- auto-update (spec/auto-update, D42) ------------------------------------

function readResource(name: string): string | null {
  try {
    return readFileSync(join(process.resourcesPath, name), "utf8");
  } catch {
    return null;
  }
}

/** The updater, for installs that can update or be told about it. Never in `--mcp` mode. */
async function setUpUpdates(): Promise<void> {
  const kind = installKind({
    platform: process.platform,
    packaged: app.isPackaged,
    appImage: process.env.APPIMAGE,
    packageType: readResource("package-type"),
    hasUpdateConfig: app.isPackaged && existsSync(join(process.resourcesPath, "app-update.yml")),
  });
  if (kind === "none") return;
  // Loaded only here: development, unpacked and `--mcp` runs never load it.
  const { autoUpdater } = await import("electron-updater");
  let firstCheckDelayMs: number | undefined;
  // Update signing (option B): the built-in public keys (none yet: no check),
  // and a release's files on GitHub.
  let updateKeys = UPDATE_PUBLIC_KEYS;
  let releaseFiles = (version: string) => `${RELEASES_URL}/download/v${version}/`;
  // spec/auto-update §8, test builds only: scripts/build.mjs drops this labelled
  // block from every other build. A feed on 127.0.0.1 instead of GitHub, and a
  // sooner first check.
  TEST_FEED: {
    const feed = process.env.GUMPLY_UPDATE_FEED ?? "";
    if (/^http:\/\/127\.0\.0\.1:\d+\/$/.test(feed)) {
      autoUpdater.setFeedURL({ provider: "generic", url: feed });
      // The signed sums sit next to the feed's installers. A TEST public key
      // (generated by the spec) replaces the built-in ones.
      releaseFiles = () => feed;
      const testKey = process.env.GUMPLY_UPDATE_FEED_PUBKEY ?? "";
      if (/^[A-Za-z0-9+/]+={0,2}$/.test(testKey)) updateKeys = [publicKeyEntry(testKey)];
    }
    const delay = Number(process.env.GUMPLY_UPDATE_FIRST_CHECK_MS);
    if (Number.isFinite(delay) && delay >= 0) firstCheckDelayMs = delay;
  }
  const verify = makeVerifier({
    keys: updateKeys,
    baseUrl: releaseFiles,
    installerName: (version) => installerName(kind, version, process.arch),
    get: async (url) => {
      const response = await net.fetch(url, { headers: { ...REQUEST_HEADERS }, signal: AbortSignal.timeout(SIGNED_FILE_TIMEOUT_MS) });
      if (!response.ok) throw new HttpStatusError(response.status, url.split("/").pop() ?? url);
      return readCapped(response.body);
    },
  });
  updates = new UpdateController({
    kind,
    currentVersion: app.getVersion(),
    updater: autoUpdater as unknown as UpdaterLike,
    load: () => settings.updates,
    save: (next) => persist({ ...settings, updates: next }),
    appImagePath: process.env.APPIMAGE,
    installDir: dirname(process.execPath),
    listProcesses: process.platform === "win32" ? () => listWindowsProcesses() : undefined,
    log: (message) => console.error(message),
    ...(firstCheckDelayMs !== undefined ? { firstCheckDelayMs } : {}),
    ...(verify ? { verify } : {}),
    // The window's notice and Settings follow every change.
    // N8: every window shows the same update state.
    onChange: (state) => {
      for (const win of liveWindows()) {
        void win.webContents
          .executeJavaScript(`window.dispatchEvent(new CustomEvent("gumply:updates", { detail: ${JSON.stringify(state)} }))`)
          .catch(() => undefined);
      }
    },
  });
  // #acbwryxf: a download an earlier version installed but left behind (it copied it into place).
  try {
    const dirName = /^updaterCacheDirName:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(readFileSync(join(process.resourcesPath, "app-update.yml"), "utf8"))?.[1];
    if (dirName && !dirName.includes("..") && !/[\\/]/.test(dirName)) {
      const result = clearStalePendingUpdate(join(updaterCacheBase(process.platform, process.env, homedir()), dirName, "pending"), app.getVersion());
      if (result === "cleared") console.error("[gumply] update: removed an installed update's download from the cache");
    }
  } catch {
    // the cache is only tidied; nothing depends on it
  }
  updates.start();
  buildMenu();
}

/** The update controller as the in-process server's routes use it. */
function updatesForServer(controller: UpdateController): DesktopUpdates {
  return {
    get: () => controller.getState(),
    check: async () => {
      await controller.check(true);
      return controller.getState();
    },
    setMode: (mode) => controller.setMode(mode),
    restart: () => {
      restartAfterQuit = true;
      app.quit();
    },
  };
}

/** Help → Check for Updates…: check now and say what was found. */
async function checkForUpdatesNow(): Promise<void> {
  if (!updates) return;
  await updates.check(true);
  const state = updates.getState();
  const version = state.version ?? state.currentVersion;
  const show = (message: string, buttons: string[], detail?: string) => {
    const options = { type: "info" as const, message, buttons, defaultId: 0, cancelId: buttons.length - 1, ...(detail ? { detail } : {}) };
    const parent = activeWindow();
    return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
  };
  switch (state.status) {
    case "up-to-date":
      await show(tr("update.upToDate", { version: state.currentVersion }), [tr("update.ok")]);
      return;
    case "available": {
      const hint = state.kind === "deb" ? tr("update.debHint") : state.kind === "mac" ? tr("update.macHint") : undefined;
      const { response } = await show(tr("update.available", { version }), [tr("update.download"), tr("update.later")], hint);
      if (response === 0 && state.releaseUrl) void shell.openExternal(state.releaseUrl);
      return;
    }
    case "downloading":
      await show(tr("update.downloading", { version }), [tr("update.ok")]);
      return;
    case "ready": {
      const { response } = await show(tr("update.ready", { version }), [tr("update.restart"), tr("update.later")]);
      if (response === 0) {
        restartAfterQuit = true;
        app.quit();
      }
      return;
    }
    case "pending-running":
      await show(tr("update.pendingRunning"), [tr("update.ok")]);
      return;
    case "verify-failed": {
      const { response } = await show(tr("update.verifyFailed"), [tr("update.download"), tr("update.later")]);
      if (response === 0 && state.releaseUrl) void shell.openExternal(state.releaseUrl);
      return;
    }
    default:
      await show(tr("update.failed"), [tr("update.ok")]);
  }
}

/** At quit, after the flush: install a downloaded update if it's safe (D42). */
function installUpdateOnQuit(): void {
  if (!updates) return;
  const outcome = updates.installOnQuit(restartAfterQuit);
  // The AppImage was replaced in place: start it again if asked. (NSIS restarts itself with --force-run.)
  if (!restartAfterQuit) return;
  // The AppImage starts again from its file (its mount goes away with us);
  // NSIS starts the app itself after installing (--force-run).
  // app.relaunch starts it once this process has exited (the single-instance lock is free by then).
  if (updates.getState().kind === "appimage" && process.env.APPIMAGE) {
    app.relaunch({ execPath: process.env.APPIMAGE, args: [] });
  } else if (outcome !== "installed") {
    // Nothing installed (pending, failed): still start again, as asked.
    app.relaunch();
  }
}

// --- lifecycle ------------------------------------------------------------

/**
 * `Gumply --mcp --vault <path>` (A3, spec/mcp §1): the stdio MCP server, and
 * nothing else: no window, menu or tray, and no single-instance lock, so an
 * AI app can start it while the app is open. It exits when stdin closes.
 */
function runMcpMode(args: McpModeArgs): void {
  const exit = (code: number): never => {
    trace(`exit ${code}`);
    exitMcp(
      process.platform,
      {
        cleanup: () => {
          try {
            if (mcpThrowaway) rmSync(mcpThrowaway, { recursive: true, force: true });
            trace(mcpThrowaway ? "cleanup done" : "cleanup: nothing to remove");
          } catch (error) {
            trace(`cleanup left for the next start: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
            throw error;
          }
        },
        graceful: (status) => {
          trace("exit path: graceful (app.exit, process.exit)");
          app.exit(status);
          process.exit(status);
        },
        reallyExit: (status) => {
          const reallyExit = (process as unknown as { reallyExit?: (code: number) => void }).reallyExit;
          trace(`exit path: reallyExit${reallyExit ? "" : " (missing)"}`);
          reallyExit?.call(process, status);
        },
        killTree: () => {
          trace("exit path: taskkill /F /T (reallyExit returned)");
          spawnSync("taskkill", ["/F", "/T", "/PID", String(process.pid)], { stdio: "ignore", windowsHide: true });
        },
      },
      code,
    );
    return undefined as never;
  };
  if (process.platform === "darwin") app.dock?.hide();
  if (!args.vault) {
    process.stderr.write(`--vault is required.\n${MCP_MODE_USAGE}\n`);
    exit(2);
  }
  // #6bxm6ygf: the app's own version (stamped from the release tag), as /api/health and About show it.
  // #wfn2pdcx: in the packaged Windows exe (GUI subsystem) `process.stdin` is Node's
  // dummy stream (no handle): it never delivers the AI app's bytes and ends at once.
  // So on Windows the server reads and writes fds 0/1 directly. Elsewhere
  // `process.stdin`/`stdout` are real pipes.
  const stdio =
    process.platform === "win32"
      ? { stdin: createReadStream("", { fd: 0, autoClose: false }), stdout: createWriteStream("", { fd: 1, autoClose: false }) }
      : undefined;
  if (process.env.GUMPLY_MCP_TRACE) {
    trace(`served-on=${stdio ? "fd-streams" : "process.stdin/stdout"}`);
    // On the stdin the server actually reads (a second 'data' listener sees the same chunks).
    const served = stdio?.stdin ?? process.stdin;
    served.once("data", (chunk: Buffer | string) => trace(`stdin first ${chunk.length} bytes: ${JSON.stringify(String(chunk).slice(0, 120))}`));
    served.once("end", () => trace("stdin end"));
  }
  // #vduteee7: this installation's id (the app's own), so a rename this process leaves half done is the app's to finish.
  runMcp({ vault: resolve(args.vault!), readOnly: args.readOnly, exit, version: app.getVersion(), instanceId: instanceIdIn(appUserData), ...(stdio ? { stdio } : {}) });
}

if (mcpMode) {
  runMcpMode(mcpMode);
} else if (!app.requestSingleInstanceLock()) {
  // #yw65mcv9: the running instance owns the log; this one leaves one line and goes.
  noteSecondLaunch();
  app.quit();
} else {
  startLogging();
  app.on("second-instance", () => {
    logLine("second-instance");
    const target = activeWindow();
    if (!target) {
      // #gdsdpi7a: no window at all (all closed while the app ran): open one.
      if (server) openAppWindow();
      return;
    }
    void (async () => {
      // A second launch is the user asking for Gumply again: a dead or hung
      // window is reloaded, not just focused, so "restart" really restarts.
      const crashed = target.isDestroyed() || target.webContents.isCrashed();
      // Same data-loss rule as quit (#bc9kq334): a slow page that only misses
      // the ping is not revived; Electron must also have flagged it.
      const flagged = !crashed && unresponsiveWindows.has(target);
      const answers = !crashed && (await rendererAnswers(target));
      if (crashed) {
        logLine("second-instance: reloading a crashed window");
        windowRevive.get(target)?.(false);
      } else if (flagged && !answers) {
        // Reuse the quit path's grace: a long save may answer shortly; then
        // save it and leave it, instead of destroying the page and its text.
        if (await waitForRecovery([target])) {
          logLine("second-instance: page answered again; saving it, not reloading");
          await flushRenderer(target).catch(() => undefined);
        } else {
          logLine("second-instance: reloading a hung window");
          windowRevive.get(target)?.(true);
        }
      }
      if (!target.isDestroyed()) {
        if (target.isMinimized()) target.restore();
        target.focus();
      }
    })();
  });

  // #yw65mcv9: a helper (GPU, network, utility) that died, with its reason.
  app.on("child-process-gone", (_event, details) =>
    logLine(`child-process-gone type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`),
  );

  app.on("web-contents-created", (_event, contents) => {
    // No webviews, ever.
    contents.on("will-attach-webview", (event) => event.preventDefault());
  });

  app.whenReady().then(async () => {
    launchPhase("app-ready");
    // spec/web-embeds §2.4.4: the app's main frame keeps clipboard writes
    // (Copy buttons) and may read the clipboard for the editor's context-menu
    // Paste (#vwvxk35x); an embed frame gets only fullscreen, and only when its
    // address passes `webEmbedUrl`. No camera, microphone, location…
    const appOriginNow = () => (server ? new URL(server.url).origin : "");
    const frameMayFullscreen = (url: string | undefined, isMainFrame: boolean) =>
      !isMainFrame && !!url && embedFrameUrl(url, appOriginNow());
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
      if (permission === "fullscreen") return callback(frameMayFullscreen(details.requestingUrl, details.isMainFrame));
      // Clipboard reads (the context-menu Paste) only from the app's own main
      // frame: never the data: crash page, an embed frame or another origin.
      if (permission === "clipboard-read") {
        return callback(mayReadClipboard(details.requestingUrl, details.isMainFrame, appOriginNow()));
      }
      // Clipboard writes (the Copy buttons) only from the app's main frame;
      // nothing for frames. Native menu Paste does not use this handler.
      callback(permission === "clipboard-sanitized-write" && details.isMainFrame);
    });
    // Some APIs check first (`navigator.permissions.query`). The app's main
    // frame keeps Electron's previous answers (Paste's clipboard.read among
    // them); only frames are restricted, as §2.4.4 requires.
    session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
      if (details.isMainFrame) return true;
      if (permission === "fullscreen") return frameMayFullscreen(details.requestingUrl ?? requestingOrigin, false);
      return false;
    });
    // Tests only: never fetch a real dictionary (an unreachable URL; Chromium just keeps the list).
    if (process.env.GUMPLY_SPELLCHECK_DICTIONARY_URL) {
      session.defaultSession.setSpellCheckerDictionaryDownloadURL(process.env.GUMPLY_SPELLCHECK_DICTIONARY_URL);
    }
    applySpellcheckLanguages();

    // Board exports (spec/v0-6 §D) are browser downloads of blob URLs the app
    // made: they get the native Save dialog, starting in Downloads. Any other
    // download is refused.
    session.defaultSession.on("will-download", (event, item) => {
      const appOrigin = server ? new URL(server.url).origin : "";
      if (!isAppDownload(item.getURL(), appOrigin)) {
        event.preventDefault();
        return;
      }
      // G2: a page to print. It goes to a scratch folder, then printToPDF and the Save dialog.
      if (isPrintDownload(item.getFilename(), printToken)) {
        const scratchDir = mkdtempSync(join(tmpdir(), "gumply-print-"));
        const htmlPath = join(scratchDir, "page.html");
        const target = pdfName(item.getFilename(), printToken);
        item.setSavePath(htmlPath);
        item.once("done", (_doneEvent, state) => {
          if (state === "completed") void printToPdf(htmlPath, target, scratchDir).catch((error: unknown) => console.error("[gumply] PDF export failed:", error));
          else rmSync(scratchDir, { recursive: true, force: true });
        });
        return;
      }
      const name = suggestedName(item.getFilename());
      // Tests save without the dialog (it would wait for a click).
      const testDir = process.env.GUMPLY_DESKTOP_DOWNLOAD_DIR;
      if (testDir) item.setSavePath(join(resolve(testDir), name));
      else item.setSaveDialogOptions({ title: tr("export.saveTitle"), defaultPath: join(app.getPath("downloads"), name) });
    });

    settings = loadSettings(app.getPath("userData"));
    setUpSyncAuth();
    setUpSyncBridge();
    setUpVaultBridge();
    buildMenu();
    // Before the vault opens, so its server serves /api/desktop/updates.
    await setUpUpdates().catch((error: unknown) => console.error("[gumply] updates unavailable:", error));

    const fromEnv = process.env.GUMPLY_DESKTOP_VAULT;
    let vault: string | null = fromEnv ? resolve(fromEnv) : settings.lastVault;
    if (vault && !fromEnv && !isDirectory(vault)) {
      persist(withoutRecentVault(settings, vault));
      vault = null;
    }
    if (fromEnv) mkdirSync(vault!, { recursive: true });
    vault ??= await chooseFirstVault();
    if (!vault) {
      app.quit();
      return;
    }
    await openVault(vault);
  });

  app.on("window-all-closed", () => app.quit());

  let closing = false;
  app.on("before-quit", (event) => {
    if (closing || !server) return;
    event.preventDefault();
    closing = true;
    void (async () => {
      // Save the last edits while the server still runs (#3t6v62cb).
      const outcome = await closeAfterSettle(
        () => settleBeforeExit("quit"),
        closeSyncHost,
        (code) => logLine(code),
      );
      if (outcome === "cancel") {
        closing = false;
        restartAfterQuit = false;
        return;
      }
      quitting = true;
      // A page that never answered can't close itself either: destroy it so the
      // process (and an installer waiting for it) can really exit.
      for (const win of stalledAtFlush) {
        if (win.isDestroyed()) continue;
        logLine("unsaved: page didn't answer; quitting");
        win.destroy();
      }
      await server?.close().catch(() => undefined);
      server = null;
      installUpdateOnQuit();
      app.quit();
    })();
  });
}
