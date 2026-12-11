/** Device-link states on the sync bridge, and the request waiting for this device's approval. */
import type { SyncEvent, SyncState } from "./sync-bridge.js";

export type LinkState = SyncState & { kind: "link" };

/** spec/sync-device-link §3: a request lives for 5 minutes. */
export const LINK_REQUEST_MS = 5 * 60_000;

export function isLinkState(state: SyncEvent | null | undefined): state is LinkState {
  return Boolean(state && state.kind === "link");
}

/** The request if it can still be approved. The server sends no event when one expires. */
export function openLinkRequest(request: LinkState | null, now: number): LinkState | null {
  if (!request?.requestedAt) return request;
  return now - Date.parse(request.requestedAt) < LINK_REQUEST_MS ? request : null;
}
