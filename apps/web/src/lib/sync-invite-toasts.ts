/** U8 follow-up: announce each new shared-vault invitation once, across reloads. */
export interface InviteFact { id: string; inviterEmail?: string | null }

const KEY = "gumply.sync.announced-invites.v1";
const MAX = 200;

export interface AnnounceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function loadAnnouncedInvites(storage: AnnounceStorage | null): string[] {
  if (!storage) return [];
  try {
    const raw = JSON.parse(storage.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** Returns the invitations not announced yet, and remembers all of them. */
export function announceNewInvites(invites: readonly InviteFact[], storage: AnnounceStorage | null): InviteFact[] {
  const known = new Set(loadAnnouncedInvites(storage));
  const fresh = invites.filter((invite) => !known.has(invite.id));
  if (fresh.length === 0 || !storage) return fresh;
  for (const invite of fresh) known.add(invite.id);
  try {
    storage.setItem(KEY, JSON.stringify([...known].slice(-MAX)));
  } catch {
    // A full/blocked storage must not stop the toast; it may repeat later.
  }
  return fresh;
}

/** Nit a: a vault "off" event clears the sharing surface's vault id. */
export function vaultIdAfter(event: { kind?: string; state?: unknown } | null | undefined, current: string | undefined): string | undefined {
  if (event?.kind === "vault" && event.state === "off") return undefined;
  return current;
}
