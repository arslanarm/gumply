/** Public configuration of the browser's sync sign-in (B8). */
export interface BrowserAuthConfig {
  issuer: string;
  clientId: string;
  /** Same origin in production; a test server in e2e. */
  syncBaseUrl: string;
}

export interface StoredAuthConfig {
  issuer?: string;
  clientId?: string;
  apiUrl?: string;
}

declare const __GUMPLY_AUTH_OVERRIDES__: boolean;

const CONFIG_KEY = "gumply:auth-config";

function stored(): StoredAuthConfig | null {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    return raw ? (JSON.parse(raw) as StoredAuthConfig) : null;
  } catch {
    return null;
  }
}

function env(): Record<string, string | undefined> {
  return (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
}

/**
 * A localStorage override is a **dev/test** hook only. In a production build it
 * would let any prior script/extensions on the origin redirect every future
 * sign-in to their own issuer, so it is ignored there.
 */
export function overridesAllowed(environment: Record<string, string | undefined> = env()): boolean {
  return Boolean(environment.DEV) || environment.VITE_GUMPLY_E2E === "1";
}

/** Pure resolver (unit-tested): production ignores stored overrides entirely. */
export function resolveAuthConfig(
  environment: Record<string, string | undefined>,
  override: StoredAuthConfig | null,
  allowOverride: boolean,
): BrowserAuthConfig {
  const use = allowOverride ? override : null;
  return {
    issuer: environment.VITE_GUMPLY_ISSUER ?? use?.issuer ?? "https://auth.gumply.plony.kz",
    clientId: environment.VITE_GUMPLY_CLIENT_ID ?? use?.clientId ?? "",
    syncBaseUrl: environment.VITE_GUMPLY_SYNC_API ?? use?.apiUrl ?? window.location.origin,
  };
}

export function authConfig(): BrowserAuthConfig {
  const environment = env();
  // A build-time constant: production builds fold this to false and drop the
  // localStorage override path (and its key string) from the bundle.
  return resolveAuthConfig(environment, __GUMPLY_AUTH_OVERRIDES__ ? stored() : null, __GUMPLY_AUTH_OVERRIDES__);
}

export function isSignInConfigured(): boolean {
  return authConfig().clientId.trim() !== "";
}

/** Forget this browser also drops any dev/test override. */
export function clearStoredAuthConfig(): void {
  if (!__GUMPLY_AUTH_OVERRIDES__) return;
  try {
    localStorage.removeItem(CONFIG_KEY);
  } catch {
    // ignore
  }
}
