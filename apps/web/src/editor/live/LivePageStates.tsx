/** L-U2: live-state notes in the page header (offline, read-only, outside change). */
import { useEffect, useState } from "react";
import { useT } from "../../i18n/index.js";

interface PageState { offline?: unknown; readOnly?: unknown; outside?: unknown }
interface Outside { copyId?: string; copyPath?: string }

export function LivePageStates({ pageId }: { pageId: string }) {
  const t = useT();
  const [offline, setOffline] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [outside, setOutside] = useState<Outside | null>(null);
  useEffect(() => {
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: unknown } & PageState>).detail;
      if (detail?.pageId !== pageId) return;
      setOffline(detail.offline === true);
      setReadOnly(detail.readOnly === true);
      const raw = detail.outside;
      if (raw && typeof raw === "object") {
        const row = raw as Outside;
        setOutside({
          ...(typeof row.copyId === "string" ? { copyId: row.copyId } : {}),
          ...(typeof row.copyPath === "string" ? { copyPath: row.copyPath } : {}),
        });
      } else {
        setOutside(null);
      }
    };
    window.addEventListener("gumply:live-page-state", onState);
    return () => window.removeEventListener("gumply:live-page-state", onState);
  }, [pageId]);

  return (
    <>
      {offline ? <p className="page-live-note" role="status" data-testid="live-offline">{t("live.offline")}</p> : null}
      {readOnly ? <p className="page-live-note" role="status" data-testid="live-read-only">{t("live.readOnly")}</p> : null}
      {outside ? (
        <section className="page-live-outside" role="status" data-testid="live-outside">
          <p>{t("live.outside")}</p>
          <button
            type="button"
            data-testid="live-outside-compare"
            onClick={() => window.dispatchEvent(new CustomEvent("gumply:live-compare", { detail: { pageId, ...outside } }))}
          >
            {t("live.compare")}
          </button>
        </section>
      ) : null}
    </>
  );
}
