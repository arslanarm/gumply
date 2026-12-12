/**
 * Account (plan/sync-ux): everything that affects you on all your devices and vaults. Sign-in,
 * first-device setup with the one-time recovery words, invitations to you, and your devices. What
 * affects only the open vault is in VaultSettings; the browser app still shows both in this dialog.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import QRCode from "qrcode";
import {
  isAccountSyncState,
  syncBridge,
  syncCommand,
  type SyncDevice,
  type SyncMember,
  type SyncRecovery,
  type SyncSetupResult,
  type SyncState,
} from "../lib/sync-bridge.js";
import { useLanguage, useT } from "../i18n/index.js";
import { isLinuxRuntime, syncErrorKey } from "../lib/sync-vault-flow.js";
import { syncDialogActions } from "../lib/sync-status-flow.js";
import { syncKeychainGuideUrl } from "../lib/user-guide.js";
import { Icon } from "./Icon.js";
import { useModal } from "../lib/modal.js";
import { SyncAvatar } from "./SyncAccountButton.js";
import { RemoveDeviceDialog } from "./RemoveDeviceDialog.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { SyncYourVaults } from "./SyncYourVaults.js";
import { SyncInvites } from "./SyncInvites.js";
import { SyncVaultPane } from "./SyncVaultPane.js";
import { useOpenVault } from "../lib/use-open-vault.js";
import { useEscape } from "../lib/use-escape.js";

/** null in the browser and in non-dev desktop runs (no bridge). */
export function useDesktopSync(desktop: boolean): [SyncState | null, (state: SyncState) => void, () => void] {
  const [state, replace] = useState<SyncState | null>(null);
  // Account events carry neither of these: the email stays with its account, the name with the open folder.
  const setState = useCallback((next: SyncState) => {
    replace((before) => {
      const email = next.accountId && before?.accountId === next.accountId ? before.email : undefined;
      return { ...(email ? { email } : {}), ...(before?.vaultName ? { vaultName: before.vaultName } : {}), ...next };
    });
  }, []);
  // The whole answer, so a name or an email that is gone goes away.
  const refresh = useCallback(() => {
    syncCommand<SyncState>("sync.state").then(replace, () => undefined);
  }, []);
  const known = useRef<string | undefined>(undefined);
  known.current = state?.vaultId;
  useEffect(() => {
    if (!desktop) return;
    const bridge = syncBridge();
    if (!bridge) return;
    let live = true;
    const off = bridge.onState((next) => {
      // Link/vault/invite events share the channel; only account state is ours.
      if (!live) return;
      if (isAccountSyncState(next)) setState(next);
      if (next.kind !== "vault") return;
      // Turned off: the vault's id and name no longer count.
      if (next.state === "off") refresh();
      // Turned on or linked since the window opened: read its id and name (and then look for the email).
      else if (next.state === "idle" && next.vaultId !== known.current) refresh();
      else if (next.vaultName !== undefined) {
        const { vaultName } = next;
        replace((before) => {
          if (!before) return before;
          const { vaultName: _old, ...rest } = before;
          return vaultName === null ? rest : { ...rest, vaultName };
        });
      }
    });
    syncCommand<SyncState>("sync.state").then(
      (next) => {
        if (live) replace(next);
      },
      () => undefined,
    );
    return () => {
      live = false;
      off();
    };
  }, [desktop, setState, refresh]);
  // The sign-in has no email in it; the open vault's member list does, and the desktop remembers it.
  const asked = useRef<string | null>(null);
  const { phase, accountId, vaultId, email } = state ?? {};
  useEffect(() => {
    if (phase !== "ready" || !accountId || !vaultId || email || asked.current === vaultId) return;
    asked.current = vaultId;
    void syncCommand<SyncMember[] | null>("sync.members.list", { vaultId }).then((members) => {
      if (Array.isArray(members) && members.some((member) => member.accountId === accountId && member.email)) refresh();
    }, () => undefined);
  }, [phase, accountId, vaultId, email, refresh]);
  return [state, setState, refresh];
}

/** The browser app has one dialog for both, so its vault half goes here (its own layout is a later step). */
function BrowserVault({ state, onClose }: { state: SyncState; onClose: () => void }) {
  return <SyncVaultPane state={state} open={useOpenVault(state)} onTurnedOff={onClose} />;
}

export function SyncDialog({
  state,
  onChange,
  onClose,
  onAddDevice,
  focusInviteId,
  onInvites,
  deviceRemoved = false,
  withVault = false,
}: {
  state: SyncState;
  onChange: (state: SyncState) => void;
  onClose: () => void;
  /** U8 toast Open: the invitation to select in Invitations. */
  focusInviteId?: string | null;
  /** C5: opens the shared DeviceLinkDialog for the new-device flow. */
  onAddDevice?: () => void;
  onInvites?: (count: number) => void;
  deviceRemoved?: boolean;
  /** The browser app: show the open vault here too. */
  withVault?: boolean;
}) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  useModal(modalRef);
  const t = useT();
  const language = useLanguage();
  const id = useId();
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ code?: string; text: string } | null>(null);
  const [recovery, setRecovery] = useState<SyncRecovery | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [confirmWords, setConfirmWords] = useState<string[]>(["", ""]);
  // #4zy8whbt: the recovery key as typed, only until it is used; main checks it and never sends it back.
  const [phrase, setPhrase] = useState("");
  const [devices, setDevices] = useState<SyncDevice[] | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const actions = syncDialogActions(state.phase);

  /** The device that "Remove…" asks about. */
  const [asking, setAsking] = useState<SyncDevice | null>(null);
  /** #4zy8whbt: "New recovery key…" asks first, then shows the new words until they are checked. */
  const [askingNewKey, setAskingNewKey] = useState(false);
  const [renewing, setRenewing] = useState(false);
  const [renewed, setRenewed] = useState(false);
  const renewingRef = useRef(false);
  renewingRef.current = renewing;
  // Closing Account while new words are on screen forgets them; the old key stays.
  useEffect(() => () => {
    if (renewingRef.current) void syncCommand("sync.recovery.cancel").catch(() => undefined);
  }, []);

  useEffect(() => {
    closeRef.current?.focus();
  }, [onClose]);
  // #be89aezf: from the first paint (a Cmd+K command opens dialogs inside a requestAnimationFrame).
  // While "Remove this device?" is open, Escape answers that question only.
  useEscape(onClose, { enabled: !asking && !askingNewKey });

  const loadDevices = useCallback(() => {
    syncCommand<SyncDevice[]>("sync.listDevices").then(
      (list) => setDevices(list),
      () => setDevices(null),
    );
  }, []);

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
      // Another device set up the account meanwhile: show how to add this one instead.
      if (code === "needs_recovery") syncCommand<SyncState>("sync.state").then(onChange, () => undefined);
    } finally {
      setBusy(false);
    }
  };

  const recover = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await syncCommand<SyncState>("sync.recover", { phrase });
      setPhrase("");
      onChange(next);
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

  const showNewKey = async () => {
    setAskingNewKey(false);
    setBusy(true);
    setError(null);
    setRenewed(false);
    try {
      setRecovery(await syncCommand<SyncRecovery>("sync.recovery.new"));
      setConfirmWords(["", ""]);
      setRenewing(true);
    } catch (failure) {
      const code = (failure as { code?: string }).code;
      setError({ code, text: t(syncErrorKey(code, { linux: isLinuxRuntime() })) });
    } finally {
      setBusy(false);
    }
  };

  const confirmNewKey = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await syncCommand<SyncState>("sync.recovery.confirm", { words: confirmWords });
      setRecovery(null);
      setRenewing(false);
      setRenewed(true);
      onChange(next);
    } catch (failure) {
      const code = (failure as { code?: string }).code;
      setError({ code, text: t(code === "recovery_mismatch" ? "settings.sync.recovery.mismatch" : syncErrorKey(code, { linux: isLinuxRuntime() })) });
    } finally {
      setBusy(false);
    }
  };

  const cancelNewKey = () => {
    setRecovery(null);
    setRenewing(false);
    setError(null);
    void syncCommand("sync.recovery.cancel").catch(() => undefined);
  };

  const revoke = async (deviceId: string) => {
    setAsking(null);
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

  /** The 12 words, their QR code and the two-word check: for first setup and for a new key. */
  const wordsBlock = (instruction: string, onConfirm: () => void, extra?: ReactNode) => recovery ? (
    <>
      <h3>{t("settings.sync.recovery.title")}</h3>
      <p className="mcp-note sync-recovery-warning">{t("settings.sync.recovery.warning")}</p>
      <p className="mcp-note">{instruction}</p>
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
      <div className="sync-actions">
        <button type="button" className="button-primary" data-testid="sync-confirm" disabled={busy} onClick={onConfirm}>
          {t("settings.sync.recovery.confirm")}
        </button>
        {extra}
      </div>
    </>
  ) : null;

  const first = recovery?.confirmIndices[0] ?? 1;
  const second = recovery?.confirmIndices[1] ?? 2;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="modal mcp-dialog sync-dialog" role="dialog" ref={modalRef} aria-modal="true" aria-labelledby={`${id}-title`} data-testid="sync-dialog">
        <div className="mcp-dialog-head">
          <h2 id={`${id}-title`}>{t(withVault ? "settings.sync.title" : "settings.sync.account")}</h2>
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
          <section className="mcp-section">
            <div className="sync-identity">
              <SyncAvatar state={state} />
              <span data-testid="sync-account">
                {state.email ?? t("settings.sync.account")}
                {state.deviceName ? <span className="sync-identity-device"> · {state.deviceName}</span> : null}
              </span>
              {actions.signOut ? (
                <button
                  type="button"
                  className="button-secondary"
                  data-testid="sync-sign-out"
                  disabled={busy}
                  onClick={() => void run(() => syncCommand<SyncState>("sync.signOut"))}
                >
                  {t("settings.sync.signOut")}
                </button>
              ) : null}
            </div>
            <p className="mcp-note">{t("settings.sync.accountScope")}</p>
          </section>
        ) : null}

        {deviceRemoved && state.phase === "ready" ? (
          <p className="mcp-note" role="status" data-testid="sync-device-removed">{t("settings.sync.status.deviceRemoved")}</p>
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
          <section className="mcp-section" data-testid="sync-recover">
            <p className="mcp-note">{t("settings.sync.needsRecovery")}</p>
            <label className="sync-recover-field">
              <span>{t("settings.sync.recover.label")}</span>
              <textarea
                value={phrase}
                rows={3}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                data-testid="sync-recover-input"
                onChange={(event) => setPhrase(event.currentTarget.value)}
              />
            </label>
            <p className="mcp-note">{t("settings.sync.recover.hint")}</p>
            <div className="sync-actions">
              <button
                type="button"
                className="button-primary"
                data-testid="sync-recover-use"
                disabled={busy || phrase.trim() === ""}
                onClick={() => void recover()}
              >
                {busy ? t("settings.sync.recover.checking") : t("settings.sync.recover.use")}
              </button>
              {onAddDevice ? (
                <button type="button" className="button-secondary" data-testid="sync-add-device-approve" onClick={onAddDevice}>
                  {t("settings.sync.devices.add")}
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        {state.phase === "awaiting-recovery-confirm" ? (
          <section className="mcp-section sync-recovery" data-testid="sync-recovery">
            {recovery ? (
              <>
                {wordsBlock(t("settings.sync.recovery.instruction"), () => void confirm())}
              </>
            ) : (
              <button type="button" className="button-primary" data-testid="sync-show-words" disabled={busy} onClick={() => void startSetup()}>
                {t("settings.sync.recovery.title")}
              </button>
            )}
          </section>
        ) : null}

        {withVault ? <BrowserVault state={state} onClose={onClose} /> : null}

        {state.phase === "ready" ? (
          <>
            {withVault ? null : <SyncInvites focusInviteId={focusInviteId} onInvites={onInvites} />}
            {withVault ? null : <SyncYourVaults />}
            <section className="mcp-section sync-rows">
              <h3>{t("settings.sync.devices.title")}</h3>
              {devices === null ? <p className="mcp-note">{t("settings.sync.devices.empty")}</p> : null}
              {[...(devices ?? [])].sort((a, b) => Number(b.current) - Number(a.current)).map((device) => {
                const added = new Date(device.createdAt);
                return (
                  <div key={device.id} className="sync-row" data-testid={`sync-device-${device.id}`}>
                    <span>
                      {device.name}
                      <span className="sync-row-note">
                        {device.current
                          ? t("settings.sync.devices.thisDevice")
                          : Number.isNaN(added.getTime()) ? "" : t("settings.sync.devices.added", { date: added.toLocaleDateString(language, { day: "numeric", month: "long" }) })}
                      </span>
                    </span>
                    {device.current ? null : (
                      <button
                        type="button"
                        className="button-secondary"
                        data-testid={`sync-revoke-${device.id}`}
                        disabled={revoking !== null}
                        onClick={() => setAsking(device)}
                      >
                        {revoking === device.id ? t("settings.sync.devices.revoking") : t("settings.sync.devices.revoke")}
                      </button>
                    )}
                  </div>
                );
              })}
              {onAddDevice ? (
                <button type="button" className="button-secondary sync-rows-end" data-testid="sync-add-device" onClick={onAddDevice}>
                  {t("settings.sync.devices.add")}
                </button>
              ) : null}
            </section>
            {withVault ? null : (
              <section className="mcp-section sync-recovery" data-testid="sync-new-recovery">
                {renewing ? (
                  <>
                    {wordsBlock(t("settings.sync.newRecovery.instruction"), () => void confirmNewKey(), (
                      <button type="button" className="button-secondary" data-testid="sync-new-recovery-cancel" disabled={busy} onClick={cancelNewKey}>
                        {t("settings.sync.newRecovery.cancel")}
                      </button>
                    ))}
                  </>
                ) : (
                  <>
                    <h3>{t("settings.sync.newRecovery.title")}</h3>
                    {renewed ? (
                      <p className="mcp-note" role="status" data-testid="sync-new-recovery-done">{t("settings.sync.newRecovery.done")}</p>
                    ) : (
                      <p className="mcp-note">{t("settings.sync.newRecovery.note")}</p>
                    )}
                    <button type="button" className="button-secondary" data-testid="sync-new-recovery-start" disabled={busy} onClick={() => setAskingNewKey(true)}>
                      {t("settings.sync.newRecovery.button")}
                    </button>
                  </>
                )}
              </section>
            )}
          </>
        ) : null}
      </div>
      {asking ? (
        <RemoveDeviceDialog name={asking.name} onCancel={() => setAsking(null)} onConfirm={() => void revoke(asking.id)} />
      ) : null}
      {askingNewKey ? (
        <ConfirmDialog
          heading={t("settings.sync.newRecovery.askTitle")}
          body={t("settings.sync.newRecovery.askText")}
          confirmLabel={t("settings.sync.newRecovery.askConfirm")}
          testId="sync-new-recovery-ask"
          onCancel={() => setAskingNewKey(false)}
          onConfirm={() => void showNewKey()}
        />
      ) : null}
    </div>
  );
}
