/** L-U1: "Live with <device>" in the page header while another device is here. */
import { useEffect, useState } from "react";
import { useT } from "../../i18n/index.js";
import { liveWithText, type LivePeer } from "./live-presence-core.js";

interface PresenceDetail { pageId?: unknown; peers?: unknown }

function peersOf(value: unknown): LivePeer[] {
  if (!Array.isArray(value)) return [];
  return value.filter((peer): peer is LivePeer =>
    !!peer && typeof peer === "object" && typeof (peer as LivePeer).id === "string" && typeof (peer as LivePeer).name === "string");
}

export function LiveWith({ pageId }: { pageId: string }) {
  const t = useT();
  const [peers, setPeers] = useState<LivePeer[]>([]);
  useEffect(() => {
    const onPresence = (event: Event) => {
      const detail = (event as CustomEvent<PresenceDetail>).detail;
      if (detail?.pageId !== pageId) return;
      setPeers(peersOf(detail.peers));
    };
    window.addEventListener("gumply:live-peers", onPresence);
    setPeers([]);
    return () => window.removeEventListener("gumply:live-peers", onPresence);
  }, [pageId]);
  const text = liveWithText(peers, t);
  if (!text) return null;
  return (
    <p className="page-live-with" role="status" data-testid="live-with">
      {text}
    </p>
  );
}
