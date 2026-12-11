/**
 * B10a: sign-in and device keys for the sync service, read inside the Engine
 * Worker. The page never passes key material; the Worker opens the same
 * origin's B8 IndexedDB stores and signs device sessions itself.
 */
import { SyncApiClient, SyncApiError, deviceSessionMessage } from "@gumply/sync-engine/client";
import type { BrowserKeyMaterial } from "../../lib/browser-keys.js";
import { createIndexedDbKeyStore, type BrowserKeyStore } from "../../lib/browser-keys.js";
import { createIndexedDbTokenStore } from "../../lib/browser-token-store.js";
import { withRefreshLock } from "../../lib/refresh-lock.js";
import type { BrowserTokenStore } from "../../lib/browser-auth.js";

export interface WorkerAuthConfig {
  issuer: string;
  clientId: string;
  apiUrl: string;
}

interface Discovery {
  tokenEndpoint: string;
}

const SESSION_SLACK_MS = 5 * 60 * 1000;

export class WorkerAuth {
  readonly client: SyncApiClient;
  private readonly tokens: BrowserTokenStore;
  private readonly keys: BrowserKeyStore;
  private accessToken: string | null = null;
  private accessExpiresAt = 0;
  private discovery: Discovery | null = null;
  private sessionInFlight: Promise<string> | null = null;
  private deviceName = "";

  constructor(private readonly config: WorkerAuthConfig) {
    this.tokens = createIndexedDbTokenStore();
    this.keys = createIndexedDbKeyStore();
    this.client = new SyncApiClient({
      baseUrl: () => config.apiUrl,
      getAccessToken: () => this.getAccessToken(),
      getDeviceSession: (force) => this.getDeviceSession(force),
    });
  }

  async accountId(): Promise<string> {
    return (await this.client.me()).accountId;
  }

  /** B10c: a fresh single-use WebSocket ticket. */
  async wsTicket(): Promise<string> {
    return (await this.client.wsTicket()).ticket;
  }

  /** B10c: 4401 — refresh the device session before minting a new ticket. */
  async refreshDeviceSession(): Promise<void> {
    await this.getDeviceSession(true);
  }

  async material(): Promise<BrowserKeyMaterial | null> {
    return this.keys.load();
  }

  async saveMaterial(material: BrowserKeyMaterial): Promise<void> {
    await this.keys.save(material);
    this.deviceName = material.deviceName;
  }

  async updateMaterial(change: (latest: BrowserKeyMaterial) => BrowserKeyMaterial): Promise<BrowserKeyMaterial> {
    return this.keys.update(change);
  }

  async getAccessToken(): Promise<string | null> {
    if (this.accessToken && this.accessExpiresAt - Date.now() > 30_000) return this.accessToken;
    // Same lock as the page: refresh tokens rotate, and page + Worker (or two
    // tabs) must not present the same token twice.
    return withRefreshLock(async () => {
      if (this.accessToken && this.accessExpiresAt - Date.now() > 30_000) return this.accessToken;
      // Re-read inside the lock; another context may have rotated it.
      const stored = await this.tokens.load();
      if (!stored?.refreshToken) return null;
      this.discovery ??= await this.discover();
      const response = await fetch(this.discovery.tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: stored.refreshToken,
          client_id: this.config.clientId,
        }).toString(),
      });
      if (!response.ok) {
        let code = "";
        try {
          code = String(((await response.json()) as { error?: unknown }).error ?? "");
        } catch {
          // not JSON
        }
        // Only a definitively invalid grant ends the session.
        if (response.status === 400 && code === "invalid_grant") await this.tokens.clear();
        this.accessToken = null;
        return null;
      }
      const body = (await response.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
      if (typeof body.access_token !== "string") return null;
      this.accessToken = body.access_token;
      this.accessExpiresAt = Date.now() + (typeof body.expires_in === "number" ? body.expires_in : 3600) * 1000;
      await this.tokens.save({
        ...stored,
        ...(typeof body.refresh_token === "string" ? { refreshToken: body.refresh_token } : {}),
      });
      return this.accessToken;
    });
  }

  private async discover(): Promise<Discovery> {
    const issuer = this.config.issuer.replace(/\/+$/, "");
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error("discovery_failed");
    const body = (await response.json()) as { issuer?: string; token_endpoint?: string };
    if (body.issuer?.replace(/\/+$/, "") !== issuer || typeof body.token_endpoint !== "string") throw new Error("issuer_mismatch");
    return { tokenEndpoint: body.token_endpoint };
  }

  private async openSession(force: boolean): Promise<string> {
    const material = await this.keys.load();
    if (!material?.deviceId) throw new SyncApiError(401, "not_set_up");
    if (!force && material.session && material.session.expiresAt > Date.now() + SESSION_SLACK_MS) {
      return material.session.token;
    }
    const challenge = await this.client.challenge(material.deviceId);
    const message = deviceSessionMessage(challenge.challenge, material.accountId, material.deviceId);
    const signature = new Uint8Array(
      await crypto.subtle.sign({ name: "Ed25519" }, material.deviceAuthPrivateKey, message as unknown as BufferSource),
    );
    const session = await this.client.openSession(material.deviceId, challenge.challenge, base64(signature));
    await this.keys.update((latest) => ({
      ...latest,
      session: { token: session.token, expiresAt: Date.parse(session.expiresAt) },
    }));
    return session.token;
  }

  deviceSession(force = false): Promise<string> {
    return this.getDeviceSession(force);
  }

  private getDeviceSession(force: boolean): Promise<string> {
    this.sessionInFlight ??= this.openSession(force).finally(() => {
      this.sessionInFlight = null;
    });
    return this.sessionInFlight;
  }

  /** The device label for commit authorship (saved material wins). */
  async name(): Promise<string> {
    if (this.deviceName) return this.deviceName;
    const material = await this.keys.load();
    this.deviceName = material?.deviceName ?? "Browser";
    return this.deviceName;
  }

  async signedIn(): Promise<boolean> {
    return (await this.getAccessToken()) !== null;
  }
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
