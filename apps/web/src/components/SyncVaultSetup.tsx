/** U1: turn sync on for this vault, or link it to an existing synced vault. */
import { useEffect, useRef, useState } from "react";
import { api } from "../api/client.js";
import { isDesktopApp } from "../lib/desktop-app.js";
import { syncBridge, syncCommand } from "../lib/sync-bridge.js";
import { startupVaultPath } from "../lib/ui-state.js";
import { useT } from "../i18n/index.js";
import { canChoose, createVaultFlow, vaultRow, waitForVault, type VaultPreview } from "../lib/sync-vault-flow.js";
import { mergeNotes, tooLargeLine, type StoredNote } from "../lib/sync-status-flow.js";

interface Detection { tool: string; level: "block" | "warn"; at?: string }
interface VaultFact { vaultId: string; readable: boolean; name?: string; deviceName?: string; createdAt?: string; fileCount?: number }

/** `linked`: the vault already syncs, so only its lists and progress show, never Upload or Link. */
export function SyncVaultSetup({ focusVaultId, linked = false }: { focusVaultId?: string | null; linked?: boolean } = {}) {
  const t = useT();
  const root = startupVaultPath ?? "";
  const [detection, setDetection] = useState<Detection | null | "none">(null);
  const [notSynced, setNotSynced] = useState(false);
  const [choice, setChoice] = useState<"choose" | "link" | "new">("choose");
  const [vaults, setVaults] = useState<VaultFact[] | null>(null);
  const [preview, setPreview] = useState<VaultPreview | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showFiles, setShowFiles] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [vaultState, setVaultState] = useState<string | null>(null);
  const [tooLarge, setTooLarge] = useState<string[]>([]);
  const [recent, setRecent] = useState<StoredNote[]>([]);
  const [showTooLarge, setShowTooLarge] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [finishTimedOut, setFinishTimedOut] = useState(false);
  const desktop = isDesktopApp();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirming = useRef(false);
  const selectedVault = useRef<string | null>(null);
  const flow = useRef(createVaultFlow((command, args) => syncCommand(command, args), root));
  useEffect(() => {
    const bridge = syncBridge();
    void syncCommand<StoredNote[]>("sync.notes.list").then((list) => setRecent(Array.isArray(list) ? list : []), () => undefined);
    void syncCommand<{ tooLarge?: string[] }>("sync.brake.review").then((current) => setTooLarge(current?.tooLarge ?? []), () => undefined);
    if (!bridge) return;
    return bridge.onState((next) => {
      if (next.kind === "vault") {
        if ("tooLarge" in next) setTooLarge((next.tooLarge as string[] | undefined) ?? []);
        if ("notes" in next) void syncCommand<StoredNote[]>("sync.notes.list").then((list) => setRecent(Array.isArray(list) ? list : []), () => undefined);
      }
      if (next.kind === "vault" && "vaultId" in next && next.vaultId === selectedVault.current) {
        if ("state" in next && typeof next.state === "string") setVaultState(next.state);
        if ("progress" in next && next.progress) setProgress(next.progress as { done: number; total: number });
      }
    });
  }, []);

  const fail = (failure: unknown) => {
    const code = (failure as { code?: string }).code;
    setError(code === "offline" ? t("settings.sync.vault.offline") : code === "signed_out" ? t("settings.sync.signedOut") : code === "folder_already_linked" ? t("settings.sync.vault.alreadyLinked") : t("settings.sync.error"));
  };

  /** U5b: show a too-large file in the file manager (the desktop only; the browser gets `revealed:false`). */
  const revealTooLarge = async (path: string) => {
    setError(null);
    try {
      await api.revealFile(path);
    } catch (failure) {
      fail(failure);
    }
  };

  const detect = async () => {
    setError(null);
    try {
      const found = await flow.current.detect();
      setDetection(found ?? "none");
      if (!found) setChoice("choose");
    } catch (failure) {
      fail(failure);
    }
  };

  const turnOn = async () => {
    setPending(true);
    setError(null);
    try {
      const created = await flow.current.turnOn(notSynced) as { binding?: { vaultId?: string } };
      selectedVault.current = created.binding?.vaultId ?? null;
      setChoice("new");
    } catch (failure) {
      const code = (failure as { code?: string }).code;
      const vaultId = (failure as { vaultId?: string }).vaultId;
      if (code === "needs_linking" && vaultId) {
        await loadVaults();
        await openPreview(vaultId);
      } else {
        fail(failure);
      }
    } finally {
      setPending(false);
    }
  };

  const loadVaults = async () => {
    setChoice("link");
    setError(null);
    try {
      const list = await flow.current.list();
      setVaults(list);
    } catch (failure) {
      fail(failure);
    }
  };

  const openPreview = async (vaultId: string) => {
    selectedVault.current = vaultId;
    setError(null);
    try {
      setPreview(await flow.current.preview(vaultId, notSynced));
    } catch (failure) {
      fail(failure);
    }
  };

  useEffect(() => {
    if (!focusVaultId) return;
    setChoice("link");
    setFinishing(false);
    setFinishTimedOut(false);
    let cancelled = false;
    void (async () => {
      try {
        const list = await flow.current.list();
        setVaults(list);
        if (list.some((vault) => vault.vaultId === focusVaultId)) {
          await openPreview(focusVaultId);
          return;
        }
        // The server accepted, but the list can lag a moment: say what is
        // happening and poll instead of leaving an empty chooser.
        setFinishing(true);
        const found = await waitForVault(() => flow.current.list(), focusVaultId, { shouldStop: () => cancelled });
        if (cancelled) return;
        if (found) {
          setVaults(await flow.current.list().catch(() => list));
          await openPreview(focusVaultId);
        } else {
          setFinishTimedOut(true);
        }
      } catch (failure) {
        fail(failure);
      } finally {
        if (!cancelled) setFinishing(false);
      }
    })();
    return () => { cancelled = true; };
  }, [focusVaultId]);

  const sharing = preview?.sharing?.files?.length ? preview.sharing : null;
  useEffect(() => {
    // Enter presses the focused button: here that has to be Cancel.
    if (sharing) cancelRef.current?.focus();
  }, [sharing]);

  const confirm = async () => {
    if (!preview || confirming.current) return;
    confirming.current = true;
    setPending(true);
    setError(null);
    try {
      await flow.current.confirm();
      setPreview(null);
    } catch (failure) {
      fail(failure);
    } finally {
      confirming.current = false;
      setPending(false);
    }
  };

  const toolNames: Record<string, string> = { syncthing: "Syncthing", dropbox: "Dropbox", icloud: "iCloud", onedrive: "OneDrive", nextcloud: "Nextcloud", yandex: "Yandex Disk" };
  const toolName = detection && detection !== "none" ? toolNames[detection.tool] ?? detection.tool : "";
  const blocked = detection && detection !== "none" && detection.level === "block";
  const warned = detection && detection !== "none" && detection.level === "warn";

  const readOnly = preview?.readOnly ?? null;
  // The list is the files the text above it is about, not what comes down too.
  const previewFiles = readOnly?.files ?? sharing?.files ?? preview?.files ?? [];
  const working = pending || vaultState === "pending" || vaultState === "syncing";
  if (linked && !working && !error && !tooLarge.length && !recent.length) return null;

  return (
    <section className="mcp-section" data-testid="sync-vault-setup">
      {linked ? null : <h3>{t("settings.sync.vault.title")}</h3>}
      {tooLargeLine({ tooLarge }, t) ? (
        <div data-testid="sync-too-large">
          <button type="button" className="button-secondary" onClick={() => setShowTooLarge((value) => !value)}>{tooLargeLine({ tooLarge }, t)}</button>
          {showTooLarge ? (
            <ul data-testid="sync-too-large-list">
              {tooLarge.map((path) => (
                <li key={path}>
                  <span>{path}</span>
                  {desktop ? (
                    <button type="button" className="button-secondary" data-testid="sync-too-large-reveal" onClick={() => void revealTooLarge(path)}>
                      {t("settings.sync.tooLarge.show")}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {recent.length ? (
        <details data-testid="sync-recent-notes">
          <summary>{t("settings.sync.notes.recent")}</summary>
          <ul>{recent.map((note) => <li key={note.key}>{note.path} · {note.device}</li>)}</ul>
        </details>
      ) : null}
      {error ? <p className="mcp-error" role="alert" data-testid="sync-vault-error">{error}</p> : null}
      {working ? <p className="mcp-note" data-testid="sync-vault-progress">{progress ? t("settings.sync.vault.progress", { done: progress.done, total: progress.total }) : t("settings.sync.vault.uploading")}</p> : null}
      {finishing ? <p className="mcp-note" data-testid="sync-vault-finishing">{t("settings.sync.share.finishing")}</p> : null}
      {finishTimedOut ? <p className="mcp-note" data-testid="sync-vault-finish-timeout">{t("settings.sync.share.stillFinishing")}</p> : null}
      {linked ? null : (<>
      {!detection ? (
        <button type="button" className="button-primary" data-testid="sync-vault-start" onClick={() => void detect()}>
          {t("settings.sync.vault.syncThisVault")}
        </button>
      ) : null}
      {blocked ? (
        <p className="mcp-note" data-testid="sync-vault-blocked">{t("settings.sync.vault.blocked", { tool: toolName })}</p>
      ) : null}
      {warned ? (
        <div data-testid="sync-vault-warn">
          <p className="mcp-note">{t("settings.sync.vault.warned", { tool: toolName })}</p>
          <label>
            <input type="checkbox" checked={notSynced} data-testid="sync-vault-not-synced" onChange={(event) => setNotSynced(event.currentTarget.checked)} />
            {t("settings.sync.vault.notSynced")}
          </label>
        </div>
      ) : null}
      {(detection === "none" || (detection && canChoose(detection, notSynced))) && choice === "choose" ? (
        <div className="sync-vault-choice">
          <button type="button" className="button-primary" data-testid="sync-vault-new" disabled={pending} onClick={() => void turnOn()}>
            {t("settings.sync.vault.new")}
          </button>
          <button type="button" className="button-secondary" data-testid="sync-vault-link" disabled={pending} onClick={() => void loadVaults()}>
            {t("settings.sync.vault.link")}
          </button>
        </div>
      ) : null}
      {choice === "link" && !preview ? (
        <div data-testid="sync-vault-list">
          {vaults === null ? <p className="mcp-note">{t("settings.sync.vault.loading")}</p> : null}
          {vaults?.map((vault) => (
            <button
              key={vault.vaultId}
              type="button"
              className="button-secondary"
              data-testid={`sync-vault-${vault.vaultId}`}
              disabled={!vault.readable}
              onClick={() => void openPreview(vault.vaultId)}
            >
              {vaultRow(vault, t, document.documentElement.lang || undefined)}
            </button>
          ))}
        </div>
      ) : null}
      {preview ? (
        <div data-testid="sync-vault-preview">
          {sharing ? (
            <div role="alert" data-testid="sync-vault-share-warning">
              <h4>{t("settings.sync.vault.shareTitle")}</h4>
              <p>
                {sharing.owner
                  ? t("settings.sync.vault.shareText", { count: sharing.files.length, who: sharing.owner })
                  : t("settings.sync.vault.shareTextUnknown", { count: sharing.files.length })}
              </p>
              <p className="mcp-note">{t("settings.sync.vault.shareHint")}</p>
            </div>
          ) : null}
          {readOnly ? (
            <div data-testid="sync-vault-read-only">
              <h4>{t("settings.sync.vault.readOnlyTitle")}</h4>
              <p>{t("settings.sync.vault.readOnlyDownload")}</p>
              {readOnly.files.length ? (
                <>
                  <p>{t("settings.sync.vault.readOnlyStay", { count: readOnly.files.length })}</p>
                  <p className="mcp-note">{t("settings.sync.vault.readOnlyLater")}</p>
                </>
              ) : null}
            </div>
          ) : (
            // The summary counts uploads, which a reader doesn't make.
            <p className="mcp-note">{preview.summary}</p>
          )}
          {previewFiles.length ? (
            <button type="button" className="button-secondary" data-testid="sync-vault-toggle-files" onClick={() => setShowFiles((value) => !value)}>
              {t(showFiles ? "settings.sync.vault.hideFiles" : "settings.sync.vault.showFiles")}
            </button>
          ) : null}
          {showFiles && previewFiles.length ? (
            <ul data-testid="sync-vault-files">{previewFiles.map((file) => <li key={file}>{file}</li>)}</ul>
          ) : null}
          <button type="button" className={sharing ? "button-secondary" : "button-primary"} data-testid="sync-vault-continue" disabled={pending} onClick={() => void confirm()}>
            {sharing ? t("settings.sync.vault.shareUpload", { count: sharing.files.length }) : t("settings.sync.vault.continue")}
          </button>
          <button type="button" ref={cancelRef} className={sharing ? "button-primary" : "button-secondary"} data-testid="sync-vault-cancel" onClick={() => { flow.current.cancel(); setPreview(null); }}>
            {t("settings.sync.vault.cancel")}
          </button>
        </div>
      ) : null}
      </>)}
    </section>
  );
}
