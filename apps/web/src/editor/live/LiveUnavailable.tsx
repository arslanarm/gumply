/**
 * "Live editing is unavailable for this page": shown when the page couldn't be live (#k45ep9f4,
 * #4qkzg8zp). #5tuxvscu: a page that opens by itself once there is a connection is live again, so
 * the notice goes when its live state turns active.
 */
import { useEffect, useState } from "react";
import { useT } from "../../i18n/index.js";

export function LiveUnavailable({ pageId }: { pageId: string }) {
  const t = useT();
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    setUnavailable(false);
    const onUnavailable = (event: Event) => {
      if ((event as CustomEvent<{ pageId?: unknown }>).detail?.pageId === pageId) setUnavailable(true);
    };
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: unknown; active?: unknown; connecting?: unknown }>).detail;
      // #icrzufn7: a retry starts connecting, which replaces the unavailable note; a failed retry
      // dispatches live-unavailable again.
      if (detail?.pageId === pageId && (detail.active === true || detail.connecting === true)) setUnavailable(false);
    };
    window.addEventListener("gumply:live-unavailable", onUnavailable);
    window.addEventListener("gumply:live-page-state", onState);
    return () => {
      window.removeEventListener("gumply:live-unavailable", onUnavailable);
      window.removeEventListener("gumply:live-page-state", onState);
    };
  }, [pageId]);
  return unavailable ? <p className="mcp-note" data-testid="live-unavailable">{t("settings.sync.liveUnavailable")}</p> : null;
}
