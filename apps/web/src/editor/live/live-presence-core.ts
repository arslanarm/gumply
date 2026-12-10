/** L-U1: presence text and a stable colour per device (no server, no secrets). */
export interface LivePeer { id: string; name: string }

const PALETTE = ["#5B8DEF", "#C86DD7", "#E8833A", "#2AA876", "#E05B6D", "#7A6FF0", "#C49A2A"];

/** Same device → same colour for the whole session (and across a reset). */
export function deviceColor(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  return PALETTE[Math.abs(hash) % PALETTE.length]!;
}

export function liveWithText(
  peers: readonly LivePeer[],
  t: (key: any, args?: Record<string, string | number>) => string,
): string | null {
  if (peers.length === 0) return null;
  const first = peers[0]!;
  if (peers.length === 1) return t("settings.live.withOne", { name: first.name });
  return t("settings.live.withMore", { name: first.name, count: peers.length - 1 });
}
