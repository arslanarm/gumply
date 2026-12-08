/** W3c: one serialised host per app, refreshed on account/setup changes. */
export interface HostRef {
  host: unknown;
  accountId: string;
  hasAccount: boolean;
}

export function createHostKeeper<T>(deps: {
  current: () => { host: T; accountId: string; hasAccount: boolean } | null;
  create: (accountId: string) => Promise<T | null>;
  close: (host: T) => Promise<void>;
  clear: () => void;
}): {
  ensure(accountId: string, hasAccount: boolean): Promise<void>;
  signOut(): Promise<void>;
} {
  let inFlight: Promise<void> | null = null;
  const keeper = {
    ensure(accountId: string, hasAccount: boolean): Promise<void> {
      // One ensure at a time; a later caller with another account is folded in,
      // which is safe because sign-out awaits the in-flight ensure first.
      if (inFlight) return inFlight;
      inFlight = (async () => {
        const current = deps.current();
        if (current && current.accountId === accountId && (!hasAccount || current.hasAccount)) return;
        if (current) await deps.close(current.host);
        await deps.create(accountId);
      })().finally(() => { inFlight = null; });
      return inFlight;
    },
    async signOut(): Promise<void> {
      if (inFlight) await inFlight;
      const current = deps.current();
      if (current) await deps.close(current.host);
      deps.clear();
    },
  };
  return keeper;
}
