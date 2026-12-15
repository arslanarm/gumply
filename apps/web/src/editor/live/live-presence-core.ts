/** L-U1: presence text and a stable colour per device (no server, no secrets). */
export interface LivePeer { id: string; name: string }

const PALETTE = ["#5B8DEF", "#C86DD7", "#E8833A", "#2AA876", "#E05B6D", "#7A6FF0", "#C49A2A"];

/** Same device → same colour for the whole session (and across a reset). */
export function deviceColor(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  return PALETTE[Math.abs(hash) % PALETTE.length]!;
}

const LAST = new Map<string, LivePeer[]>();

/** The last presence per page, so a header mounted after the event still shows it. */
export function rememberPeers(pageId: string, peers: readonly LivePeer[]): void {
  LAST.set(pageId, [...peers]);
}

export function rememberedPeers(pageId: string): LivePeer[] {
  return LAST.get(pageId) ?? [];
}

export function liveWithText(
  allPeers: readonly LivePeer[],
  t: (key: any, args?: Record<string, string | number>) => string,
): string | null {
  if (allPeers.length === 0) return null;
  // Until awareness (the only authoritative name) arrives, never show a raw id.
  const unnamed = t("live.anotherDevice", {});
  const peers = allPeers.map((peer) => ({ ...peer, name: peer.name.trim() || unnamed }));
  // Named peers first, so "Live with Laptop and 1 more" beats "another device and 1 more".
  peers.sort((a, b) => Number(a.name === unnamed) - Number(b.name === unnamed));
  const first = peers[0]!;
  if (peers.length === 1) return t("live.withOne", { name: first.name });
  return t("live.withMore", { name: first.name, count: peers.length - 1 });
}

/** Only awareness clients new in this update take the sender's name/colour;
 * existing client ids keep theirs (three devices must not relabel each other). */
export function learnAwarenessPeers(
  before: ReadonlySet<number>,
  ids: Iterable<number>,
  deviceName: string,
  deviceKey: string,
  peerNames: Map<number, string>,
  peerColors: Map<number, string>,
): void {
  for (const id of ids) {
    if (before.has(id)) continue;
    peerNames.set(id, deviceName);
    peerColors.set(id, deviceColor(deviceKey));
  }
}

export interface LivePageState { active: boolean; offline: boolean; readOnly: boolean; connecting?: boolean; outside?: { copyPath: string } | null }
const PAGE_STATE = new Map<string, LivePageState>();
export function rememberLivePageState(pageId: string, state: LivePageState): void { PAGE_STATE.set(pageId, state); }
export function rememberedLivePageState(pageId: string): LivePageState {
  return PAGE_STATE.get(pageId) ?? { active: false, offline: false, readOnly: false, connecting: false };
}

/**
 * #kzkvfbg7: an open live page took a new id (renamed, here or on another device) and its editor
 * goes on: its live state and its peers are the new id's now, and are told under it.
 */
export function carryLivePage(from: string, to: string): void {
  const state = PAGE_STATE.get(from);
  const peers = LAST.get(from);
  PAGE_STATE.delete(from);
  LAST.delete(from);
  if (state) {
    PAGE_STATE.set(to, state);
    window.dispatchEvent(new CustomEvent("gumply:live-page-state", { detail: { pageId: to, ...state } }));
  }
  if (peers) {
    LAST.set(to, peers);
    window.dispatchEvent(new CustomEvent("gumply:live-peers", { detail: { pageId: to, peers } }));
  }
}
