/**
 * Desktop sign-in for Gumply Sync (plan/sync §5, C2).
 *
 * OIDC Authorization Code with PKCE (S256), `state` and `nonce`, opened in the
 * system browser, redirected to a one-shot loopback listener (RFC 8252). Tokens
 * live only in the main process, in a TokenStore (the app uses `safeStorage`);
 * nothing here returns a token. This module is plain Node — no Electron import —
 * so PKCE, state/nonce and the listener are unit-tested.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRemoteJWKSet, jwtVerify } from "jose";

/** An auth failure with a short code; never carries a URL, token or issuer detail. */
export class SyncAuthError extends Error {
  constructor(readonly code: string, readonly reason?: string, readonly answered = false) {
    super(code);
    this.name = "SyncAuthError";
  }
}

/** What is persisted after a successful sign-in. Tokens never leave the main process. */
export interface StoredSession {
  issuer: string;
  clientId: string;
  accountId: string;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  /** Unix ms after which the access token should be refreshed. */
  expiresAt: number;
}

export interface TokenStore {
  load(): Promise<StoredSession | null>;
  save(session: StoredSession): Promise<void>;
  clear(): Promise<void>;
}

/** The only sign-in state any UI may see. */
export interface SyncStatus {
  signedIn: boolean;
  accountId?: string;
  /** Why a signed-in session was ended: only the reason, never a token. */
  signOutReason?: string;
  /** The issuer answered but refreshes kept failing: ask for a fresh sign-in. */
  needsRenewal?: boolean;
}

export type FetchLike = typeof fetch;

export interface SyncAuthOptions {
  /** The identity server's issuer URL, e.g. `https://auth.example`. */
  issuer: string;
  /** The public client registered for the desktop app. */
  clientId: string;
  /** Defaults to `openid offline_access` so a refresh token is issued. */
  scopes?: string[];
  /** RFC 8707 resource indicator: the sync API audience (optional). */
  resource?: string;
  /** Opens a URL in the system browser. */
  openExternal(url: string): void | Promise<void>;
  store: TokenStore;
  fetch?: FetchLike;
  now?: () => number;
  /** The loopback wait; five minutes (RFC 8252) unless a test lowers it. */
  callbackTimeoutMs?: number;
  /** Receives short event codes only. */
  log?: (code: string) => void;
  /** L2: the OS keyring backend's name, logged once at sign-in (no secrets). */
  storageBackend?: () => string;
}

export interface Discovery {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  revocationEndpoint?: string;
}

export interface Pkce {
  verifier: string;
  challenge: string;
}

export function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** RFC 7636 S256: `BASE64URL(SHA256(ASCII(verifier)))`. */
export function codeChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function createPkce(): Pkce {
  const verifier = base64Url(randomBytes(32));
  return { verifier, challenge: codeChallengeS256(verifier) };
}

/** Constant-time comparison for a state value or a nonce. */
export function sameSecret(expected: string | undefined, actual: string | undefined): boolean {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function assertCallbackState(expected: string, actual: string | undefined): void {
  if (!sameSecret(expected, actual)) throw new SyncAuthError("state_mismatch");
}

export function assertIdTokenNonce(expected: string, actual: string | undefined): void {
  if (!sameSecret(expected, actual)) throw new SyncAuthError("nonce_mismatch");
}

export interface AuthorizeUrlParams {
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  state: string;
  nonce: string;
  codeChallenge: string;
  resource?: string;
}

/** Build the authorize URL; `authorization_endpoint` comes from discovery. */
export function buildAuthorizeUrl(authorizationEndpoint: string, params: AuthorizeUrlParams): string {
  const url = new URL(authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scopes.join(" "));
  // Refresh tokens are only issued for offline_access together with consent.
  if (params.scopes.includes("offline_access")) url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", params.state);
  url.searchParams.set("nonce", params.nonce);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (params.resource) url.searchParams.set("resource", params.resource);
  return url.toString();
}

export interface CallbackParams {
  code?: string;
  state?: string;
  error?: string;
  /** RFC 9207 issuer identifier, when the issuer sends one. */
  iss?: string;
}

export interface Loopback {
  redirectUri: string;
  waitForCallback(): Promise<CallbackParams>;
  close(): Promise<void>;
}

/**
 * One-shot HTTP listener on a random 127.0.0.1 port (RFC 8252). It answers the
 * first `/callback` request with a tiny close-your-browser page, then closes.
 */
export async function startLoopback(callbackPath = "/callback", expectedState?: string): Promise<Loopback> {
  let settle!: (value: CallbackParams) => void;
  let fail!: (error: unknown) => void;
  const received = new Promise<CallbackParams>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });

  const server: Server = createServer((request, response) => {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      response.statusCode = 400;
      response.end();
      return;
    }
    if (request.method !== "GET" || url.pathname !== callbackPath) {
      response.statusCode = 404;
      response.end();
      return;
    }
    const state = url.searchParams.get("state") ?? undefined;
    // A stray local request must not consume the one callback: answer 400 and
    // keep waiting for the one with our state.
    if (expectedState !== undefined && !sameSecret(expectedState, state)) {
      response.statusCode = 400;
      response.setHeader("cache-control", "no-store");
      response.end("state mismatch");
      return;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "connection": "close",
    });
    response.end("<!doctype html><meta charset=utf-8><title>Gumply</title><p>You can close this window and return to Gumply.</p>");
    settle({
      code: url.searchParams.get("code") ?? undefined,
      state,
      error: url.searchParams.get("error") ?? undefined,
      iss: url.searchParams.get("iss") ?? undefined,
    });
  });
  server.on("error", fail);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
    server.listen(0, "127.0.0.1");
  });
  const address = server.address() as AddressInfo | null;
  if (!address || typeof address === "string") {
    server.close();
    throw new SyncAuthError("loopback_failed");
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return {
    redirectUri: `http://127.0.0.1:${address.port}${callbackPath}`,
    waitForCallback: () => received,
    close,
  };
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
}

/** HTTPS everywhere; plain HTTP only for a loopback endpoint (the test issuer). */
function requireUrl(value: unknown): string {
  if (typeof value !== "string") throw new SyncAuthError("bad_discovery");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SyncAuthError("bad_discovery");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new SyncAuthError("bad_discovery");
  }
  return value;
}

/** The configured issuer must be HTTPS unless it is a loopback test issuer. */
function assertIssuerScheme(issuer: string): void {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw new SyncAuthError("bad_issuer");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new SyncAuthError("insecure_issuer");
  }
}

export async function discover(issuer: string, doFetch: FetchLike): Promise<Discovery> {
  const response = await doFetch(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new SyncAuthError("discovery_failed");
  const body = (await response.json()) as Record<string, unknown>;
  // OIDC Discovery compares the issuer exactly; a trailing slash is a different value.
  if (typeof body.issuer !== "string" || body.issuer !== issuer) {
    throw new SyncAuthError("issuer_mismatch");
  }
  const discovery: Discovery = {
    issuer: body.issuer,
    authorizationEndpoint: requireUrl(body.authorization_endpoint),
    tokenEndpoint: requireUrl(body.token_endpoint),
    jwksUri: requireUrl(body.jwks_uri),
  };
  if (body.revocation_endpoint !== undefined) discovery.revocationEndpoint = requireUrl(body.revocation_endpoint);
  return discovery;
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  id_token?: unknown;
  token_type?: unknown;
  expires_in?: unknown;
  error?: unknown;
}

async function postForm(doFetch: FetchLike, url: string, form: Record<string, string>): Promise<{ status: number; body: TokenResponse }> {
  const response = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  });
  let body: TokenResponse = {};
  try {
    body = (await response.json()) as TokenResponse;
  } catch {
    body = {};
  }
  return { status: response.status, body };
}

interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Optional on refresh (OIDC Core §12.2); required from the code exchange. */
  idToken?: string;
  expiresIn: number;
}

function readTokens(body: TokenResponse, requireIdToken: boolean): TokenSet {
  if (typeof body.access_token !== "string" || body.access_token.length === 0) throw new SyncAuthError("token_exchange_failed");
  if (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer") {
    throw new SyncAuthError("token_exchange_failed");
  }
  const idToken = typeof body.id_token === "string" && body.id_token.length > 0 ? body.id_token : undefined;
  if (requireIdToken && !idToken) throw new SyncAuthError("token_exchange_failed");
  const expiresIn = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) ? Math.max(0, body.expires_in) : 3600;
  return {
    accessToken: body.access_token,
    expiresIn,
    ...(idToken ? { idToken } : {}),
    ...(typeof body.refresh_token === "string" && body.refresh_token.length > 0 ? { refreshToken: body.refresh_token } : {}),
  };
}

async function verifyIdToken(
  idToken: string,
  discovery: Discovery,
  clientId: string,
  nonce: string | null,
): Promise<{ subject: string; nonce?: string }> {
  const jwks = createRemoteJWKSet(new URL(discovery.jwksUri));
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: discovery.issuer,
    audience: clientId,
    algorithms: ["RS256", "PS256", "ES256", "EdDSA"],
    requiredClaims: ["sub", "iss", "aud", "exp"],
    clockTolerance: 5,
  });
  if (typeof payload.sub !== "string" || payload.sub.length === 0) throw new SyncAuthError("no_subject");
  const actualNonce = typeof payload.nonce === "string" ? payload.nonce : undefined;
  if (nonce !== null) assertIdTokenNonce(nonce, actualNonce);
  return { subject: payload.sub, ...(actualNonce ? { nonce: actualNonce } : {}) };
}

const REJECTED_ID_TOKEN_CODES = new Set([
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JWS_INVALID",
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWT_EXPIRED",
  "ERR_JWT_INVALID",
  "ERR_JWK_INVALID",
  "ERR_JWKS_INVALID",
  "ERR_JOSE_ALG_NOT_ALLOWED",
]);

/** A real id_token failure (signature/claims/subject), not a transient fetch. */
function isRejectedIdTokenError(error: unknown): boolean {
  if (error instanceof SyncAuthError) {
    return error.code === "no_subject" || error.code === "nonce_mismatch";
  }
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && REJECTED_ID_TOKEN_CODES.has(code);
}

/** The desktop sign-in state machine. One instance per app process. */
export class SyncAuth {
  private readonly issuer: string;
  private readonly clientId: string;
  private readonly scopes: string[];
  private readonly resource: string | undefined;
  private readonly openExternal: (url: string) => void | Promise<void>;
  private readonly store: TokenStore;
  private readonly doFetch: FetchLike;
  private readonly now: () => number;
  private readonly callbackTimeoutMs: number;
  private readonly log: (code: string) => void;
  private readonly storageBackend: (() => string) | undefined;
  private discovery: Discovery | null = null;
  private refreshInFlight: Promise<StoredSession> | null = null;
  private deferredCount = 0;
  private firstDeferredAt: number | null = null;
  private nextRefreshAt = 0;
  private signOutReason: string | undefined;
  private answeredDeferrals = 0;
  private renewalRequired = false;
  private signInAttempt: { cancel: () => void } | null = null;

  constructor(options: SyncAuthOptions) {
    if (!options.issuer || !options.clientId) throw new Error("issuer and clientId are required");
    assertIssuerScheme(options.issuer);
    this.issuer = options.issuer;
    this.clientId = options.clientId;
    this.scopes = options.scopes ?? ["openid", "offline_access"];
    this.resource = options.resource;
    this.openExternal = options.openExternal;
    this.store = options.store;
    this.doFetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.callbackTimeoutMs = options.callbackTimeoutMs ?? 5 * 60 * 1000;
    this.log = options.log ?? (() => undefined);
    this.storageBackend = options.storageBackend;
  }

  private async endpoints(): Promise<Discovery> {
    this.discovery ??= await discover(this.issuer, this.doFetch);
    return this.discovery;
  }

  /**
   * One sign-in at a time: a second click cancels the first attempt (closing
   * its loopback) and starts a fresh browser flow. The superseded attempt
   * resolves quietly with the current status, so its timeout can never show
   * an error over a newer success.
   */
  async signIn(): Promise<SyncStatus> {
    this.signInAttempt?.cancel();
    return this.signInAttempted();
  }

  private async signInAttempted(): Promise<SyncStatus> {
    let cancelled = false;
    let cancel!: () => void;
    const superseded = new Promise<never>((_resolve, reject) => {
      cancel = () => {
        cancelled = true;
        reject(new SyncAuthError("sign_in_superseded"));
      };
    });
    // Nothing may have raced this yet when a second click cancels it: keep the
    // rejection handled so the main process never sees an unhandled rejection.
    superseded.catch(() => undefined);
    const attempt = { cancel };
    this.signInAttempt = attempt;
    this.log(`storage backend ${this.storageBackend?.() ?? "unknown"}`);
    try {
      const discovery = await this.endpoints();
      const pkce = createPkce();
      const state = base64Url(randomBytes(32));
      const nonce = base64Url(randomBytes(32));
      const loopback = await startLoopback("/callback", state);
      try {
        const authorizeUrl = buildAuthorizeUrl(discovery.authorizationEndpoint, {
          clientId: this.clientId,
          redirectUri: loopback.redirectUri,
          scopes: this.scopes,
          state,
          nonce,
          codeChallenge: pkce.challenge,
          ...(this.resource ? { resource: this.resource } : {}),
        });
        if (cancelled) {
          this.log("sign_in_superseded");
          return this.status();
        }
        await this.openExternal(authorizeUrl);

        const callback = await withTimeout(Promise.race([loopback.waitForCallback(), superseded]), this.callbackTimeoutMs);
        if (callback.iss !== undefined && callback.iss !== discovery.issuer) throw new SyncAuthError("issuer_mismatch");
        if (callback.error) throw new SyncAuthError("authorization_denied");
        if (!callback.code) throw new SyncAuthError("authorization_failed");
        assertCallbackState(state, callback.state);

        const { status, body } = await postForm(this.doFetch, discovery.tokenEndpoint, {
          grant_type: "authorization_code",
          code: callback.code,
          redirect_uri: loopback.redirectUri,
          client_id: this.clientId,
          code_verifier: pkce.verifier,
          ...(this.resource ? { resource: this.resource } : {}),
        });
        if (status !== 200) throw new SyncAuthError("token_exchange_failed");
        const tokens = readTokens(body, true);
        const { subject } = await verifyIdToken(tokens.idToken!, discovery, this.clientId, nonce);

        const session: StoredSession = {
          issuer: this.issuer,
          clientId: this.clientId,
          accountId: subject,
          accessToken: tokens.accessToken,
          ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
          expiresAt: this.now() + tokens.expiresIn * 1000,
          ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
        };
        try {
          await this.store.save(session);
          this.signOutReason = undefined;
          this.renewalRequired = false;
          this.answeredDeferrals = 0;
        } catch {
          throw new SyncAuthError("storage_unavailable");
        }
        this.log("signed_in");
        return { signedIn: true, accountId: subject };
      } finally {
        await loopback.close();
      }
    } catch (error) {
      const code = error instanceof SyncAuthError ? error.code : "sign_in_failed";
      if (cancelled || code === "sign_in_superseded") {
        // A newer click owns the UI now; log only, never surface a stale error.
        this.log("sign_in_superseded");
        return this.status();
      }
      this.log(`sign_in_failed:${code}`);
      throw error instanceof SyncAuthError ? error : new SyncAuthError(code);
    } finally {
      if (this.signInAttempt === attempt) this.signInAttempt = null;
    }
  }

  /** Sign-in state for the UI: never a token. Refreshes an expired access token. */
  async status(): Promise<SyncStatus> {
    const current = await this.currentSession();
    if (current) return { signedIn: true, accountId: current.session.accountId, ...(this.renewalRequired ? { needsRenewal: true } : {}) };
    return { signedIn: false, ...(this.signOutReason ? { signOutReason: this.signOutReason } : {}) };
  }

  /**
   * A usable access token for API calls, refreshed if needed; main process only.
   * `null` while offline with an expired token, without signing the user out.
   */
  async getAccessToken(): Promise<string | null> {
    const current = await this.currentSession();
    return current?.usable ? current.session.accessToken : null;
  }

  /** A user Retry bypasses the deferral backoff (still shares one refresh). */
  retry(): void {
    this.nextRefreshAt = 0;
  }

  /** Revoke what the issuer allows, then forget the session. */
  async signOut(): Promise<void> {
    const session = await this.store.load().catch(() => null);
    if (session) {
      try {
        const discovery = await this.endpoints();
        if (discovery.revocationEndpoint) {
          const token = session.refreshToken ?? session.accessToken;
          await postForm(this.doFetch, discovery.revocationEndpoint, {
            token,
            token_type_hint: session.refreshToken ? "refresh_token" : "access_token",
            client_id: this.clientId,
          });
        }
      } catch {
        // Best-effort: signing out locally always succeeds.
      }
    }
    this.signOutReason = undefined;
    await this.store.clear();
    this.log("signed_out");
  }

  /**
   * `usable: false` means the stored session is still valid but its access
   * token cannot be refreshed right now (offline or issuer 5xx). That must not
   * sign the user out (plan/sync §3.1: sync keeps working offline).
   */
  private async currentSession(): Promise<{ session: StoredSession; usable: boolean } | null> {
    const session = await this.store.load();
    if (!session) return null;
    if (session.issuer !== this.issuer || session.clientId !== this.clientId) {
      await this.store.clear();
      return null;
    }
    if (session.expiresAt > this.now() + 30_000) return { session, usable: true };
    if (!session.refreshToken) {
      await this.store.clear();
      return null;
    }

    // Backoff after a deferral: do not hit the issuer on every status poll.
    if (this.now() < this.nextRefreshAt) return { session, usable: false };

    // One refresh in flight: concurrent status()/getAccessToken() calls share it,
    // so a rotating refresh token is not spent twice.
    this.refreshInFlight ??= this.refresh(session).finally(() => {
      this.refreshInFlight = null;
    });
    try {
      const next = await this.refreshInFlight;
      this.deferredCount = 0;
      this.firstDeferredAt = null;
      this.nextRefreshAt = 0;
      this.signOutReason = undefined;
      this.answeredDeferrals = 0;
      this.renewalRequired = false;
      return { session: next, usable: true };
    } catch (error) {
      const code = error instanceof SyncAuthError ? error.code : "refresh_unavailable";
      const reason = error instanceof SyncAuthError ? error.reason ?? error.code : "network";
      if (code === "refresh_rejected") {
        await this.store.clear();
        this.log("session_expired");
        return null;
      }
      // Transient: keep the keys and device, and retry with backoff forever.
      const now = this.now();
      this.deferredCount += 1;
      this.firstDeferredAt ??= now;
      this.log(`refresh_deferred:${reason}`);
      if (error instanceof SyncAuthError && error.answered) {
        // The issuer answered but refused repeatedly: keep the session, ask
        // for a fresh sign-in (the device keys stay).
        this.answeredDeferrals += 1;
        if (this.answeredDeferrals >= 3) this.renewalRequired = true;
      } else {
        this.answeredDeferrals = 0;
      }
      const backoff = Math.min(30_000 * 2 ** (this.deferredCount - 1), 10 * 60 * 1000);
      this.nextRefreshAt = now + backoff;
      return { session, usable: false };
    }
  }

  private async refresh(session: StoredSession): Promise<StoredSession> {
    let discovery: Discovery;
    try {
      discovery = await this.endpoints();
    } catch {
      throw new SyncAuthError("refresh_unavailable", "discovery_failed");
    }

    let result: { status: number; body: TokenResponse };
    try {
      result = await postForm(this.doFetch, discovery.tokenEndpoint, {
        grant_type: "refresh_token",
        refresh_token: session.refreshToken!,
        client_id: this.clientId,
        ...(this.resource ? { resource: this.resource } : {}),
      });
    } catch {
      // Network error: keep the session and try again later.
      throw new SyncAuthError("refresh_unavailable", "network");
    }

    if (result.status === 401) throw new SyncAuthError("refresh_rejected", "status_401");
    if (result.status === 400) {
      const oauth = typeof result.body.error === "string" ? result.body.error : undefined;
      if (oauth === "invalid_grant") throw new SyncAuthError("refresh_rejected", "invalid_grant");
      // The issuer answered with a refusal. Keep the session but count it
      // toward "sign-in needs renewing"; a proxy 400 with no OAuth error is
      // just transient.
      throw new SyncAuthError("refresh_unavailable", oauth ?? "status_400", Boolean(oauth));
    }
    if (result.status < 200 || result.status >= 300) throw new SyncAuthError("refresh_unavailable", `status_${result.status}`, true);

    const tokens = readTokens(result.body, false);
    let accountId = session.accountId;
    if (tokens.idToken) {
      let verified: { subject: string };
      try {
        verified = await verifyIdToken(tokens.idToken, discovery, this.clientId, null);
      } catch (error) {
        // A JWKS fetch failure or timeout is transient: keep the session and
        // retry later. Only a real signature/claim/subject failure signs out.
        if (isRejectedIdTokenError(error)) throw new SyncAuthError("refresh_rejected", "id_token_rejected");
        throw new SyncAuthError("refresh_unavailable", "id_token_unverified");
      }
      if (verified.subject !== session.accountId) throw new SyncAuthError("refresh_rejected", "id_token_subject");
      accountId = verified.subject;
    }

    const next: StoredSession = {
      ...session,
      accountId,
      accessToken: tokens.accessToken,
      expiresAt: this.now() + tokens.expiresIn * 1000,
      ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    };
    try {
      await this.store.save(next);
    } catch {
      // The issuer may already have spent the old refresh token; do not treat
      // this as a rejected session. Keep it and retry the refresh later.
      throw new SyncAuthError("refresh_unavailable", "store_failed", true);
    }
    return next;
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new SyncAuthError("callback_timeout")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
