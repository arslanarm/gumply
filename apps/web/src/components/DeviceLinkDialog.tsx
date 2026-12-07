/**
 * C5 device-link screens on the dev-only `window.gumplySync` bridge. The renderer
 * sees only public state (phase, six-digit code, device name, failure); keys and
 * tokens stay in the main process.
 */
import { useEffect, useRef, useState } from "react";
import { syncBridge, syncCommand, type SyncState } from "../lib/sync-bridge.js";
import { useT } from "../i18n/index.js";
import { useModal } from "../lib/modal.js";

type LinkState = SyncState & { kind: "link" };

function isLinkState(state: SyncState | null | undefined): state is LinkState {
  return Boolean(state && state.kind === "link");
}

export function DeviceLinkDialog({
  mode,
  onClose,
}: {
  mode: "new" | "existing";
  onClose: () => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement | null>(null);
  useModal(ref);
  const [state, setState] = useState<LinkState | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const started = useRef(false);

  useEffect(() => {
    const bridge = syncBridge();
    if (!bridge) return;
    let live = true;
    const off = bridge.onState((next) => {
      if (live && isLinkState(next)) setState(next);
    });
    return () => {
      live = false;
      off();
    };
  }, []);

  useEffect(() => {
    if (mode !== "new" || started.current) return;
    started.current = true;
    setBusy(true);
    void syncCommand("link.start").finally(() => setBusy(false));
  }, [mode]);

  const run = (name: string, args?: unknown) => {
    setBusy(true);
    void syncCommand(name, args).finally(() => setBusy(false));
  };

  const phase = state?.phase;
  const failure = state?.failure;
  const terminal = phase === "linked" || phase === "failed";

  return (
    <div className="dialog-backdrop" data-testid="device-link-dialog">
      <div ref={ref} className="dialog device-link-dialog" role="dialog" aria-modal="true" aria-labelledby="device-link-title">
        <h2 id="device-link-title">
          {mode === "new" ? t("syncLink.newTitle") : t("syncLink.existingTitle")}
        </h2>

        {mode === "new" && !terminal ? (
          <>
            <p>{phase === "code" && state?.code ? t("syncLink.newCode", { code: state.code }) : t("syncLink.waiting")}</p>
            {phase === "code" && state?.code ? (
              <p className="device-link-code" data-testid="device-link-code">
                {state.code}
              </p>
            ) : null}
            <button type="button" className="button-secondary" disabled={busy} onClick={() => run("link.cancel")}>
              {t("syncLink.cancel")}
            </button>
          </>
        ) : null}

        {mode === "existing" && !terminal ? (
          phase === "code" ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                run("link.typeCode", { code });
              }}
            >
              <label htmlFor="device-link-code-input">{t("syncLink.typeCode")}</label>
              <input
                id="device-link-code-input"
                data-testid="device-link-code-input"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(event) => setCode(event.target.value)}
              />
              <button type="submit" className="button-primary" disabled={busy || !code}>
                {t("syncLink.approve")}
              </button>
            </form>
          ) : (
            <>
              <p>
                {t("syncLink.incoming", {
                  name: state?.deviceName ?? t("syncLink.aDevice"),
                  time: new Date().toLocaleTimeString(),
                })}
              </p>
              <button
                type="button"
                className="button-primary"
                disabled={busy}
                data-testid="device-link-approve"
                onClick={() => run("link.approve")}
              >
                {t("syncLink.approve")}
              </button>
              <button type="button" className="button-secondary" disabled={busy} onClick={() => run("link.reject")}>
                {t("syncLink.reject")}
              </button>
            </>
          )
        ) : null}

        {terminal ? (
          <p data-testid="device-link-result">
            {failure === "mismatch" ? t("syncLink.mismatch") : failure ? t("syncLink.failed") : t("syncLink.linked")}
          </p>
        ) : null}

        <button type="button" className="button-secondary" onClick={onClose}>
          {t("syncLink.close")}
        </button>
      </div>
    </div>
  );
}
