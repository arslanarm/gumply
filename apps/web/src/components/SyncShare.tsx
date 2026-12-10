/**
 * U8: sharing in the Sync dialog. Owner invite by email with the C1 member
 * code, invitee accept, and the members list. Renderer only; all keys and
 * wrappings stay in the main process.
 */
import { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";
import { useT } from "../i18n/index.js";
import { syncCommand, type SyncInvite, type SyncMember, type SyncMemberCode } from "../lib/sync-bridge.js";
import { canAccept, canInvite, codeText, memberLabel, roleLabelKey, shareErrorKey } from "../lib/sync-share-flow.js";

interface LookupResult {
  accountId: string;
  code: SyncMemberCode;
}

export function SyncShare({ vaultId }: { vaultId: string }) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [lookup, setLookup] = useState<LookupResult | null>(null);
  const [role, setRole] = useState<"edit" | "read">("edit");
  const [confirmed, setConfirmed] = useState(false);
  const [inviteQr, setInviteQr] = useState<string | null>(null);
  const [invites, setInvites] = useState<SyncInvite[]>([]);
  const [selected, setSelected] = useState<SyncInvite | null>(null);
  const [acceptConfirmed, setAcceptConfirmed] = useState(false);
  const [acceptQr, setAcceptQr] = useState<string | null>(null);
  const [members, setMembers] = useState<SyncMember[]>([]);

  const fail = useCallback((failure: unknown) => {
    setError(t(shareErrorKey((failure as { code?: string }).code)));
  }, [t]);

  const refresh = useCallback(async () => {
    const [nextInvites, nextMembers] = await Promise.all([
      syncCommand<SyncInvite[]>("sync.invites.list").catch(() => []),
      syncCommand<SyncMember[]>("sync.members.list", { vaultId }).catch(() => []),
    ]);
    setInvites(nextInvites);
    setMembers(nextMembers);
  }, [vaultId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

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

  const lookupAccount = async () => {
    setBusy(true);
    setError(null);
    setLookup(null);
    setConfirmed(false);
    try {
      setLookup(await syncCommand<LookupResult>("sync.share.lookup", { email }));
    } catch (failure) {
      fail(failure);
    } finally {
      setBusy(false);
    }
  };

  const sendInvite = async () => {
    if (!lookup || !canInvite({ accountId: lookup.accountId, confirmed, role })) return;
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

  const accept = async () => {
    if (!selected || !canAccept({ inviteId: selected.id, confirmed: acceptConfirmed })) return;
    setBusy(true);
    setError(null);
    try {
      await syncCommand("sync.invites.accept", { inviteId: selected.id, codeConfirmed: true, qr: selected.code.qr });
      setSelected(null);
      await refresh();
    } catch (failure) {
      fail(failure);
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
    if (!window.confirm(t("settings.sync.share.removeConfirm", { who: memberLabel(member) }))) return;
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

  return (
    <section className="mcp-section" data-testid="sync-share">
      <h3>{t("settings.sync.share.title")}</h3>
      {error ? <p className="mcp-error" role="alert" data-testid="sync-share-error">{error}</p> : null}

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

      <h4>{t("settings.sync.share.invites")}</h4>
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
          <div className="sync-share-actions">
            <button type="button" className="button-primary" data-testid="sync-invite-accept" disabled={busy || !canAccept({ inviteId: selected.id, confirmed: acceptConfirmed })} onClick={() => void accept()}>
              {t("settings.sync.share.accept")}
            </button>
            <button type="button" className="button-secondary" data-testid="sync-invite-decline" disabled={busy} onClick={() => void decline(selected)}>
              {t("settings.sync.share.decline")}
            </button>
          </div>
        </div>
      ) : null}

      <h4>{t("settings.sync.share.members")}</h4>
      <div data-testid="sync-members">
        {members.map((member) => (
          <div key={member.accountId} className="sync-member-row" data-testid={`sync-member-${member.accountId}`}>
            <span>{memberLabel(member)}{member.state === "pending" ? ` · ${t("settings.sync.share.pending")}` : ""}</span>
            <span className="sync-device-tag">{t(roleLabelKey(member.role))}</span>
            {member.role !== "owner" ? (
              <>
                <select value={member.role === "read" ? "read" : "edit"} onChange={(event) => void setMemberRole(member, event.target.value === "read" ? "read" : "edit")}>
                  <option value="edit">{t("settings.sync.share.roleEdit")}</option>
                  <option value="read">{t("settings.sync.share.roleRead")}</option>
                </select>
                <button type="button" className="button-secondary" data-testid={`sync-member-remove-${member.accountId}`} onClick={() => void removeMember(member)}>
                  {t("settings.sync.share.remove")}
                </button>
              </>
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}
