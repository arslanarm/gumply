/**
 * U8/U9: the people in the open vault, in Vault settings. The owner invites, changes roles and
 * removes; anyone else sees the list and can leave. Keys and wrappings stay in the main process.
 */
import { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";
import { useT } from "../i18n/index.js";
import { syncCommand, type SyncMember, type SyncMemberCode } from "../lib/sync-bridge.js";
import { canInvite, codeText, memberLabel, roleLabelKey, shareErrorKey } from "../lib/sync-share-flow.js";

/** Trust nothing from the bridge: a missing command or null result is empty. */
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

export function SyncPeople({ vaultId, accountId, name }: { vaultId: string; accountId?: string; name: string }) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [lookup, setLookup] = useState<LookupResult | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [role, setRole] = useState<"edit" | "read">("edit");
  const [qr, setQr] = useState<string | null>(null);
  const [members, setMembers] = useState<SyncMember[]>([]);

  const refresh = useCallback(async () => {
    try {
      setMembers(asMembers(await syncCommand<unknown>("sync.members.list", { vaultId })));
    } catch (failure) {
      const code = (failure as { code?: string }).code;
      setMembers([]);
      // Sharing may not be ready yet; that is not an error for the user.
      if (code !== "not_ready" && code !== "sharing_unavailable") setError(t("settings.sync.error"));
    }
  }, [vaultId, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    setQr(null);
    if (!lookup) return;
    let live = true;
    QRCode.toDataURL(lookup.code.qr, { margin: 1, width: 180 }).then((url) => live && setQr(url), () => undefined);
    return () => { live = false; };
  }, [lookup]);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError(t(shareErrorKey((failure as { code?: string }).code)));
    } finally {
      setBusy(false);
    }
  };
  const change = (command: string, args: Record<string, unknown>) => run(async () => {
    await syncCommand(command, { vaultId, ...args });
    await refresh();
  });

  const lookupAccount = () => {
    setLookup(null);
    setConfirmed(false);
    return run(async () => {
      const result = await syncCommand<LookupResult | null>("sync.share.lookup", { email });
      if (typeof result?.accountId !== "string" || !Array.isArray(result.code?.words)) throw new Error("bad_lookup");
      setLookup(result);
    });
  };

  const sendInvite = () => {
    if (!lookup || !canInvite({ accountId: lookup.accountId, confirmed, role })) return;
    void run(async () => {
      await syncCommand("sync.share.invite", { vaultId, accountId: lookup.accountId, role, codeConfirmed: true, qr: lookup.code.qr });
      setLookup(null);
      setEmail("");
      setConfirmed(false);
      await refresh();
    });
  };

  const remove = (member: SyncMember) => {
    if (!window.confirm(t("settings.sync.share.removeConfirmR1", { who: memberLabel(member) }))) return;
    void change("sync.members.remove", { accountId: member.accountId });
  };

  const leave = () => {
    if (!window.confirm(t("settings.sync.share.leaveConfirm"))) return;
    // The host's `left` event then shows the banner on the Sync tab.
    void change("sync.members.leave", {});
  };

  const own = members.find((member) => member.accountId === accountId);
  const isOwner = own?.role === "owner";

  return (
    <section className="mcp-section" data-testid="sync-share">
      <p className="mcp-note">{t("settings.sync.vaultSettings.peopleScope", { name })}</p>
      {error ? <p className="mcp-error" role="alert" data-testid="sync-share-error">{error}</p> : null}
      <div className="sync-rows" data-testid="sync-members">
        {members.map((member) => (
          <div key={member.accountId} className="sync-row" data-testid={`sync-member-${member.accountId}`}>
            <span>
              {memberLabel(member)}
              {member === own ? ` ${t("settings.sync.share.you")}` : ""}
              {isOwner && member.role !== "owner" && member.state === "active" ? (
                <select className="sync-role" aria-label={t("settings.sync.share.role")} data-testid={`sync-member-role-${member.accountId}`} disabled={busy} value={member.role === "read" ? "read" : "edit"} onChange={(event) => void change("sync.members.setRole", { accountId: member.accountId, role: event.target.value === "read" ? "read" : "edit" })}>
                  <option value="edit">{t("settings.sync.share.roleEdit")}</option>
                  <option value="read">{t("settings.sync.share.roleRead")}</option>
                </select>
              ) : (
                <span className="sync-row-note">
                  {member.state === "pending" ? `${t("settings.sync.share.pending")} · ` : ""}
                  {t(roleLabelKey(member.role))}
                </span>
              )}
            </span>
            {isOwner && member.role !== "owner" && member.state === "pending" && member.inviteId ? (
              <button type="button" className="button-secondary" data-testid={`sync-member-revoke-${member.accountId}`} disabled={busy} onClick={() => void change("sync.members.revoke", { inviteId: member.inviteId })}>
                {t("settings.sync.share.revoke")}
              </button>
            ) : null}
            {isOwner && member.role !== "owner" && member.state === "active" ? (
              <button type="button" className="button-secondary" data-testid={`sync-member-remove-${member.accountId}`} disabled={busy} onClick={() => remove(member)}>
                {t("settings.sync.share.remove")}
              </button>
            ) : null}
          </div>
        ))}
      </div>

      {isOwner ? (
        <>
          <form
            className="sync-field"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (email && !busy) void lookupAccount();
            }}
          >
            <input
              type="email"
              aria-label={t("settings.sync.share.email")}
              data-testid="sync-share-email"
              value={email}
              onChange={(event) => { setEmail(event.target.value); setLookup(null); setConfirmed(false); }}
              placeholder={t("settings.sync.share.email")}
            />
            <button type="submit" className={lookup ? "button-secondary" : "button-primary"} data-testid="sync-share-lookup" disabled={busy || email.length === 0}>
              {t("settings.sync.share.lookup")}
            </button>
          </form>

          {lookup ? (
            <div className="sync-share-code" data-testid="sync-share-pending">
              <p className="mcp-note">{t("settings.sync.share.readWords")}</p>
              <p className="sync-share-words" data-testid="sync-share-code">{codeText(lookup.code)}</p>
              {qr ? <img src={qr} alt={t("settings.sync.share.qrAlt")} width={180} height={180} data-testid="sync-share-qr" /> : null}
              <label className="sync-share-check">
                <input type="checkbox" data-testid="sync-share-confirmed" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                {t("settings.sync.share.theyMatch")}
              </label>
              <div className="sync-actions">
                <select aria-label={t("settings.sync.share.role")} data-testid="sync-share-role" value={role} onChange={(event) => setRole(event.target.value === "read" ? "read" : "edit")}>
                  <option value="edit">{t("settings.sync.share.roleEdit")}</option>
                  <option value="read">{t("settings.sync.share.roleRead")}</option>
                </select>
                <button type="button" className="button-primary" data-testid="sync-share-invite" disabled={busy || !canInvite({ accountId: lookup.accountId, confirmed, role })} onClick={sendInvite}>
                  {t("settings.sync.share.send")}
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      {own && !isOwner ? (
        <button type="button" className="button-secondary" data-testid="sync-members-leave" disabled={busy} onClick={leave}>
          {t("settings.sync.share.leave")}
        </button>
      ) : null}
    </section>
  );
}
