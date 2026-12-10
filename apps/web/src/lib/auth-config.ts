/** Public configuration of the browser's sync sign-in (B8). */
export interface BrowserAuthConfig {
  issuer: string;
  clientId: string;
  /** Same origin in production; a test server in e2e. */
  syncBaseUrl: string;
}

interface StoredConfig {
  issuer?: string;
  clientId?: string;
  apiUrl?: string;
}

const CONFIG_KEY = "gumply:auth-config";

function stored(): StoredConfig {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    return raw ? (JSON.parse(raw) as StoredConfig) : {};
  } catch {
    return {};
  }
}

function env(): Record<string, string | undefined> {
  return (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
}

export function authConfig(): BrowserAuthConfig {
  const overrides = stored();
  return {
    issuer: env().VITE_GUMPLY_ISSUER ?? overrides.issuer ?? "https://auth.gumply.plony.kz",
    clientId: env().VITE_GUMPLY_CLIENT_ID ?? overrides.clientId ?? "",
    syncBaseUrl: env().VITE_GUMPLY_SYNC_API ?? overrides.apiUrl ?? window.location.origin,
  };
}

export function isSignInConfigured(): boolean {
  return authConfig().clientId.trim() !== "";
}
