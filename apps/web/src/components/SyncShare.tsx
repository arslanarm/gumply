/**
 * U8 (H2-lite): sharing in the Sync dialog. Invitations show whenever signed
 * in; the owner's invite form and the members list need the open vault's id.
 * Edit-only invites, and no role change/remove until H2 (plan/sync-sharing
 * §14.6 item 10). Renderer only; keys and wrappings stay in the main process.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { useT } from "../i18n/index.js";
import { syncBridge, syncCommand, type SyncInvite, type SyncMember, type SyncMemberCode } from "../lib/sync-bridge.js";
import { canAccept, canInvite, codeText, memberLabel, roleLabelKey, shareErrorKey } from "../lib/sync-share-flow.js";
import { vaultIdAfter } from "../lib/sync-invite-toasts.js";
import { memberRowText } from "./sync-member-row.js";

/** Trust nothing from the bridge: a missing command or null result is empty. */
function asInvites(value: unknown): SyncInvite[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is SyncInvite =>
    !!row && typeof row === "object" && typeof (row as SyncInvite).id === "string" &&
    !!(row as SyncInvite).code && Array.isArray((row as SyncInvite).code.words));
}
function asMembers(value: unknown): SyncMember[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is SyncMember =>
    !!row && typeof row === "object" && typeof (row as SyncMember).accountId === "string" &&
    typeof (row as SyncMember).role === "string");
}

interface LookupResult {
  accountId: string;
  code: SyncMemberCode;
}

export function SyncShare({ vaultId: givenVaultId, accountId, focusInviteId }: { vaultId?: string; accountId?: string; focusInviteId?: string | null }) {
  const t = useT();
  const [vaultId, setVaultId] = useState<string | undefined>(givenVaultId);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [lookup, setLookup] = useState<LookupResult | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [role, setRole] = useState<"edit" | "read">("edit");
  const [inviteQr, setInviteQr] = useState<string | null>(null);
  const [invites, setInvites] = useState<SyncInvite[]>([]);
  const [selected, setSelected] = useState<SyncInvite | null>(null);
  const [acceptConfirmed, setAcceptConfirmed] = useState(false);
  const [acceptQr, setAcceptQr] = useState<string | null>(null);
  /** Where the selected invitation opens as a new vault; null when the user must choose. */
  const [folder, setFolder] = useState<string | null>(null);
  const [folderAsked, setFolderAsked] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [members, setMembers] = useState<SyncMember[]>([]);
  const lastFocused = useRef<string | null>(null);

  // The Share section fetches vaultId itself, on mount and on vault events.
  useEffect(() => {
    if (givenVaultId) setVaultId(givenVaultId);
  }, [givenVaultId]);
  useEffect(() => {
    // On mount, and whenever a vault is turned on while the dialog is open.
    void syncCommand<{ vaultId?: unknown }>("sync.state").then((state) => {
      if (state && typeof state === "object" && typeof state.vaultId === "string") setVaultId(state.vaultId);
    }, () => undefined);
    const bridge = syncBridge();
    if (!bridge) return;
    return bridge.onState((next) => {
      if (!next || typeof next !== "object" || (next as { kind?: string }).kind !== "vault") return;
      const event = next as { vaultId?: unknown; state?: unknown };
      if (typeof event.vaultId !== "string") return;
      // Turning a vault off removes the Share/Members sections (nit a).
      setVaultId(vaultIdAfter(event, event.vaultId));
    });
  }, []);

  const fail = useCallback((failure: unknown, invitee = false) => {
    const code = (failure as { code?: string }).code;
    setError(code === "member_key_mismatch" && invitee ? t("settings.sync.share.mismatchAccept") : t(shareErrorKey(code)));
  }, [t]);

  const refresh = useCallback(async () => {
    const failed = (failure: unknown) => {
      const code = (failure as { code?: string }).code;
      // Sharing may not be ready yet; that is not an error for the user.
      if (code !== "not_ready" && code !== "sharing_unavailable") setError(t("settings.sync.error"));
      return null;
    };
    const [nextInvites, nextMembers] = await Promise.all([
      syncCommand<unknown>("sync.invites.list").catch(failed),
      vaultId ? syncCommand<unknown>("sync.members.list", { vaultId }).catch(failed) : Promise.resolve([]),
    ]);
    setInvites(asInvites(nextInvites));
    setMembers(asMembers(nextMembers));
  }, [vaultId, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // U8 toast Open: select the invitation the toast named (once per id).
  useEffect(() => {
    if (!focusInviteId || focusInviteId === lastFocused.current) return;
    const invite = invites.find((row) => row.id === focusInviteId);
    if (!invite) return;
    lastFocused.current = focusInviteId;
    setSelected(invite);
    setAcceptConfirmed(false);
  }, [focusInviteId, invites]);

  const own = members.find((member) => member.accountId === accountId);
  const isOwner = own?.role === "owner";

  useEffect(() => {
    if (!lookup) {
      setInviteQr(null);
      return;
    }
    let live = true;
    QRCode.toDataURL(lookup.code.qr, { margin: 1, width: 180 }).then((url) => live && setInviteQr(url), () => undefined);
    return () => { live = false; };
  }, [lookup]);

  useEffect(() => {
    if (!selected) {
      setAcceptQr(null);
      return;
    }
    let live = true;
    QRCode.toDataURL(selected.code.qr, { margin: 1, width: 180 }).then((url) => live && setAcceptQr(url), () => undefined);
    return () => { live = false; };
  }, [selected]);

  useEffect(() => {
    setFolder(null);
    if (!selected) return;
    let live = true;
    syncCommand<{ folder?: unknown } | null>("sync.shared.folder", { inviteId: selected.id }).then((place) => {
      if (live) setFolder(typeof place?.folder === "string" ? place.folder : null);
    }, () => undefined);
    return () => { live = false; };
  }, [selected, folderAsked]);

  const chooseFolder = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const place = await syncCommand<{ folder?: unknown } | null>("sync.shared.choose", { inviteId: selected.id });
      if (typeof place?.folder === "string") setFolder(place.folder);
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  const lookupAccount = async () => {
    setBusy(true);
    setError(null);
    setLookup(null);
    setConfirmed(false);
    try {
      const result = await syncCommand<unknown>("sync.share.lookup", { email });
      if (result && typeof result === "object" && typeof (result as LookupResult).accountId === "string" &&
        (result as LookupResult).code && Array.isArray((result as LookupResult).code.words)) {
        setLookup(result as LookupResult);
      } else {
        setError(t(shareErrorKey(undefined)));
      }
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  const sendInvite = async () => {
    if (!vaultId || !lookup || !canInvite({ accountId: lookup.accountId, confirmed, role })) return;
    setBusy(true);
    setError(null);
    try {
      await syncCommand("sync.share.invite", { vaultId, accountId: lookup.accountId, role, codeConfirmed: true, qr: lookup.code.qr });
      setLookup(null);
      setEmail("");
      setConfirmed(false);
      await refresh();
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  const openInvite = (invite: SyncInvite) => {
    setSelected(invite);
    setAcceptConfirmed(false);
    setError(null);
  };

  // The desktop puts the shared vault in a new folder and opens it, which
  // reloads this page. The open vault is never linked to it (#tcue7arx).
  const accept = async () => {
    if (!selected || !canAccept({ inviteId: selected.id, confirmed: acceptConfirmed })) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const accepted = await syncCommand<{ opened?: unknown } | null>("sync.invites.accept", { inviteId: selected.id, codeConfirmed: true, qr: selected.code.qr });
      setSelected(null);
      setAcceptConfirmed(false);
      if (accepted?.opened === false) setNotice(t("settings.sync.share.acceptedNotOpened"));
      await refresh();
    } catch (failure) {
      fail(failure, true);
      // The place shown was refused: show the one suggested now.
      if (String((failure as { code?: unknown }).code).startsWith("folder_")) setFolderAsked((count) => count + 1);
    } finally {
      setBusy(false);
    }
  };

  const decline = async (invite: SyncInvite) => {
    setBusy(true);
    setError(null);
    try {
      await syncCommand("sync.invites.decline", { inviteId: invite.id });
      setSelected(null);
      await refresh();
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (member: SyncMember) => {
    if (!member.inviteId) return;
    setBusy(true);
    setError(null);
    try {
      await syncCommand("sync.members.revoke", { vaultId, inviteId: member.inviteId });
      await refresh();
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  const setMemberRole = async (member: SyncMember, next: "edit" | "read") => {
    setBusy(true);
    setError(null);
    try {
      await syncCommand("sync.members.setRole", { vaultId, accountId: member.accountId, role: next });
      await refresh();
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  const removeMember = async (member: SyncMember) => {
    if (!window.confirm(t("settings.sync.share.removeConfirmR1", { who: memberLabel(member) }))) return;
    setBusy(true);
    setError(null);
    try {
      await syncCommand("sync.members.remove", { vaultId, accountId: member.accountId });
      await refresh();
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  const leaveVault = async () => {
    if (!window.confirm(t("settings.sync.share.leaveConfirm"))) return;
    setBusy(true);
    setError(null);
    try {
      await syncCommand("sync.members.leave", { vaultId });
      // No link chooser after leaving: the vault is no longer ours. The host's
      // `left` event shows the banner.
      setSelected(null);
      await refresh();
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mcp-section" data-testid="sync-share">
      {error ? <p className="mcp-error" role="alert" data-testid="sync-share-error">{error}</p> : null}

      {notice ? <p className="mcp-note" role="status" data-testid="sync-share-notice">{notice}</p> : null}

      <h3>{t("settings.sync.share.invites")}</h3>
      {invites.length === 0 ? <p className="mcp-note" data-testid="sync-invites-empty">{t("settings.sync.share.noInvites")}</p> : null}
      <div data-testid="sync-invites">
        {invites.map((invite) => (
          <div key={invite.id} className="sync-member-row" data-testid={`sync-invite-${invite.id}`}>
            <span>{invite.inviterEmail ?? t("settings.sync.share.unknownInviter")}</span>
            <button type="button" className="button-secondary" onClick={() => openInvite(invite)}>
              {t("settings.sync.share.open")}
            </button>
          </div>
        ))}
      </div>

      {selected ? (
        <div className="sync-share-code" data-testid="sync-invite-pending">
          <p className="mcp-note">{t("settings.sync.share.compare", { who: selected.inviterEmail ?? t("settings.sync.share.unknownInviter") })}</p>
          <p className="sync-share-words" data-testid="sync-invite-code">{codeText(selected.code)}</p>
          {acceptQr ? <img src={acceptQr} alt={t("settings.sync.share.qrAlt")} width={180} height={180} data-testid="sync-invite-qr" /> : null}
          <label className="sync-share-check">
            <input type="checkbox" data-testid="sync-invite-confirmed" checked={acceptConfirmed} onChange={(event) => setAcceptConfirmed(event.target.checked)} />
            {t("settings.sync.share.wordsMatch")}
          </label>
          <p className="mcp-note">{t("settings.sync.share.newVault")}</p>
          {folder ? <p className="mcp-note sync-invite-folder" data-testid="sync-invite-folder">{folder}</p> : null}
          <button type="button" className="button-secondary" data-testid="sync-invite-choose-folder" disabled={busy} onClick={() => void chooseFolder()}>
            {t("settings.sync.share.chooseFolder")}
          </button>
          <div className="sync-share-actions">
            <button type="button" className="button-primary" data-testid="sync-invite-accept" disabled={busy || !canAccept({ inviteId: selected.id, confirmed: acceptConfirmed })} onClick={() => void accept()}>
              {t("settings.sync.share.accept")}
            </button>
            <button type="button" className="button-secondary" data-testid="sync-invite-decline" disabled={busy} onClick={() => void decline(selected)}>
              {t("settings.sync.share.decline")}
            </button>
          </div>
          <p className="mcp-note">{t("settings.sync.share.declineWhy")}</p>
        </div>
      ) : null}

      {vaultId && isOwner ? (
        <>
          <h3>{t("settings.sync.share.title")}</h3>
          <div className="sync-share-invite">
            <label>
              {t("settings.sync.share.email")}
              <input
                type="email"
                data-testid="sync-share-email"
                value={email}
                onChange={(event) => { setEmail(event.target.value); setLookup(null); setConfirmed(false); }}
                placeholder={t("settings.sync.share.emailPlaceholder")}
              />
            </label>
            <button type="button" className="button-secondary" data-testid="sync-share-lookup" disabled={busy || email.length === 0} onClick={() => void lookupAccount()}>
              {t("settings.sync.share.lookup")}
            </button>
          </div>

          {lookup ? (
            <div className="sync-share-code" data-testid="sync-share-pending">
              <p className="mcp-note">{t("settings.sync.share.readWords")}</p>
              <p className="sync-share-words" data-testid="sync-share-code">{codeText(lookup.code)}</p>
              {inviteQr ? <img src={inviteQr} alt={t("settings.sync.share.qrAlt")} width={180} height={180} data-testid="sync-share-qr" /> : null}
              <label className="sync-share-check">
                <input type="checkbox" data-testid="sync-share-confirmed" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                {t("settings.sync.share.theyMatch")}
              </label>
              <label>
                {t("settings.sync.share.role")}
                <select data-testid="sync-share-role" value={role} onChange={(event) => setRole(event.target.value === "read" ? "read" : "edit")}>
                  <option value="edit">{t("settings.sync.share.roleEdit")}</option>
                  <option value="read">{t("settings.sync.share.roleRead")}</option>
                </select>
              </label>
              <button type="button" className="button-primary" data-testid="sync-share-invite" disabled={busy || !canInvite({ accountId: lookup.accountId, confirmed, role })} onClick={() => void sendInvite()}>
                {t("settings.sync.share.send")}
              </button>
            </div>
          ) : null}

        </>
      ) : null}

      {vaultId ? (
        <>
          <h3>{t("settings.sync.share.members")}</h3>
          <div data-testid="sync-members">
            {members.map((member) => (
              <div key={member.accountId} className="sync-member-row" data-testid={`sync-member-${member.accountId}`}>
                <span>{memberLabel(member)}{member.state === "pending" ? ` · ${t("settings.sync.share.pending")}` : ""}</span>
                <span className="sync-member-sep" aria-hidden="true"> · </span>
                <span className="sync-device-tag">{t(roleLabelKey(member.role))}</span>
                {isOwner && member.role !== "owner" && member.state === "pending" && member.inviteId ? (
                  <button type="button" className="button-secondary" data-testid={`sync-member-revoke-${member.accountId}`} disabled={busy} onClick={() => void revoke(member)}>
                    {t("settings.sync.share.revoke")}
                  </button>
                ) : null}
                {isOwner && member.role !== "owner" && member.state === "active" ? (
                  <>
                    <select aria-label={t("settings.sync.share.role")} data-testid={`sync-member-role-${member.accountId}`} disabled={busy} value={member.role === "read" ? "read" : "edit"} onChange={(event) => void setMemberRole(member, event.target.value === "read" ? "read" : "edit")}>
                      <option value="edit">{t("settings.sync.share.roleEdit")}</option>
                      <option value="read">{t("settings.sync.share.roleRead")}</option>
                    </select>
                    <button type="button" className="button-secondary" data-testid={`sync-member-remove-${member.accountId}`} disabled={busy} onClick={() => void removeMember(member)}>
                      {t("settings.sync.share.remove")}
                    </button>
                  </>
                ) : null}
                {!isOwner && member.accountId === accountId && member.role !== "owner" ? (
                  <button type="button" className="button-secondary" data-testid="sync-members-leave" onClick={() => void leaveVault()}>
                    {t("settings.sync.share.leave")}
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        </>
      ) : null}
    </section>
  );
}
