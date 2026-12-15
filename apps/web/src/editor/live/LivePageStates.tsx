/** L-U2: live-state notes in the page header (offline, read-only, outside change). */
import { useEffect, useState } from "react";
import { useT } from "../../i18n/index.js";
import { rememberedLivePageState, type LivePageState } from "./live-presence-core.js";

export function LivePageStates({ pageId }: { pageId: string }) {
  const t = useT();
  const [state, setState] = useState<LivePageState>(() => rememberedLivePageState(pageId));
  useEffect(() => {
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: unknown } & Partial<LivePageState>>).detail;
      if (detail?.pageId !== pageId) return;
      const outside = detail.outside && typeof (detail.outside as { copyPath?: unknown }).copyPath === "string"
        ? { copyPath: (detail.outside as { copyPath: string }).copyPath }
        : null;
      setState({
        active: detail.active === true,
        offline: detail.offline === true,
        readOnly: detail.readOnly === true,
        connecting: detail.connecting === true,
        outside,
      });
    };
    window.addEventListener("gumply:live-page-state", onState);
    setState(rememberedLivePageState(pageId));
    return () => window.removeEventListener("gumply:live-page-state", onState);
  }, [pageId]);

  const copyPath = state.active ? state.outside?.copyPath : undefined;
  const outside = typeof copyPath === "string" && copyPath.length > 0;
  return (
    <>
      {state.connecting && !state.offline ? <p className="page-live-note" role="status" data-testid="live-connecting">{t("live.connecting")}</p> : null}
      {state.offline ? <p className="page-live-note" role="status" data-testid="live-offline">{t("live.offline")}</p> : null}
      {state.readOnly ? <p className="page-live-note" role="status" data-testid="live-read-only">{t("live.readOnly")}</p> : null}
      {outside ? (
        <section className="page-live-outside" role="status" data-testid="live-outside">
          <p>{t("live.outside")}</p>
          <button
            type="button"
            data-testid="live-outside-compare"
            onClick={() => window.dispatchEvent(new CustomEvent("gumply:live-compare", { detail: { pageId, copyPath } }))}
          >
            {t("live.compare")}
          </button>
        </section>
      ) : null}
    </>
  );
}
