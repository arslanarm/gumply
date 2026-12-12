/** Sync for the open vault: what state it is in, and everything that changes only this vault. */
import { useState } from "react";
import type { SyncState } from "../lib/sync-bridge.js";
import { useLanguage, useT } from "../i18n/index.js";
import { accountMark, FOLDER_REPLACED, statusLabel, statusTone } from "../lib/sync-status-flow.js";
import { vaultRailBridge, vaultRailCommand } from "../lib/vault-rail.js";
import type { OpenVault } from "../lib/use-open-vault.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { HeldBackPrompt } from "./SyncHeldBack.js";
import { SyncNeedsLook } from "./SyncNeedsLook.js";
import { SyncVaultName } from "./SyncVaultName.js";
import { SyncVaultSetup } from "./SyncVaultSetup.js";

/** What Vault settings adds around the parts shared with the browser's Sync dialog. */
export interface VaultDetails {
  /** The vault's name, or its folder's while it has none. */
  name: string;
  folder: string;
  path: string;
  /** Pages with a second version. */
  conflicts: number;
  onConflicts: () => void;
  onOpenAccount: () => void;
  onRenamed: () => void;
}

export function SyncVaultPane({ state, open, details, onTurnedOff }: { state: SyncState; open: OpenVault; details?: VaultDetails; onTurnedOff: () => void }) {
  const t = useT();
  const language = useLanguage();
  const [confirming, setConfirming] = useState(false);
  const [showFailed, setShowFailed] = useState(false);
  const [reviewHeld, setReviewHeld] = useState(false);
  const { vault, boundVaultId, noAccess, heldBack, openingShared, notConnected, focusVaultId } = open;
  const ready = state.phase === "ready";
  const status = { ...vault, state: vault?.state ?? "pending", phase: state.phase };
  const linked = Boolean(boundVaultId) && !openingShared;
  /** A rename is kept and sent later without a connection, but not without an account. */
  const canRename = linked && (ready || state.phase === "unreachable") && !noAccess && vault?.error !== FOLDER_REPLACED;

  const turnOff = async () => {
    setConfirming(false);
    await open.turnOff();
    onTurnedOff();
  };
  const showFolder = async (path: string) => {
    setShowFailed(false);
    await vaultRailCommand("vault.showInFolder", { path }).catch(() => setShowFailed(true));
  };
  /** The account stops this vault: offer the way to it. Nothing to do here while it can't be reached. */
  const mark = details ? accountMark(state, { deviceRemoved: vault?.error === "device_removed" }) : null;
  const accountAction = mark === "signed-out" ? "signInToSync" : mark === "sign-in-again" ? "signInAgain" : mark === "finish-setup" ? "finishSetup" : mark === "device-removed" ? "openAccount" : null;

  return (
    <>
      {linked ? (
        <section className="mcp-section" data-testid="sync-vault-linked">
          <p className="sync-state">
            <span className={`sync-dot is-${statusTone(status)}`} aria-hidden="true" />
            <span data-testid="sync-vault-state">{statusLabel(status, t, { accountShown: Boolean(details), locale: language })}</span>
          </p>
          {/* The removed banner below has its own Turn off. */}
          {details || (noAccess && ready) ? null : (
            <button type="button" className="button-secondary" data-testid="sync-vault-turn-off" onClick={() => void turnOff()}>
              {t("settings.sync.removed.turnOff")}
            </button>
          )}
        </section>
      ) : null}

      {details && !linked && !ready ? (
        <section className="mcp-section" data-testid="sync-vault-only-here">
          <p className="sync-lead">{t("settings.sync.vaultSettings.onlyHere", { name: details.name })}</p>
          <p className="mcp-note">{t(state.phase === "unreachable" ? "settings.sync.unreachable" : "settings.sync.vaultSettings.onlyHereText")}</p>
        </section>
      ) : null}
      {accountAction && details ? (
        <section className="mcp-section">
          <button type="button" className="button-primary" data-testid="vault-settings-account" onClick={details.onOpenAccount}>
            {t(`settings.sync.vaultSettings.${accountAction}` as never)}
          </button>
        </section>
      ) : null}

      {ready && vault && noAccess ? (
        <section className="mcp-section" data-testid="sync-removed">
          <p className="mcp-note">{t("settings.sync.removed.banner")}</p>
          {focusVaultId && details ? null : (
            <div className="sync-actions">
              <button type="button" className={details ? "button-primary" : "button-secondary"} data-testid="sync-removed-link-again" onClick={open.linkAgain}>
                {t("settings.sync.removed.linkAgain")}
              </button>
              <button type="button" className="button-secondary" data-testid="sync-removed-turn-off" onClick={() => void turnOff()}>
                {t("settings.sync.removed.turnOff")}
              </button>
            </div>
          )}
        </section>
      ) : null}
      {ready && vault?.error === FOLDER_REPLACED && !focusVaultId ? (
        <section className="mcp-section" data-testid="sync-folder-replaced">
          <p className="mcp-note">{t("settings.sync.folderReplaced")}</p>
          <button type="button" className="button-primary" data-testid="sync-folder-link-again" onClick={open.linkAgain}>
            {t("settings.sync.removed.linkAgain")}
          </button>
        </section>
      ) : null}
      {details && linked && vault?.state === "paused" ? (
        <section className="mcp-section">
          <button type="button" className="button-primary" data-testid="vault-settings-resume" disabled={open.busy} onClick={() => void open.resume()}>
            {t("settings.sync.brake.resume")}
          </button>
        </section>
      ) : null}
      {ready && vault?.role === "read" && !noAccess ? (
        <section className="mcp-section" data-testid="sync-read-only">
          <p className="mcp-note">{t("settings.sync.readOnly.badge")}</p>
          {vault.notSynced?.length ? (
            <div data-testid="sync-not-synced">
              <p className="mcp-note">{t("settings.sync.readOnly.notSynced", { count: vault.notSynced.length })}</p>
              <ul className="sync-files">{vault.notSynced.map((path) => <li key={path}>{path}</li>)}</ul>
            </div>
          ) : null}
        </section>
      ) : null}

      {ready && heldBack && !noAccess ? (
        <section className="mcp-section" data-testid="sync-kept-here">
          <p className="mcp-note">{t("settings.sync.heldBack.kept", { count: heldBack.files.length })}</p>
          <button type="button" className="button-secondary" data-testid="sync-kept-here-review" onClick={() => setReviewHeld(true)}>
            {t("settings.sync.heldBack.review")}
          </button>
        </section>
      ) : null}
      {reviewHeld && heldBack ? <HeldBackPrompt heldBack={heldBack} onDone={() => setReviewHeld(false)} /> : null}

      {ready && openingShared ? (
        <section className="mcp-section" data-testid="sync-opening-shared">
          {vault?.state === "error" && vault.error === "folder_not_writable" ? (
            <p className="mcp-note" role="alert" data-testid="sync-opening-not-writable">{t("settings.sync.share.openingNotWritable", { folder: vault.folder ?? "" })}</p>
          ) : (
            <p className="mcp-note">{t(vault?.state === "error" ? "settings.sync.share.openingFailed" : "settings.sync.share.opening")}</p>
          )}
          {vault?.state === "error" ? (
            <button type="button" className="button-primary" data-testid="sync-opening-retry" disabled={open.busy} onClick={() => void open.resumeShared()}>
              {t("settings.sync.retry")}
            </button>
          ) : null}
          {vault?.state === "error" && vault.error === "folder_not_writable" ? (
            <button type="button" className="button-secondary" data-testid="sync-opening-choose-folder" disabled={open.busy} onClick={() => void open.chooseSharedFolder()}>
              {t("settings.sync.share.chooseAnotherFolder")}
            </button>
          ) : null}
        </section>
      ) : null}
      {ready && !openingShared ? (
        <>
          {notConnected ? <p className="mcp-note" data-testid="sync-shared-not-connected">{t("settings.sync.share.notConnected")}</p> : null}
          {/* Also after access is lost: the folder stays bound until Turn off, so Upload or another vault
              would be refused. Link again (focusVaultId) opens the preview here. */}
          <SyncVaultSetup focusVaultId={focusVaultId} linked={linked && !focusVaultId} {...(details ? { name: details.name } : {})} />
        </>
      ) : null}

      {details && canRename ? (
        <SyncVaultName name={state.vaultName} folder={details.folder} readOnly={vault?.role === "read"} onRenamed={details.onRenamed} />
      ) : null}
      {details && linked && !noAccess && details.path && vaultRailBridge() ? (
        <section className="mcp-section sync-rows">
          <div className="sync-row" data-testid="vault-settings-folder">
            <span>
              {t("settings.sync.vaultSettings.folder")}
              <span className="sync-row-note sync-path">{details.path}</span>
            </span>
            <button type="button" className="button-secondary" data-testid="vault-settings-show-folder" onClick={() => void showFolder(details.path)}>
              {t("settings.sync.vaultSettings.show")}
            </button>
          </div>
          {showFailed ? <p className="mcp-error" role="alert">{t("settings.sync.error")}</p> : null}
        </section>
      ) : null}

      {ready || details ? <SyncNeedsLook {...(details ? { conflicts: details.conflicts, onConflicts: details.onConflicts } : {})} /> : null}

      {details && linked && !(noAccess && ready) ? (
        <section className="mcp-section">
          <button type="button" className="button-secondary" data-testid="sync-vault-turn-off" onClick={() => setConfirming(true)}>
            {t("settings.sync.vaultSettings.stop")}
          </button>
        </section>
      ) : null}
      {confirming && details ? (
        <ConfirmDialog
          heading={t("settings.sync.vaultSettings.stopTitle", { name: details.name })}
          body={t("settings.sync.vaultSettings.stopText", { name: details.name })}
          confirmLabel={t("settings.sync.vaultSettings.stopConfirm")}
          testId="sync-turn-off-confirm"
          onCancel={() => setConfirming(false)}
          onConfirm={() => void turnOff()}
        />
      ) : null}
    </>
  );
}
