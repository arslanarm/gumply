/**
 * B8 step 1: browser OIDC Authorization Code + PKCE with a redirect transport.
 *
 * The desktop client (apps/desktop/src/sync-auth.ts) uses a loopback listener;
 * here the browser leaves the page for the issuer and comes back to
 * `/auth/callback`. The transient PKCE state lives in **sessionStorage**; only
 * the refresh token and identity are persisted (IndexedDB, or memory-only in
 * "shared computer" mode). **The access token stays in memory.** Nothing is
 * kept in localStorage.
 */
import { createRemoteJWKSet, jwtVerify } from "jose";

export class BrowserAuthError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "BrowserAuthError";
  }
}

/** What the store persists: no access token, no expiry. */
export interface PersistedSession {
  issuer: string;
  clientId: string;
  accountId: string;
  refreshToken?: string;
  idToken?: string;
}

/** What the app sees while the tab is open. */
export interface BrowserSession extends PersistedSession {
  accessToken: string;
  /** Unix ms after which the access token should be refreshed. */
  expiresAt: number;
}

export interface BrowserTokenStore {
  load(): Promise<PersistedSession | null>;
  save(session: PersistedSession): Promise<void>;
  clear(): Promise<void>;
}

export interface Discovery {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

export type FetchLike = typeof fetch;

export interface BrowserAuthOptions {
  issuer: string;
  clientId: string;
  /** The page's own callback, e.g. `${origin}/auth/callback`. */
  redirectUri: string;
  scopes?: readonly string[];
  resource?: string;
  store: BrowserTokenStore;
  /**
   * "Shared computer": no `offline_access`, no refresh token kept anywhere,
   * and the store should be the memory one.
   */
  sharedComputer?: boolean;
  fetch?: FetchLike;
  now?: () => number;
  /** PKCE/state/nonce for the round trip; defaults to sessionStorage. */
  transient?: Storage;
  /** Defaults to assigning `location.href` (tests pass a spy). */
  navigate?: (url: string) => void;
}

export interface Pkce {
  verifier: string;
  challenge: string;
}

const encoder = new TextEncoder();
const TRANSIENT_KEY = "gumply:oidc-attempt";
const DEFAULT_SCOPES = ["openid", "offline_access"] as const;
const KNOWN_CALLBACK_ERRORS = new Set(["access_denied", "login_required", "consent_required", "interaction_required"]);

export function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** RFC 7636 S256: BASE64URL(SHA-256(ASCII(verifier))). */
export async function codeChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
  return base64Url(new Uint8Array(digest));
}

export async function createPkce(): Promise<Pkce> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64Url(bytes);
  return { verifier, challenge: await codeChallengeS256(verifier) };
}

export function randomSecret(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(16)));
}

export interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  state: string;
  nonce: string;
  codeChallenge: string;
  resource?: string;
}

export function buildAuthorizeUrl(authorizationEndpoint: string, params: AuthorizeParams): string {
  const url = new URL(authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scopes.join(" "));
  if (params.scopes.includes("offline_access")) url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", params.state);
  url.searchParams.set("nonce", params.nonce);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (params.resource) url.searchParams.set("resource", params.resource);
  return url.toString();
}

function persisted(session: BrowserSession): PersistedSession {
  const { accessToken: _accessToken, expiresAt: _expiresAt, ...rest } = session;
  return rest;
}

async function postForm(fetchImpl: FetchLike, url: string, form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { status: response.status, body };
}

function readTokens(body: Record<string, unknown>, requireIdToken: boolean): { accessToken: string; refreshToken?: string; idToken?: string; expiresIn: number } {
  if (typeof body.access_token !== "string" || body.access_token.length === 0) throw new BrowserAuthError("token_exchange_failed");
  if (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer") throw new BrowserAuthError("token_exchange_failed");
  const idToken = typeof body.id_token === "string" && body.id_token.length > 0 ? body.id_token : undefined;
  if (requireIdToken && !idToken) throw new BrowserAuthError("token_exchange_failed");
  const expiresIn = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) ? Math.max(0, body.expires_in) : 3600;
  return {
    accessToken: body.access_token,
    expiresIn,
    ...(idToken ? { idToken } : {}),
    ...(typeof body.refresh_token === "string" && body.refresh_token.length > 0 ? { refreshToken: body.refresh_token } : {}),
  };
}

interface Attempt {
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
}

async function withRefreshLock<T>(run: () => Promise<T>): Promise<T> {
  const locks = (typeof navigator === "undefined" ? undefined : (navigator as unknown as { locks?: LockManager }).locks);
  if (!locks?.request) return run();
  return locks.request("gumply:oidc-refresh", run) as Promise<T>;
}

export class BrowserAuth {
  private discoveryCache: Discovery | null = null;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly scopes: readonly string[];
  private readonly transient: Storage | null;
  private readonly navigate: (url: string) => void;
  /** The access token lives only here (never in the store). */
  private live: BrowserSession | null = null;

  constructor(private readonly options: BrowserAuthOptions) {
    // Bind the browser fetch: calling an unbound `fetch` as a method throws
    // "Illegal invocation" in Chromium.
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? Date.now;
    this.transient = options.transient ?? (typeof sessionStorage === "undefined" ? null : sessionStorage);
    this.navigate = options.navigate ?? ((url) => window.location.assign(url));
    const scopes = options.scopes ?? DEFAULT_SCOPES;
    this.scopes = options.sharedComputer ? scopes.filter((scope) => scope !== "offline_access") : scopes;
  }

  async discover(): Promise<Discovery> {
    if (this.discoveryCache) return this.discoveryCache;
    const expected = this.options.issuer.replace(/\/+$/, "");
    const url = `${expected}/.well-known/openid-configuration`;
    const response = await this.fetchImpl(url, { headers: { accept: "application/json" } });
    if (!response.ok) throw new BrowserAuthError("discovery_failed");
    const body = (await response.json()) as Record<string, unknown>;
    const required = (key: string): string => {
      const value = body[key];
      if (typeof value !== "string" || value.length === 0) throw new BrowserAuthError("discovery_failed");
      return value;
    };
    const issuer = required("issuer");
    // OIDC Discovery §4.3: the document's issuer must match exactly.
    if (issuer.replace(/\/+$/, "") !== expected) throw new BrowserAuthError("issuer_mismatch");
    this.discoveryCache = {
      issuer,
      authorizationEndpoint: required("authorization_endpoint"),
      tokenEndpoint: required("token_endpoint"),
      jwksUri: required("jwks_uri"),
    };
    return this.discoveryCache;
  }

  async signIn(): Promise<void> {
    const discovery = await this.discover();
    const pkce = await createPkce();
    const attempt: Attempt = {
      state: randomSecret(),
      nonce: randomSecret(),
      verifier: pkce.verifier,
      redirectUri: this.options.redirectUri,
    };
    this.transient?.setItem(TRANSIENT_KEY, JSON.stringify(attempt));
    this.navigate(
      buildAuthorizeUrl(discovery.authorizationEndpoint, {
        clientId: this.options.clientId,
        redirectUri: attempt.redirectUri,
        scopes: this.scopes,
        state: attempt.state,
        nonce: attempt.nonce,
        codeChallenge: pkce.challenge,
        ...(this.options.resource ? { resource: this.options.resource } : {}),
      }),
    );
  }

  private takeAttempt(): Attempt {
    const raw = this.transient?.getItem(TRANSIENT_KEY);
    this.transient?.removeItem(TRANSIENT_KEY);
    if (!raw) throw new BrowserAuthError("no_attempt");
    try {
      return JSON.parse(raw) as Attempt;
    } catch {
      throw new BrowserAuthError("no_attempt");
    }
  }

  async handleCallback(search: string): Promise<BrowserSession> {
    const attempt = this.takeAttempt();
    const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    const error = params.get("error");
    if (error) {
      // Never surface an issuer-supplied string as a code.
      throw new BrowserAuthError(KNOWN_CALLBACK_ERRORS.has(error) ? error : "sign_in_failed");
    }
    if ((params.get("state") ?? "") !== attempt.state) throw new BrowserAuthError("state_mismatch");
    const code = params.get("code");
    if (!code) throw new BrowserAuthError("no_code");
    const discovery = await this.discover();
    const { status, body } = await postForm(this.fetchImpl, discovery.tokenEndpoint, {
      grant_type: "authorization_code",
      code,
      redirect_uri: attempt.redirectUri,
      client_id: this.options.clientId,
      code_verifier: attempt.verifier,
    });
    if (status !== 200) throw new BrowserAuthError("token_exchange_failed");
    const tokens = readTokens(body, true);
    const { subject } = await this.verifyIdToken(tokens.idToken!, discovery, attempt.nonce);
    const session: BrowserSession = {
      issuer: this.options.issuer,
      clientId: this.options.clientId,
      accountId: subject,
      accessToken: tokens.accessToken,
      expiresAt: this.now() + tokens.expiresIn * 1000,
      // Shared computer: keep no refresh token, even if the issuer sent one.
      ...(!this.options.sharedComputer && tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
    };
    this.live = session;
    await this.options.store.save(persisted(session));
    return session;
  }

  private async verifyIdToken(idToken: string, discovery: Discovery, nonce: string): Promise<{ subject: string }> {
    try {
      const { payload } = await jwtVerify(idToken, createRemoteJWKSet(new URL(discovery.jwksUri)), {
        issuer: discovery.issuer,
        audience: this.options.clientId,
        algorithms: ["RS256", "PS256", "ES256", "EdDSA"],
        requiredClaims: ["sub", "iss", "aud", "exp"],
        clockTolerance: 5,
      });
      if (typeof payload.sub !== "string" || payload.sub.length === 0) throw new BrowserAuthError("no_subject");
      if (payload.nonce !== nonce) throw new BrowserAuthError("nonce_mismatch");
      return { subject: payload.sub };
    } catch (error) {
      if (error instanceof BrowserAuthError) throw error;
      throw new BrowserAuthError("id_token_invalid");
    }
  }

  /** The live session, refreshed if the access token is (nearly) expired. */
  async current(): Promise<BrowserSession | null> {
    if (this.live && this.live.expiresAt - this.now() > 30_000) return { ...this.live };
    const stored = await this.options.store.load();
    if (!stored) return null;
    if (!stored.refreshToken) return null; // cannot get a new access token
    return this.refresh();
  }

  async refresh(): Promise<BrowserSession> {
    return withRefreshLock(async () => {
      // Re-read inside the lock: another tab may have rotated the token already.
      const stored = await this.options.store.load();
      if (!stored?.refreshToken) throw new BrowserAuthError("needs_signin");
      const discovery = await this.discover();
      const { status, body } = await postForm(this.fetchImpl, discovery.tokenEndpoint, {
        grant_type: "refresh_token",
        refresh_token: stored.refreshToken,
        client_id: this.options.clientId,
      });
      if (status !== 200) {
        const code = typeof body.error === "string" ? body.error : "";
        // Only a definitively invalid grant ends the session; a 5xx/429 is transient.
        if (status === 400 && code === "invalid_grant") {
          await this.options.store.clear();
          this.live = null;
          throw new BrowserAuthError("refresh_failed");
        }
        throw new BrowserAuthError("refresh_transient");
      }
      const tokens = readTokens(body, false);
      // A refreshed id_token is not verified here, so it is not stored.
      const next: BrowserSession = {
        ...stored,
        accessToken: tokens.accessToken,
        expiresAt: this.now() + tokens.expiresIn * 1000,
        ...(!this.options.sharedComputer && tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      };
      this.live = next;
      await this.options.store.save(persisted(next));
      return next;
    });
  }

  async signOut(): Promise<void> {
    this.transient?.removeItem(TRANSIENT_KEY);
    this.live = null;
    await this.options.store.clear();
  }
}
