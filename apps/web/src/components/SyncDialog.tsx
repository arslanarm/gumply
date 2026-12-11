/**
 * Settings → Sync (C3, dev flag until phase 4): sign in, first-device setup,
 * the one-time recovery words with a QR code and two-word confirmation, and
 * Settings → Devices (list + revoke). The desktop controller exposes this over
 * `/api/desktop/sync`; the browser build answers 404 and the dialog is hidden.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import QRCode from "qrcode";
import {
  isAccountSyncState,
  syncBridge,
  syncCommand,
  type HeldBack,
  type SyncDevice,
  type SyncVaultState,
  type SyncRecovery,
  type SyncSetupResult,
  type SyncState,
  type SyncEvent,
} from "../lib/sync-bridge.js";
import { useLanguage, useT } from "../i18n/index.js";
import { isLinuxRuntime, syncErrorKey } from "../lib/sync-vault-flow.js";
import { FOLDER_REPLACED, SHARED_NOT_CONNECTED, statusLabel, syncDialogActions } from "../lib/sync-status-flow.js";
import { syncKeychainGuideUrl } from "../lib/user-guide.js";
import { Icon } from "./Icon.js";
import { useModal } from "../lib/modal.js";
import { SyncVaultSetup } from "./SyncVaultSetup.js";
import { SyncShare } from "./SyncShare.js";
import { HeldBackPrompt } from "./SyncHeldBack.js";
import { useEscape } from "../lib/use-escape.js";

/** null in the browser and in non-dev desktop runs (no bridge). */
export function useDesktopSync(desktop: boolean): [SyncState | null, (state: SyncState) => void, () => void] {
  const [state, setState] = useState<SyncState | null>(null);
  const refresh = useCallback(() => {
    syncCommand<SyncState>("sync.state").then(setState, () => undefined);
  }, []);
  useEffect(() => {
    if (!desktop) return;
    const bridge = syncBridge();
    if (!bridge) return;
    let live = true;
    const off = bridge.onState((next) => {
      // Link/vault/invite events share the channel; only account state is ours.
      if (live && isAccountSyncState(next)) setState(next);
    });
    syncCommand<SyncState>("sync.state").then(
      (next) => {
        if (live) setState(next);
      },
      () => undefined,
    );
    return () => {
      live = false;
      off();
    };
  }, [desktop]);
  return [state, setState, refresh];
}

export function SyncDialog({
  state,
  onChange,
  onClose,
  onAddDevice,
  focusInviteId,
}: {
  state: SyncState;
  onChange: (state: SyncState) => void;
  onClose: () => void;
  /** U8 toast Open: the invitation to select in Invitations. */
  focusInviteId?: string | null;
  /** C5: opens the shared DeviceLinkDialog for the new-device flow. */
  onAddDevice?: () => void;
}) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  useModal(modalRef);
  const t = useT();
  const language = useLanguage();
  const id = useId();
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [focusVaultId, setFocusVaultId] = useState<string | null>(null);
  /** #tcue7arx: the open vault is a newly accepted shared one that isn't linked yet. */
  const [openingShared, setOpeningShared] = useState(false);
  /** The open folder was made for a shared vault, but is no longer the one that was recorded. */
  const [notConnected, setNotConnected] = useState(false);
  const [vault, setVault] = useState<SyncVaultState | null>(null);
  /** #v6nns3e8: kept when an event between two rounds says nothing about it. */
  const [heldBack, setHeldBack] = useState<HeldBack | null>(null);
  const [reviewHeld, setReviewHeld] = useState(false);
  const [error, setError] = useState<{ code?: string; text: string } | null>(null);
  const [recovery, setRecovery] = useState<SyncRecovery | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [confirmWords, setConfirmWords] = useState<string[]>(["", ""]);
  const [devices, setDevices] = useState<SyncDevice[] | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const boundVaultId = vault?.state === "off" ? undefined : vault?.vaultId ?? state.vaultId;
  const noAccess = vault?.state === "removed" || vault?.state === "left";
  const actions = syncDialogActions(state.phase);

  useEffect(() => {
    closeRef.current?.focus();
  }, [onClose]);
  // #be89aezf: from the first paint (a Cmd+K command opens dialogs inside a requestAnimationFrame).
  useEscape(onClose);

  const loadDevices = useCallback(() => {
    syncCommand<SyncDevice[]>("sync.listDevices").then(
      (list) => setDevices(list),
      () => setDevices(null),
    );
  }, []);

  useEffect(() => {
    // The current binding may already be removed/read-only before this dialog
    // opens; sync.state carries it, then live vault events keep it fresh.
    void syncCommand<{ vaultId?: unknown; state?: unknown; role?: unknown; error?: unknown; notSynced?: unknown; heldBack?: HeldBack; openingShared?: unknown; sharedNotConnected?: unknown }>("sync.state").then((current) => {
      setOpeningShared(current?.openingShared === true);
      setNotConnected(current?.sharedNotConnected === true);
      if (!current || typeof current.vaultId !== "string" || typeof current.state !== "string") return;
      setHeldBack(current.heldBack ?? null);
      setVault({
        kind: "vault",
        vaultId: current.vaultId,
        state: current.state as SyncVaultState["state"],
        ...(current.error === FOLDER_REPLACED ? { error: FOLDER_REPLACED } : {}),
        ...(current.role === "owner" || current.role === "edit" || current.role === "read" ? { role: current.role } : {}),
        ...(Array.isArray(current.notSynced) ? { notSynced: current.notSynced.filter((path): path is string => typeof path === "string") } : {}),
      });
    }, () => undefined);
    const bridge = syncBridge();
    if (!bridge) return;
    return bridge.onState((next) => {
      if (next && typeof next === "object" && (next as { kind?: string }).kind === "vault") {
        const event = next as SyncVaultState;
        if (event.error === SHARED_NOT_CONNECTED) {
          setNotConnected(true);
          setOpeningShared(false);
          setVault(null);
          return;
        }
        setVault(event);
        if (event.state === "idle") {
          setHeldBack(event.heldBack ?? null);
          setOpeningShared(false);
          setNotConnected(false);
          // Linked again: back from the preview to the linked view.
          setFocusVaultId((focused) => (focused === event.vaultId ? null : focused));
        }
      }
    });
  }, []);

  const resumeShared = async () => {
    setBusy(true);
    try {
      await syncCommand("sync.shared.resume");
      setOpeningShared(false);
    } catch {
      // The vault's error event keeps the section and its button.
    } finally {
      setBusy(false);
    }
  };

  const turnOff = async () => {
    await syncCommand("sync.vault.turnOff").catch(() => undefined);
    setVault(null);
    onClose();
  };

  useEffect(() => {
    if (state.phase === "ready") loadDevices();
  }, [state.phase, loadDevices]);

  useEffect(() => {
    // The banner belongs to the phase/account it was raised in; a moved-on
    // state (for example a sign-in that succeeded) must not keep a stale error.
    setError(null);
  }, [state.phase, state.accountId]);

  useEffect(() => {
    if (state.phase !== "unreachable") return;
    // Recover without a restart: poll after the backoff, and retry at once
    // when the network comes back.
    const timer = setInterval(() => { syncCommand<SyncState>("sync.state").then(onChange, () => undefined); }, 15_000);
    const online = () => { syncCommand<SyncState>("sync.retry").then(onChange, () => undefined); };
    window.addEventListener("online", online);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", online);
    };
  }, [state.phase, onChange]);

  useEffect(() => {
    if (!recovery) {
      setQr(null);
      return;
    }
    let live = true;
    QRCode.toDataURL(recovery.words.join(" "), { margin: 1, width: 220 }).then(
      (url) => {
        if (live) setQr(url);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [recovery]);

  const run = async (work: () => Promise<SyncState>) => {
    setBusy(true);
    setError(null);
    try {
      onChange(await work());
    } catch (failure) {
      const code = (failure as { code?: string }).code;
      setError({ code, text: t(syncErrorKey(code, { linux: isLinuxRuntime() })) });
    } finally {
      setBusy(false);
    }
  };

  const startSetup = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await syncCommand<SyncSetupResult>("sync.setup");
      onChange(result.state);
      if (result.recovery) {
        setRecovery(result.recovery);
        setConfirmWords(["", ""]);
      }
    } catch (failure) {
      const code = (failure as { code?: string }).code;
      setError({ code, text: t(syncErrorKey(code, { linux: isLinuxRuntime() })) });
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await syncCommand<SyncState>("sync.confirmWords", { words: confirmWords });
      setRecovery(null);
      onChange(next);
    } catch {
      setError({ text: t("settings.sync.recovery.mismatch") });
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (deviceId: string) => {
    setRevoking(deviceId);
    setError(null);
    try {
      await syncCommand("sync.revokeDevice", { deviceId });
      loadDevices();
    } catch {
      setError({ text: t("settings.sync.error") });
    } finally {
      setRevoking(null);
    }
  };

  const first = recovery?.confirmIndices[0] ?? 1;
  const second = recovery?.confirmIndices[1] ?? 2;

  return (
    <>
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="modal mcp-dialog sync-dialog" role="dialog" ref={modalRef} aria-modal="true" aria-labelledby={`${id}-title`} data-testid="sync-dialog">
        <div className="mcp-dialog-head">
          <h2 id={`${id}-title`}>{t("settings.sync.title")}</h2>
          <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose} ref={closeRef}>
            <Icon name="x" size={16} />
          </button>
        </div>
        {error ? (
          <p className="mcp-error" role="alert" data-testid="sync-error">
            {error.text}
            {error.code === "storage_unavailable" ? (
              <>
                {" "}
                <a href={syncKeychainGuideUrl(language)} target="_blank" rel="noreferrer">
                  {t("settings.sync.learnMore")}
                </a>
              </>
            ) : null}
          </p>
        ) : null}

        {state.phase === "signed-out" ? (
          <section className="mcp-section">
            <p className="mcp-note">{t("settings.sync.signedOut")}</p>
            {state.reason ? <p className="mcp-note" data-testid="sync-signed-out-reason">{t("settings.sync.signedOutReason")}</p> : null}
            <button
              type="button"
              className="button-primary"
              data-testid="sync-sign-in"
              disabled={busy}
              onClick={() => void run(() => syncCommand<SyncState>("sync.signIn"))}
            >
              {busy ? t("settings.sync.signingIn") : t("settings.sync.signIn")}
            </button>
          </section>
        ) : null}

        {state.phase !== "signed-out" ? (
          <p className="mcp-note" data-testid="sync-account">
            {t("settings.sync.account")}: {state.accountId}
            {state.deviceName ? ` · ${state.deviceName}` : ""}
          </p>
        ) : null}

        {actions.setUp ? (
          <section className="mcp-section">
            <p className="mcp-note">{t("settings.sync.needsSetup")}</p>
            <button
              type="button"
              className="button-primary"
              data-testid="sync-setup"
              disabled={busy}
              onClick={() => void startSetup()}
            >
              {busy ? t("settings.sync.settingUp") : t("settings.sync.setUp")}
            </button>
            {onAddDevice ? (
              <button type="button" className="button-secondary" data-testid="sync-add-device-approve" onClick={onAddDevice}>
                {t("settings.sync.devices.add")}
              </button>
            ) : null}
          </section>
        ) : null}

        {actions.unreachable ? (
          <section className="mcp-section" data-testid="sync-unreachable">
            <p className="mcp-note">{t("settings.sync.unreachable")}</p>
            <button
              type="button"
              className="button-secondary"
              data-testid="sync-retry"
              disabled={busy}
              onClick={() => void run(() => syncCommand<SyncState>("sync.retry"))}
            >
              {busy ? t("settings.sync.retrying") : t("settings.sync.retry")}
            </button>
          </section>
        ) : null}

        {state.phase === "renew" ? (
          <section className="mcp-section" data-testid="sync-renew">
            <p className="mcp-note">{t("settings.sync.renew")}</p>
            <button
              type="button"
              className="button-primary"
              data-testid="sync-sign-in-again"
              disabled={busy}
              onClick={() => void run(() => syncCommand<SyncState>("sync.signIn"))}
            >
              {busy ? t("settings.sync.signingIn") : t("settings.sync.signInAgain")}
            </button>
          </section>
        ) : null}

        {state.phase === "needs-recovery" ? (
          <section className="mcp-section">
            <p className="mcp-note">{t("settings.sync.needsRecovery")}</p>
            {onAddDevice ? (
              <button type="button" className="button-secondary" data-testid="sync-add-device-approve" onClick={onAddDevice}>
                {t("settings.sync.devices.add")}
              </button>
            ) : null}
          </section>
        ) : null}

        {state.phase === "awaiting-recovery-confirm" ? (
          <section className="mcp-section sync-recovery" data-testid="sync-recovery">
            {recovery ? (
              <>
                <h3>{t("settings.sync.recovery.title")}</h3>
                <p className="mcp-note sync-recovery-warning">{t("settings.sync.recovery.warning")}</p>
                <p className="mcp-note">{t("settings.sync.recovery.instruction")}</p>
                <ol className="sync-words">
                  {recovery.words.map((word, index) => (
                    <li key={index} data-testid={`sync-word-${index}`}>
                      <span className="sync-word-index">{index + 1}</span>
                      {word}
                    </li>
                  ))}
                </ol>
                {qr ? <img className="sync-qr" src={qr} alt={t("settings.sync.recovery.qrAlt")} data-testid="sync-qr" /> : null}
                <p className="mcp-note">{t("settings.sync.recovery.confirmHint", { a: first, b: second })}</p>
                <div className="sync-confirm-row">
                  <label>
                    #{first}
                    <input
                      value={confirmWords[0]}
                      data-testid="sync-confirm-0"
                      onChange={(event) => setConfirmWords([event.currentTarget.value, confirmWords[1] ?? ""])}
                    />
                  </label>
                  <label>
                    #{second}
                    <input
                      value={confirmWords[1]}
                      data-testid="sync-confirm-1"
                      onChange={(event) => setConfirmWords([confirmWords[0] ?? "", event.currentTarget.value])}
                    />
                  </label>
                </div>
                <button type="button" className="button-primary" data-testid="sync-confirm" disabled={busy} onClick={() => void confirm()}>
                  {t("settings.sync.recovery.confirm")}
                </button>
              </>
            ) : (
              <button type="button" className="button-primary" data-testid="sync-show-words" disabled={busy} onClick={() => void startSetup()}>
                {t("settings.sync.recovery.title")}
              </button>
            )}
          </section>
        ) : null}

        {boundVaultId && !openingShared ? (
          <section className="mcp-section" data-testid="sync-vault-linked">
            <p className="mcp-note" data-testid="sync-vault-state">{statusLabel({ ...vault, state: vault?.state ?? "pending", phase: state.phase }, t)}</p>
            {/* The removed banner below has its own Turn off. */}
            {noAccess && state.phase === "ready" ? null : (
              <button type="button" className="button-secondary" data-testid="sync-vault-turn-off" onClick={() => void turnOff()}>
                {t("settings.sync.removed.turnOff")}
              </button>
            )}
          </section>
        ) : null}

        {state.phase === "ready" ? (
          <>
            {vault && noAccess ? (
              <section className="mcp-section" data-testid="sync-removed">
                <p className="mcp-note">{t("settings.sync.removed.banner")}</p>
                <div className="sync-share-actions">
                  <button type="button" className="button-secondary" data-testid="sync-removed-turn-off" onClick={() => void turnOff()}>
                    {t("settings.sync.removed.turnOff")}
                  </button>
                  <button type="button" className="button-secondary" data-testid="sync-removed-link-again" onClick={() => { if (vault.vaultId) setFocusVaultId(vault.vaultId); }}>
                    {t("settings.sync.removed.linkAgain")}
                  </button>
                </div>
              </section>
            ) : null}
            {vault?.error === FOLDER_REPLACED && !focusVaultId ? (
              <section className="mcp-section" data-testid="sync-folder-replaced">
                <p className="mcp-note">{t("settings.sync.folderReplaced")}</p>
                <button type="button" className="button-primary" data-testid="sync-folder-link-again" onClick={() => { if (vault.vaultId) setFocusVaultId(vault.vaultId); }}>
                  {t("settings.sync.removed.linkAgain")}
                </button>
              </section>
            ) : null}
            {vault?.role === "read" ? (
              <section className="mcp-section" data-testid="sync-read-only">
                <p className="mcp-note">{t("settings.sync.readOnly.badge")}</p>
                {vault.notSynced?.length ? (
                  <div data-testid="sync-not-synced">
                    <p className="mcp-note">{t("settings.sync.readOnly.notSynced", { count: vault.notSynced.length })}</p>
                    <ul>{vault.notSynced.map((path) => <li key={path}>{path}</li>)}</ul>
                  </div>
                ) : null}
              </section>
            ) : null}
            {heldBack && vault?.role !== "read" && !noAccess ? (
              <section className="mcp-section" data-testid="sync-kept-here">
                <p className="mcp-note">{t("settings.sync.heldBack.kept", { count: heldBack.files.length })}</p>
                <button type="button" className="button-secondary" data-testid="sync-kept-here-review" onClick={() => setReviewHeld(true)}>
                  {t("settings.sync.heldBack.review")}
                </button>
              </section>
            ) : null}
            {openingShared ? (
              <section className="mcp-section" data-testid="sync-opening-shared">
                <p className="mcp-note">{t(vault?.state === "error" ? "settings.sync.share.openingFailed" : "settings.sync.share.opening")}</p>
                {vault?.state === "error" ? (
                  <button type="button" className="button-primary" data-testid="sync-opening-retry" disabled={busy} onClick={() => void resumeShared()}>
                    {t("settings.sync.retry")}
                  </button>
                ) : null}
              </section>
            ) : (
              <>
                {notConnected ? <p className="mcp-note" data-testid="sync-shared-not-connected">{t("settings.sync.share.notConnected")}</p> : null}
                {/* Also after access is lost: the folder stays bound until Turn off, so Upload or another vault
                    would be refused. Link again (focusVaultId) opens the preview here. */}
                <SyncVaultSetup focusVaultId={focusVaultId} linked={Boolean(boundVaultId) && !focusVaultId} />
              </>
            )}
            <SyncShare vaultId={state.vaultId} accountId={state.accountId} focusInviteId={focusInviteId} />
            <section className="mcp-section">
              <div className="sync-devices-head">
                <h3>{t("settings.sync.devices.title")}</h3>
                {onAddDevice ? (
                  <button type="button" className="button-secondary" data-testid="sync-add-device" onClick={onAddDevice}>
                    {t("settings.sync.devices.add")}
                  </button>
                ) : null}
              </div>
              {devices === null ? <p className="mcp-note">{t("settings.sync.devices.empty")}</p> : null}
              {devices?.map((device) => (
                <div key={device.id} className="sync-device-row" data-testid={`sync-device-${device.id}`}>
                  <span>
                    {device.name}
                    {device.current ? <span className="sync-device-tag"> · {t("settings.sync.devices.thisDevice")}</span> : null}
                  </span>
                  {device.current ? null : (
                    <button
                      type="button"
                      className="button-secondary"
                      data-testid={`sync-revoke-${device.id}`}
                      disabled={revoking !== null}
                      onClick={() => void revoke(device.id)}
                    >
                      {revoking === device.id ? t("settings.sync.devices.revoking") : t("settings.sync.devices.revoke")}
                    </button>
                  )}
                </div>
              ))}
            </section>
          </>
        ) : null}

        {actions.signOut ? (
          <section className="mcp-section">
            <button
              type="button"
              className="button-secondary"
              data-testid="sync-sign-out"
              disabled={busy}
              onClick={() => void run(() => syncCommand<SyncState>("sync.signOut"))}
            >
              {t("settings.sync.signOut")}
            </button>
          </section>
        ) : null}
      </div>
    </div>
    {reviewHeld && heldBack ? <HeldBackPrompt heldBack={heldBack} onDone={() => setReviewHeld(false)} /> : null}
    </>
  );
}
