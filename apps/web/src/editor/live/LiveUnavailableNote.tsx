/** The page note when live editing stops here: a full room says what happened; other causes stay generic. */
import { useEffect, useState } from "react";
import { useT } from "../../i18n/index.js";

type Note = "full" | "unavailable";

export function liveUnavailableKey(note: Note): "live.sessionFull" | "settings.sync.liveUnavailable" {
  return note === "full" ? "live.sessionFull" : "settings.sync.liveUnavailable";
}

export function LiveUnavailableNote({ pageId }: { pageId: string }) {
  const t = useT();
  const [note, setNote] = useState<Note | null>(null);
  useEffect(() => {
    setNote(null);
    const onUnavailable = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: unknown; code?: unknown }>).detail;
      if (detail?.pageId !== pageId) return;
      setNote(detail.code === "live_session_full" ? "full" : "unavailable");
    };
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: unknown; active?: unknown; connecting?: unknown; code?: unknown }>).detail;
      if (detail?.pageId !== pageId) return;
      if (detail.active === true || detail.connecting === true || detail.code === "live_session_full") setNote(null);
    };
    window.addEventListener("gumply:live-unavailable", onUnavailable);
    window.addEventListener("gumply:live-page-state", onState);
    return () => {
      window.removeEventListener("gumply:live-unavailable", onUnavailable);
      window.removeEventListener("gumply:live-page-state", onState);
    };
  }, [pageId]);
  if (!note) return null;
  return <p className="mcp-note" data-testid="live-unavailable">{t(liveUnavailableKey(note))}</p>;
}
