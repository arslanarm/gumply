/**
 * C5 device-link screens on the dev-only `window.gumplySync` bridge. The renderer
 * sees only public state (phase, six-digit code, device name, failure); keys and
 * tokens stay in the main process.
 */
import { useEffect, useRef, useState } from "react";
import { isLinkState, type LinkState } from "../lib/link-request.js";
import { syncBridge, syncCommand } from "../lib/sync-bridge.js";
import { useT } from "../i18n/index.js";
import { useModal } from "../lib/modal.js";

export function DeviceLinkDialog({
  mode,
  request,
  onClose,
}: {
  /** "new" asks for the keys; "existing" approves a request, or waits for one. */
  mode: "new" | "existing";
  /** "existing": the request already waiting for an answer, if any. */
  request: LinkState | null;
  onClose: () => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement | null>(null);
  useModal(ref);
  const [state, setState] = useState<LinkState | null>(mode === "existing" ? request : null);
  const [code, setCode] = useState("");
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
    void syncCommand("link.start").catch(() => undefined);
  }, [mode]);

  const run = (name: string, args?: unknown) => {
    // Link flows resolve only when the other side finishes; the state events drive the UI.
    void syncCommand(name, args).catch(() => undefined);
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
            <button type="button" className="button-secondary" onClick={() => run("link.cancel")}>
              {t("syncLink.cancel")}
            </button>
          </>
        ) : null}

        {mode === "existing" && !state ? (
          <>
            <p>{t("syncLink.startOnNew", { button: t("settings.sync.devices.add") })}</p>
            <p>{t("syncLink.waitingForNew")}</p>
          </>
        ) : null}

        {mode === "existing" && state && !terminal ? (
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
              <button type="submit" className="button-primary" disabled={!code}>
                {t("syncLink.approve")}
              </button>
            </form>
          ) : (
            <>
              <p>
                {t("syncLink.incoming", {
                  name: state.deviceName ?? t("syncLink.aDevice"),
                  time: (state.requestedAt ? new Date(state.requestedAt) : new Date()).toLocaleTimeString(),
                })}
              </p>
              <button
                type="button"
                className="button-primary"
                data-testid="device-link-approve"
                onClick={() => run("link.approve")}
              >
                {t("syncLink.approve")}
              </button>
              <button type="button" className="button-secondary" onClick={() => run("link.reject")}>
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
