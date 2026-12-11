/** One cross-context refresh lock for the rotating OIDC refresh token. */
export const REFRESH_LOCK = "gumply:oidc-refresh";

export async function withRefreshLock<T>(run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : (navigator as unknown as { locks?: LockManager }).locks;
  if (!locks?.request) return run();
  return locks.request(REFRESH_LOCK, run) as Promise<T>;
}
