/**
 * U8: invitations from other people, in Account. Accepting opens the shared vault as a new one, so
 * nothing here touches the open vault. Keys and wrappings stay in the main process.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { useT } from "../i18n/index.js";
import { syncCommand, type SyncInvite } from "../lib/sync-bridge.js";
import { canAccept, codeText, shareErrorKey } from "../lib/sync-share-flow.js";

/** Trust nothing from the bridge: a missing command or null result is empty. */
function asInvites(value: unknown): SyncInvite[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is SyncInvite =>
    !!row && typeof row === "object" && typeof (row as SyncInvite).id === "string" &&
    !!(row as SyncInvite).code && Array.isArray((row as SyncInvite).code.words));
}

export function SyncInvites({ focusInviteId, onInvites }: { focusInviteId?: string | null; /** Every list read here, for the avatar's mark. */ onInvites?: (count: number) => void }) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [invites, setInvites] = useState<SyncInvite[]>([]);
  /** An invitation was answered here: say that none are left instead of dropping the section. */
  const [answered, setAnswered] = useState(false);
  const [selected, setSelected] = useState<SyncInvite | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [qr, setQr] = useState<string | null>(null);
  /** Where the selected invitation opens as a new vault; null when the user must choose. */
  const [folder, setFolder] = useState<string | null>(null);
  const [folderAsked, setFolderAsked] = useState(0);
  const lastFocused = useRef<string | null>(null);
  const report = useRef(onInvites);
  report.current = onInvites;

  const fail = (failure: unknown) => {
    const code = (failure as { code?: string }).code;
    setError(t(code === "member_key_mismatch" ? "settings.sync.share.mismatchAccept" : shareErrorKey(code)));
  };

  const refresh = useCallback(async () => {
    try {
      const list = asInvites(await syncCommand<unknown>("sync.invites.list"));
      setInvites(list);
      report.current?.(list.length);
    } catch (failure) {
      const code = (failure as { code?: string }).code;
      setInvites([]);
      // Sharing may not be ready yet; that is not an error for the user.
      if (code !== "not_ready" && code !== "sharing_unavailable") setError(t("settings.sync.error"));
    }
  }, [t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const open = (invite: SyncInvite) => {
    setSelected(invite);
    setConfirmed(false);
    setError(null);
  };

  // U8 toast Open: select the invitation the toast named (once per id).
  useEffect(() => {
    if (!focusInviteId || focusInviteId === lastFocused.current) return;
    const invite = invites.find((row) => row.id === focusInviteId);
    if (!invite) return;
    lastFocused.current = focusInviteId;
    setSelected(invite);
    setConfirmed(false);
  }, [focusInviteId, invites]);

  useEffect(() => {
    setQr(null);
    if (!selected) return;
    let live = true;
    QRCode.toDataURL(selected.code.qr, { margin: 1, width: 180 }).then((url) => live && setQr(url), () => undefined);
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

  const run = async (work: () => Promise<void>, failed: (failure: unknown) => void = fail) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      failed(failure);
    } finally {
      setBusy(false);
    }
  };

  const chooseFolder = (invite: SyncInvite) => run(async () => {
    const place = await syncCommand<{ folder?: unknown } | null>("sync.shared.choose", { inviteId: invite.id });
    if (typeof place?.folder === "string") setFolder(place.folder);
  });

  // The desktop puts the shared vault in a new folder and opens it, which
  // reloads this page. The open vault is never linked to it (#tcue7arx).
  const accept = (invite: SyncInvite) => {
    if (!canAccept({ inviteId: invite.id, confirmed })) return;
    setNotice(null);
    void run(async () => {
      const accepted = await syncCommand<{ opened?: unknown } | null>("sync.invites.accept", { inviteId: invite.id, codeConfirmed: true, qr: invite.code.qr });
      setSelected(null);
      setConfirmed(false);
      setAnswered(true);
      if (accepted?.opened === false) setNotice(t("settings.sync.share.acceptedNotOpened"));
      await refresh();
    }, (failure) => {
      fail(failure);
      // The place shown was refused: show the one suggested now.
      if (String((failure as { code?: unknown }).code).startsWith("folder_")) setFolderAsked((count) => count + 1);
    });
  };

  const decline = (invite: SyncInvite) => run(async () => {
    await syncCommand("sync.invites.decline", { inviteId: invite.id });
    setSelected(null);
    setAnswered(true);
    await refresh();
  });

  if (!invites.length && !selected && !answered && !error && !notice) return null;
  return (
    <section className="mcp-section sync-rows" data-testid="sync-invitations">
      <h3>{t("settings.sync.share.invites")}</h3>
      {error ? <p className="mcp-error" role="alert" data-testid="sync-invites-error">{error}</p> : null}
      {notice ? <p className="mcp-note" role="status" data-testid="sync-invites-notice">{notice}</p> : null}
      {invites.length === 0 && answered ? <p className="mcp-note" data-testid="sync-invites-empty">{t("settings.sync.share.noInvites")}</p> : null}
      <div data-testid="sync-invites">
        {invites.map((invite) => (
          <div key={invite.id} className="sync-row" data-testid={`sync-invite-${invite.id}`}>
            <span>
              {invite.inviterEmail ? t("settings.sync.share.invitesYou", { who: invite.inviterEmail }) : t("settings.sync.share.invitesYouUnknown")}
              <span className="sync-row-note">{t("settings.sync.share.invitesNew")}</span>
            </span>
            {selected?.id === invite.id ? null : (
              <button type="button" className={selected ? "button-secondary" : "button-primary"} onClick={() => open(invite)}>
                {t("settings.sync.share.review")}
              </button>
            )}
          </div>
        ))}
      </div>

      {selected ? (
        <div className="sync-share-code" data-testid="sync-invite-pending">
          <p className="mcp-note">{t("settings.sync.share.compare", { who: selected.inviterEmail ?? t("settings.sync.share.unknownInviter") })}</p>
          <p className="sync-share-words" data-testid="sync-invite-code">{codeText(selected.code)}</p>
          {qr ? <img src={qr} alt={t("settings.sync.share.qrAlt")} width={180} height={180} data-testid="sync-invite-qr" /> : null}
          <label className="sync-share-check">
            <input type="checkbox" data-testid="sync-invite-confirmed" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            {t("settings.sync.share.wordsMatch")}
          </label>
          <p className="mcp-note">{t("settings.sync.share.declineWhy")}</p>
          <p className="mcp-note">{t("settings.sync.share.newVault")}</p>
          <div className="sync-row">
            <span className="sync-invite-folder" data-testid={folder ? "sync-invite-folder" : undefined}>{folder}</span>
            <button type="button" className="button-secondary" data-testid="sync-invite-choose-folder" disabled={busy} onClick={() => void chooseFolder(selected)}>
              {t("settings.sync.share.chooseFolder")}
            </button>
          </div>
          <div className="sync-actions">
            <button type="button" className="button-primary" data-testid="sync-invite-accept" disabled={busy || !canAccept({ inviteId: selected.id, confirmed })} onClick={() => accept(selected)}>
              {t("settings.sync.share.accept")}
            </button>
            <button type="button" className="button-secondary" data-testid="sync-invite-decline" disabled={busy} onClick={() => void decline(selected)}>
              {t("settings.sync.share.decline")}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
