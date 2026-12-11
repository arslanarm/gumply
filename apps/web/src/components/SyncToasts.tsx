/** U4: came-back toast stack; U8: one toast per new invitation. App-level so a collapsed sidebar cannot hide it. */
import { useEffect, useRef, useState } from "react";
import { syncBridge, syncCommand, type SyncEvent, type SyncInvite } from "../lib/sync-bridge.js";
import { useT } from "../i18n/index.js";
import { pageHash } from "../lib/routing.js";
import { announceNewInvites, type AnnounceStorage } from "../lib/sync-invite-toasts.js";

interface Toast { key: string; path: string; device: string }
interface InviteToast { id: string; email: string | null }

function localStore(): AnnounceStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function SyncToasts({ onInvites }: { /** How many invitations wait, after every check. */ onInvites?: (count: number) => void }) {
  const t = useT();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [invites, setInvites] = useState<InviteToast[]>([]);
  const [signedIn, setSignedIn] = useState(false);
  const report = useRef(onInvites);
  report.current = onInvites;

  useEffect(() => {
    const bridge = syncBridge();
    if (!bridge) return;
    return bridge.onState((next: SyncEvent) => {
      if (next.kind !== "vault" || !next.notes?.length) return;
      setToasts((current) => {
        const keys = new Set(current.map((note) => note.key));
        const fresh = next.notes!.map((note) => ({ key: note.key ?? `${note.fileId}-${note.device}`, path: note.path, device: note.device })).filter((note) => !keys.has(note.key));
        return [...current, ...fresh];
      });
    });
  }, []);

  useEffect(() => {
    const bridge = syncBridge();
    if (!bridge) return;
    void syncCommand<{ phase?: string }>("sync.state").then((state) => setSignedIn(!!state && state.phase !== "signed-out"), () => undefined);
    return bridge.onState((next: SyncEvent) => {
      const kind = (next as { kind?: string }).kind;
      if (kind === "vault" || kind === "invite") return;
      const phase = (next as { phase?: string }).phase;
      if (typeof phase === "string") setSignedIn(phase !== "signed-out");
    });
  }, []);

  useEffect(() => {
    if (!signedIn) return;
    const bridge = syncBridge();
    if (!bridge) return;
    const find = () => {
      void syncCommand<SyncInvite[]>("sync.invites.list").then((list) => {
        if (!Array.isArray(list)) return;
        report.current?.(list.length);
        const fresh = announceNewInvites(list, localStore());
        if (fresh.length === 0) return;
        setInvites((current) => {
          const known = new Set(current.map((item) => item.id));
          return [...current, ...fresh.filter((item) => !known.has(item.id)).map((item) => ({ id: item.id, email: item.inviterEmail ?? null }))];
        });
      }, () => undefined);
    };
    find();
    const timer = setInterval(find, 60_000);
    const off = bridge.onState((next: SyncEvent) => {
      if ((next as { kind?: string }).kind === "invite") find();
    });
    return () => { clearInterval(timer); off(); };
  }, [signedIn]);

  if (!toasts.length && !invites.length) return null;
  return (
    <div className="sync-toasts" data-testid="sync-toasts">
      {invites.map((invite) => (
        <div key={`invite-${invite.id}`} data-testid="sync-invite-toast">
          <span>{t("settings.sync.inviteToast", { email: invite.email ?? t("settings.sync.share.someone") })}</span>
          <button
            type="button"
            onClick={() => {
              window.dispatchEvent(new CustomEvent("gumply:open-sync-invite", { detail: { inviteId: invite.id } }));
              setInvites((current) => current.filter((item) => item.id !== invite.id));
            }}
          >
            {t("settings.sync.notes.open")}
          </button>
          <button type="button" onClick={() => setInvites((current) => current.filter((item) => item.id !== invite.id))}>{t("common.close")}</button>
        </div>
      ))}
      {toasts.map((note) => (
        <div key={note.key} data-testid="sync-toast">
          <span>{t("settings.sync.notes.cameBack", { path: note.path, device: note.device })}</span>
          {note.path.endsWith(".md") ? (
            <button type="button" onClick={() => { window.location.hash = pageHash(note.path.replace(/\.md$/, "")); setToasts((current) => current.filter((item) => item.key !== note.key)); }}>
              {t("settings.sync.notes.open")}
            </button>
          ) : null}
          <button type="button" onClick={() => setToasts((current) => current.filter((item) => item.key !== note.key))}>{t("common.close")}</button>
        </div>
      ))}
    </div>
  );
}
