/** L-U1: "Live with <device>" in the page header while another device is here. */
import { useEffect, useState } from "react";
import { useT } from "../../i18n/index.js";
import { liveWithText, rememberPeers, rememberedPeers, type LivePeer } from "./live-presence-core.js";

interface PresenceDetail { pageId?: unknown; peers?: unknown }

function peersOf(value: unknown): LivePeer[] {
  if (!Array.isArray(value)) return [];
  return value.filter((peer): peer is LivePeer =>
    !!peer && typeof peer === "object" && typeof (peer as LivePeer).id === "string" && typeof (peer as LivePeer).name === "string");
}

export function LiveWith({ pageId }: { pageId: string }) {
  const t = useT();
  const [peers, setPeers] = useState<LivePeer[]>(() => rememberedPeers(pageId));
  useEffect(() => {
    const onPresence = (event: Event) => {
      const detail = (event as CustomEvent<PresenceDetail>).detail;
      if (detail?.pageId !== pageId) return;
      const next = peersOf(detail.peers);
      rememberPeers(pageId, next);
      setPeers(next);
    };
    window.addEventListener("gumply:live-peers", onPresence);
    setPeers(rememberedPeers(pageId));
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
