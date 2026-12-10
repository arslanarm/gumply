/**
 * #8f59xcxa: after a live session, this device's History names the devices the page was edited
 * with ("Live with Desktop"). The names are the ones the peers' decrypted frames carried
 * (`LiveSessions.peers()`), formatted like every other synced version (A1's `formatDevice`:
 * another person's device reads "<device> (<person>)").
 */
import { formatDevice } from "@gumply/sync-engine/device-label";
import type { LivePeer } from "./live-sessions.js";

export interface RecordLiveSessionInput {
  path: string;
  peers: readonly LivePeer[];
  ownAccount: string;
  personNameFor?: (account: string) => string | undefined;
  /** Let the renderer's autosave land the session's final bytes first. */
  flush?: () => Promise<void>;
  /** The vault store's `saveLiveVersion`. */
  save: (input: { path: string; client: string }) => Promise<boolean>;
}

/** The "client" a live version stores: each other device once, formatted, in the order seen. */
export function liveClient(peers: readonly LivePeer[], ownAccount: string, personNameFor?: (account: string) => string | undefined): string {
  return [...new Set(peers.map((peer) => formatDevice(peer.account, peer.deviceName, ownAccount, personNameFor)))].join(", ");
}

/** Save the live version; false when there was nobody else or the page is gone. */
export async function recordLiveSession(input: RecordLiveSessionInput): Promise<boolean> {
  if (input.peers.length === 0) return false;
  await input.flush?.();
  return input.save({ path: input.path, client: liveClient(input.peers, input.ownAccount, input.personNameFor) });
}
