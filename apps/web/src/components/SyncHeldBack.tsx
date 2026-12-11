/** #v6nns3e8: a reader became an editor. Ask before what stayed on this computer is uploaded. */
import { useEffect, useId, useRef, useState } from "react";
import { syncBridge, syncCommand, type HeldBack } from "../lib/sync-bridge.js";
import { useModal } from "../lib/modal.js";
import { useEscape } from "../lib/use-escape.js";
import { useT } from "../i18n/index.js";

/** A page in Trash is shown by its own name. */
const shown = (path: string) => path.replace(/^\.trash\/[^/]+\//, "");

export function HeldBackPrompt({ heldBack, onDone }: { heldBack: HeldBack; onDone: () => void }) {
  const t = useT();
  const id = useId();
  const modalRef = useRef<HTMLDivElement | null>(null);
  const keepRef = useRef<HTMLButtonElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useModal(modalRef);
  // Enter presses the focused button: here that has to be the safe one.
  useEffect(() => keepRef.current?.focus(), []);

  const answer = async (upload: boolean) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await syncCommand("sync.heldBack.answer", { upload, files: heldBack.files.map((file) => file.path) });
      onDone();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  // Over the Sync dialog, Escape is for this one only.
  useEscape(() => void answer(false), { capture: true, stopPropagation: true });

  const uploads = heldBack.files.filter((file) => file.action === "upload").length;
  const others = heldBack.files.length - uploads;
  return (
    <div className="modal-backdrop" data-testid="sync-held-back">
      <div className="modal mcp-dialog" role="alertdialog" ref={modalRef} aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-text`}>
        <h2 id={`${id}-title`}>{t("settings.sync.heldBack.title")}</h2>
        <div id={`${id}-text`}>
          {uploads ? (
            <p>
              {heldBack.owner
                ? t("settings.sync.vault.shareText", { count: uploads, who: heldBack.owner })
                : t("settings.sync.vault.shareTextUnknown", { count: uploads })}
            </p>
          ) : null}
          {others ? <p>{t("settings.sync.heldBack.others", { count: others })}</p> : null}
          <p className="mcp-note">{t("settings.sync.heldBack.hint")}</p>
        </div>
        <ul className="sync-held-back-files" data-testid="sync-held-back-files">
          {heldBack.files.map((file) => (
            <li key={file.path}>
              {file.action === "delete" ? t("settings.sync.heldBack.deleted", { path: shown(file.path) }) : file.action === "move" ? t("settings.sync.heldBack.moved", { path: shown(file.path) }) : shown(file.path)}
            </li>
          ))}
        </ul>
        {failed ? <p className="mcp-error" role="alert">{t("settings.sync.heldBack.error")}</p> : null}
        <button type="button" className="button-secondary" data-testid="sync-held-back-upload" disabled={busy} onClick={() => void answer(true)}>
          {others === 0 ? t("settings.sync.vault.shareUpload", { count: uploads }) : t(uploads ? "settings.sync.heldBack.upload" : "settings.sync.heldBack.apply")}
        </button>
        <button type="button" ref={keepRef} className="button-primary" data-testid="sync-held-back-keep" disabled={busy} onClick={() => void answer(false)}>
          {t("settings.sync.heldBack.keep")}
        </button>
      </div>
    </div>
  );
}

/** Opens by itself for files the person hasn't answered for. */
export function SyncHeldBack() {
  const [heldBack, setHeldBack] = useState<HeldBack | null>(null);
  useEffect(() => {
    const bridge = syncBridge();
    if (!bridge) return;
    const show = (next: HeldBack | undefined) => {
      const files = next?.files.filter((file) => file.ask) ?? [];
      setHeldBack(next && files.length ? { ...next, files } : null);
    };
    void syncCommand<{ heldBack?: HeldBack } | null>("sync.state").then((state) => { if (state?.heldBack) show(state.heldBack); }, () => undefined);
    return bridge.onState((next) => {
      // Only a finished round knows; the events in between don't carry the files.
      if (next.kind === "vault" && (next.state === "idle" || next.state === "off" || next.state === "removed" || next.state === "left")) show(next.heldBack);
    });
  }, []);
  // A round that finds other files asks anew: the answer is only for the ones shown.
  return heldBack ? <HeldBackPrompt key={JSON.stringify(heldBack.files)} heldBack={heldBack} onDone={() => setHeldBack(null)} /> : null;
}
