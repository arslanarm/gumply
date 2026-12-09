/**
 * Gumply Sync server settings (L1): packaged builds use the owner's production
 * endpoints, while the `GUMPLY_SYNC_*` env overrides are a dev/e2e convenience.
 * The client id is minted by the owner at deploy; until it is set, sync is off
 * in packaged builds (no bridge, no preload, no menu).
 */
export interface SyncServerConfig {
  issuer: string;
  apiUrl: string;
  clientId: string;
  resource?: string;
}

/** Built-in production values, public names only (the deploy is private). */
export const PRODUCTION_SYNC_CONFIG: Readonly<SyncServerConfig> = Object.freeze({
  issuer: "https://auth.gumply.plony.kz",
  apiUrl: "https://gumply.plony.kz",
  // The Zitadel app's public OAuth client id (not a secret).
  clientId: "403246021825593348",
});

/** The dev sign-in's long-standing default when the env does not name one. */
export const DEV_DEFAULT_CLIENT_ID = "gumply-desktop";

export interface SyncConfigInput {
  isDev: boolean;
  env: Record<string, string | undefined>;
}

/** Packaged builds ignore the env; dev honours `GUMPLY_SYNC_*` overrides. */
export function resolveSyncConfig({ isDev, env }: SyncConfigInput): SyncServerConfig {
  if (!isDev) return { ...PRODUCTION_SYNC_CONFIG };
  const resource = env.GUMPLY_SYNC_RESOURCE;
  return {
    issuer: env.GUMPLY_SYNC_ISSUER ?? "",
    apiUrl: env.GUMPLY_SYNC_API_URL ?? "",
    clientId: env.GUMPLY_SYNC_CLIENT_ID ?? DEV_DEFAULT_CLIENT_ID,
    ...(resource ? { resource } : {}),
  };
}

/**
 * Sign-in is available when there is an issuer and a client id. A packaged
 * build's empty client id means "not deployed yet", so sync stays off. The API
 * URL is only needed for the engine, not for the sign-in screen.
 */
export function syncConfigured(config: SyncServerConfig): boolean {
  return config.issuer.trim() !== "" && config.clientId.trim() !== "";
}

/** The line a disabled sync writes into the log (after logging is open). */
export function syncDisabledLogLine(config: SyncServerConfig): string {
  return config.clientId.trim() === ""
    ? "sync: disabled (no client id)"
    : "sync: disabled (incomplete server config)";
}

/**
 * The plain-text token/key store is a dev/test escape hatch (no OS keyring).
 * A packaged build must never fall back to it.
 */
export function plainTextStoreAllowed(isDev: boolean, env: Record<string, string | undefined>): boolean {
  return isDev && env.GUMPLY_SYNC_PASSWORD_STORE === "basic";
}
