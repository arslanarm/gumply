/** The account, at the bottom of the sidebar: who is signed in, and a mark when the account needs you. */
import { useT } from "../i18n/index.js";
import type { SyncState } from "../lib/sync-bridge.js";
import { accountMark } from "../lib/sync-status-flow.js";

export function SyncAvatar({ state, badge }: { state: SyncState; badge?: string }) {
  const name = state.phase === "signed-out" ? "" : state.email ?? state.deviceName ?? "";
  return (
    <span className={`sync-avatar${state.phase === "signed-out" ? " is-empty" : ""}`} aria-hidden="true">
      {Array.from(name)[0]?.toUpperCase() ?? ""}
      {badge !== undefined ? <span className="sync-avatar-badge" data-testid="sync-avatar-badge">{badge}</span> : null}
    </span>
  );
}

export function SyncAccountButton({ state, deviceRemoved, invites, onOpen }: { state: SyncState; deviceRemoved: boolean; invites: number; onOpen: () => void }) {
  const t = useT();
  const mark = accountMark(state, { deviceRemoved, invites });
  const who = state.email ?? t("settings.sync.account");
  const label =
    mark === "signed-out"
      ? t("settings.sync.signIn")
      : mark === "sign-in-again"
        ? t("settings.sync.avatar.signInAgain")
        : mark === "device-removed"
          ? t("settings.sync.avatar.deviceRemoved")
          : mark === "finish-setup"
            ? t("settings.sync.vaultSettings.finishSetup")
            : who;
  const urgent = mark === "sign-in-again" || mark === "device-removed" || mark === "finish-setup";
  return (
    <button type="button" className={`sync-account-button${urgent ? " is-urgent" : ""}${mark === "signed-out" ? " is-signed-out" : ""}`} data-testid="sync-avatar" data-mark={mark ?? "none"} onClick={onOpen}>
      <SyncAvatar state={state} {...(urgent ? { badge: "!" } : mark === "invites" ? { badge: "" } : {})} />
      <span className="sync-account-text">
        <span className="sync-account-label">{label}</span>
        {mark === "invites" ? <span className="sync-row-note">{t("settings.sync.avatar.invites", { count: invites })}</span> : null}
      </span>
    </button>
  );
}
