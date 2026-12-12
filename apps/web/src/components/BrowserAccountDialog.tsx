/**
 * B8: sign in on the web, this browser as a sync device, "shared computer",
 * and "Forget this browser". The threat model is stated plainly here, as the
 * plan requires, and mirrored in the user guide.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n/index.js";
import { useModal } from "../lib/modal.js";
import { authConfig, isSignInConfigured } from "../lib/auth-config.js";
import { browserAuth, browserKeyStore, isSharedComputer, resetBrowserAuthSessionForTest, setSharedComputer } from "../lib/browser-auth-session.js";
import { BrowserDevice, type BrowserDeviceState, type LinkPublicState } from "../lib/browser-device.js";
import { deleteVaultStorage } from "../lib/opfs-vault-sink.js";
import { forgetVault, listVaults } from "../lib/vaults.js";
import { browserDeviceName } from "../lib/device-name.js";
import { clearStoredAuthConfig } from "../lib/auth-config.js";
import { setSyncOpen, workerCommand } from "../api/worker-transport.js";
import { createVault, setActiveVault } from "../lib/vaults.js";
import { Icon } from "./Icon.js";
import { RemoveDeviceDialog } from "./RemoveDeviceDialog.js";
import { useEscape } from "../lib/use-escape.js";
import { liveEditingOn, setLiveEditingOn } from "../lib/live-editing-setting.js";

interface AccountStatus {
  state: BrowserDeviceState;
  accountId?: string;
  deviceId?: string;
  deviceName?: string;
}

export interface BrowserAccountDialogProps {
  open: boolean;
  onClose: () => void;
}

export function BrowserAccountDialog({ open, onClose }: BrowserAccountDialogProps) {
  const t = useT();
  const modalRef = useRef<HTMLDivElement>(null);
  useModal(modalRef);
  const [shared, setShared] = useState(isSharedComputer());
  const [liveEditing, setLiveEditing] = useState(liveEditingOn());
  const [status, setStatus] = useState<AccountStatus>({ state: "signed_out" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [words, setWords] = useState<string[]>([]);
  const [indices, setIndices] = useState<number[]>([]);
  const [confirm, setConfirm] = useState(["", ""]);
  const [recoveryText, setRecoveryText] = useState("");
  const [link, setLink] = useState<LinkPublicState | null>(null);
  const [devices, setDevices] = useState<Array<{ id: string; name: string; current: boolean }>>([]);
  const [serverVaults, setServerVaults] = useState<Array<{ vaultId: string; readable: boolean; name?: string; deviceName?: string; createdAt?: string; fileCount?: number }>>([]);
  const [forgetting, setForgetting] = useState(false);
  const [deleteLocal, setDeleteLocal] = useState(false);

  const device = useMemo(
    () =>
      new BrowserDevice({
        auth: browserAuth(),
        keys: browserKeyStore(),
        deviceName: browserDeviceName(),
        baseUrl: () => authConfig().syncBaseUrl,
      }),
    [open, shared],
  );

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const next = await device.status();
      setStatus(next);
      if (next.state === "ready") {
        await workerCommand("sync.authChanged").catch(() => undefined);
        setDevices(await device.devices());
        setServerVaults((await workerCommand("sync.vault.list").catch(() => [])) as typeof serverVaults);
      } else {
        setDevices([]);
        setServerVaults([]);
      }
    } catch (cause) {
      setError(errorText(cause, t));
    }
  }, [device, t]);

  useEffect(() => {
    if (!open) return;
    void refresh();
  }, [open, refresh]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(errorText(cause, t));
    } finally {
      setBusy(false);
    }
  };

  const signIn = () => {
    setSharedComputer(shared);
    sessionStorage.setItem("gumply:open-account", "1");
    resetBrowserAuthSessionForTest();
    void browserAuth().signIn().catch((cause: unknown) => setError(errorText(cause, t)));
  };

  const setupFirstDevice = () =>
    run(async () => {
      const setup = await device.setupFirstDevice();
      setWords(setup.words);
      setIndices(setup.confirmIndices);
      setConfirm(["", ""]);
      if (setup.words.length === 0) await refresh();
    });

  const confirmWords = () =>
    run(async () => {
      await device.confirmRecovery(confirm);
      setWords([]);
      setIndices([]);
      setConfirm(["", ""]);
      await refresh();
    });

  const recover = () =>
    run(async () => {
      await device.recoverWithWords(recoveryText);
      setRecoveryText("");
      await refresh();
    });

  const addByDesktop = () =>
    run(async () => {
      setLink({ phase: "starting" });
      const result = await device.addWithDesktop((state) => setLink((current) => ({ ...current, ...state })));
      if (result.ok) await refresh();
    });

  const signOut = () =>
    run(async () => {
      if (shared) await device.revokeSelfBestEffort();
      await browserAuth().signOut();
      if (shared) {
        await browserKeyStore().clear();
      }
      setStatus({ state: "signed_out" });
      setDevices([]);
    });

  const forget = () =>
    run(async () => {
      await device.revokeSelfBestEffort();
      await browserAuth().signOut();
      await browserKeyStore().clear();
      clearStoredAuthConfig();
      if (deleteLocal) {
        for (const vault of listVaults()) {
          await deleteVaultStorage(vault.id);
          forgetVault(vault.id);
        }
      }
      setForgetting(false);
      setStatus({ state: "signed_out" });
      setDevices([]);
      if (deleteLocal) window.location.reload();
    });

  /** The device that "Remove…" asks about. */
  const [asking, setAsking] = useState<{ id: string; name: string } | null>(null);
  const revoke = (id: string) =>
    run(async () => {
      await device.revoke(id);
      setDevices(await device.devices());
    });

  // #f8xv89dz: Escape closes it, from the first paint (the shared hook, #be89aezf).
  useEscape(onClose, { enabled: open && !asking });

  if (!open) return null;

  const ready = status.state === "ready";
  const setup = status.state === "needs_setup" || status.state === "needs_recovery" || status.state === "device_removed";

  return (
    <div
      // #f8xv89dz: top-aligned, so the header (and Close) stays put when the device and vault
      // lists arrive after "ready" and the dialog grows.
      className="modal-backdrop account-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="modal mcp-dialog account-dialog" role="dialog" ref={modalRef} aria-modal="true" aria-labelledby="account-title" data-testid="browser-account">
        <div className="mcp-dialog-head">
          <h2 id="account-title">{t("browserAccount.title")}</h2>
          <button type="button" className="icon-button" aria-label={t("common.close")} data-testid="browser-account-close" onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </div>

        {error ? (
          <p className="mcp-error" role="alert" data-testid="browser-account-error">
            {error}
          </p>
        ) : null}

        {!isSignInConfigured() ? (
          <p className="mcp-note" data-testid="browser-account-unconfigured">
            {t("browserAccount.unconfigured")}
          </p>
        ) : null}

        {status.state === "signed_out" ? (
          <div data-testid="browser-account-signed-out">
            <p className="mcp-note">{t("browserAccount.signInBody")}</p>
            <label className="settings-check" data-testid="browser-account-shared-label">
              <input
                type="checkbox"
                checked={shared}
                data-testid="browser-account-shared"
                onChange={(event) => {
                  setShared(event.target.checked);
                  setSharedComputer(event.target.checked);
                  resetBrowserAuthSessionForTest();
                }}
              />
              <span>{t("browserAccount.sharedComputer")}</span>
            </label>
            <p className="mcp-note">{t("browserAccount.sharedHint")}</p>
            <div className="mcp-actions account-actions">
              <button type="button" className="button primary" data-testid="browser-account-sign-in" disabled={busy || !isSignInConfigured()} onClick={signIn}>
                {t("settings.sync.signIn")}
              </button>
            </div>
          </div>
        ) : null}

        {setup ? (
          <div data-testid="browser-account-setup">
            <p className="mcp-note" data-testid="browser-account-state">
              {t(status.state === "device_removed" ? "browserAccount.deviceRemoved" : "browserAccount.needsKeys")}
            </p>
            {words.length > 0 ? (
              <div data-testid="browser-account-recovery-words">
                <p className="mcp-note">{t("browserAccount.wordsHint")}</p>
                <ol className="recovery-words">
                  {words.map((word, index) => (
                    <li key={`${word}-${index}`}>{word}</li>
                  ))}
                </ol>
                <p className="mcp-note">{t("browserAccount.confirmHint", { a: indices[0] ?? 1, b: indices[1] ?? 2 })}</p>
                {[0, 1].map((slot) => (
                  <input
                    key={slot}
                    className="text-input"
                    data-testid={`browser-account-confirm-${slot}`}
                    value={confirm[slot] ?? ""}
                    onChange={(event) => setConfirm((current) => current.map((value, index) => (index === slot ? event.target.value : value)))}
                  />
                ))}
                <div className="mcp-actions account-actions">
                  <button type="button" className="button primary" data-testid="browser-account-confirm" disabled={busy} onClick={confirmWords}>
                    {t("browserAccount.confirm")}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="mcp-actions account-actions">
                  <button type="button" className="button primary" data-testid="browser-account-setup-first" disabled={busy} onClick={setupFirstDevice}>
                    {t("browserAccount.setupFirst")}
                  </button>
                  <button type="button" className="button" data-testid="browser-account-link" disabled={busy} onClick={addByDesktop}>
                    {t("browserAccount.addByDesktop")}
                  </button>
                </div>
                {link ? (
                  <p className="mcp-note" role="status" data-testid="browser-account-link-state">
                    {link.phase === "failed"
                      ? t("browserAccount.linkFailed")
                      : link.code
                        ? t("browserAccount.linkCode", { code: link.code })
                        : t("browserAccount.waiting")}
                  </p>
                ) : null}
                <p className="mcp-note">{t("browserAccount.recoveryHint")}</p>
                <textarea
                  className="text-input"
                  rows={3}
                  data-testid="browser-account-recovery-input"
                  value={recoveryText}
                  onChange={(event) => setRecoveryText(event.target.value)}
                />
                <div className="mcp-actions account-actions">
                  <button type="button" className="button" data-testid="browser-account-recover" disabled={busy || recoveryText.trim() === ""} onClick={recover}>
                    {t("browserAccount.recover")}
                  </button>
                </div>
              </>
            )}
          </div>
        ) : null}

        {ready ? (
          <div data-testid="browser-account-ready">
            <p className="mcp-note" data-testid="browser-account-device">
              {t("browserAccount.thisDevice", { name: status.deviceName ?? "Browser" })}
            </p>
            <label className="settings-check" data-testid="browser-account-live-label">
              <input
                type="checkbox"
                checked={liveEditing}
                data-testid="browser-account-live"
                onChange={(event) => {
                  setLiveEditing(event.target.checked);
                  setLiveEditingOn(event.target.checked);
                }}
              />
              <span>{t("browserAccount.liveEditing")}</span>
            </label>
            <p className="mcp-note">{t("browserAccount.liveEditingHint")}</p>
            {serverVaults.length > 0 ? (
              <>
                <p className="settings-section-title" data-testid="browser-account-server-vaults">
                  {t("browserAccount.serverVaults")}
                </p>
                <ul className="settings-list">
                  {serverVaults.map((vault) => (
                    <li key={vault.vaultId} className="settings-list-row" data-testid={`browser-account-server-${vault.vaultId}`}>
                      <span>
                        {vault.name ?? vault.deviceName ?? vault.vaultId}
                        {vault.fileCount !== undefined ? ` · ${vault.fileCount}` : ""}
                      </span>
                      <button
                        type="button"
                        className="settings-link"
                        data-testid={`browser-account-open-${vault.vaultId}`}
                        disabled={busy || !vault.readable}
                        onClick={() => {
                          const created = createVault(vault.name ? vault.name : vault.deviceName ? `${vault.deviceName} (browser)` : "Synced vault");
                          setActiveVault(created.id);
                          setSyncOpen(vault.vaultId);
                          window.location.assign("/");
                        }}
                      >
                        {t("browserAccount.openVault")}
                      </button>
                    </li>
                  ))}
                </ul>
                <p className="mcp-note">{t("browserAccount.syncedWhileOpen")}</p>
              </>
            ) : null}
            <p className="settings-section-title">{t("settings.sync.devices.title")}</p>
            <ul className="settings-list" data-testid="browser-account-devices">
              {devices.map((entry) => (
                <li key={entry.id} className="settings-list-row" data-testid={`browser-account-device-${entry.id}`}>
                  <span>
                    {entry.name}
                    {entry.current ? ` · ${t("settings.sync.devices.thisDevice")}` : ""}
                  </span>
                  {entry.current ? null : (
                    <button type="button" className="settings-link" data-testid={`browser-account-revoke-${entry.id}`} disabled={busy} onClick={() => setAsking({ id: entry.id, name: entry.name })}>
                      {t("settings.sync.devices.revoke")}
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <div className="mcp-actions account-actions">
              <button type="button" className="button" data-testid="browser-account-check-devices" disabled={busy} onClick={() => void run(async () => setStatus({ state: (await device.checkRemoved()) ? "device_removed" : "ready" }))}>
                {t("browserAccount.checkDevices")}
              </button>
              <button type="button" className="button" data-testid="browser-account-sign-out" disabled={busy} onClick={signOut}>
                {t("settings.sync.signOut")}
              </button>
              <button type="button" className="button button-danger" data-testid="browser-account-forget" disabled={busy} onClick={() => setForgetting(true)}>
                {t("browserAccount.forget")}
              </button>
            </div>
            {shared ? <p className="mcp-note">{t("browserAccount.signOutSharedHint")}</p> : null}
            {forgetting ? (
              <div className="modal" data-testid="browser-account-forget-confirm">
                <p>{t("browserAccount.forgetBody")}</p>
                <label className="settings-check">
                  <input type="checkbox" checked={deleteLocal} data-testid="browser-account-delete-local" onChange={(event) => setDeleteLocal(event.target.checked)} />
                  <span>{t("browserAccount.deleteLocal")}</span>
                </label>
                <div className="mcp-actions account-actions">
                  <button type="button" className="button button-danger" data-testid="browser-account-forget-yes" disabled={busy} onClick={forget}>
                    {t("browserAccount.forgetYes")}
                  </button>
                  <button type="button" className="button" data-testid="browser-account-forget-cancel" onClick={() => setForgetting(false)}>
                    {t("common.cancel")}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        <details className="settings-threat" data-testid="browser-account-threat">
          <summary>{t("browserAccount.threatTitle")}</summary>
          <p>{t("browserAccount.threatKey")}</p>
          <p>{t("browserAccount.threatProfile")}</p>
          <p>{t("browserAccount.threatFiles")}</p>
          <p>{t("browserAccount.threatOrigin")}</p>
        </details>
      </div>
      {asking ? (
        <RemoveDeviceDialog
          name={asking.name}
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            void revoke(asking.id);
          }}
        />
      ) : null}
    </div>
  );
}

function errorText(cause: unknown, t: ReturnType<typeof useT>): string {
  const code = typeof (cause as { code?: unknown })?.code === "string" ? (cause as { code: string }).code : "";
  if (code === "recovery_mismatch") return t("browserAccount.wordsMismatch");
  if (code === "no_recovery_key" || code === "needs_recovery") return t("browserAccount.noRecovery");
  return t("browserAccount.failed");
}
