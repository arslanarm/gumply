/**
 * Main-process HTTP client for the S6 devices/keys API. Requests carry the
 * OIDC bearer plus the device session token; only this module and the setup
 * state machine ever see the token. Responses are typed, errors carry only a
 * status and an error code.
 */
import { bytesToBase64 } from "./encoding.js";

export class SyncApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = "SyncApiError";
  }
}

export interface SyncDevice {
  id: string;
  name: string;
  publicKey: string;
  authPublicKey: string;
  createdAt: string;
}

export interface DeviceSessionResult {
  token: string;
  expiresAt: string;
}

export interface SyncApiDeps {
  /** Known only after the in-process server starts, so it is a getter. */
  baseUrl: () => string;
  getAccessToken: () => Promise<string | null>;
  /** Returns a live device session; `force` opens a new one. */
  getDeviceSession: (force: boolean) => Promise<string>;
  fetch?: typeof fetch;
}

/** The exact string a device signs (mirrors the server; see spec/sync-device-link). */
export function deviceSessionMessage(challenge: string, accountId: string, deviceId: string): Uint8Array {
  return new TextEncoder().encode(`gumply-device-session/v1\n${challenge}\n${accountId}\n${deviceId}`);
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
  session?: boolean;
}

export class SyncApiClient {
  private readonly doFetch: typeof fetch;

  constructor(private readonly deps: SyncApiDeps) {
    // Bind the browser fetch: an unbound call as a method throws
    // "Illegal invocation" in Chromium.
    this.doFetch = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  private async request<T>(path: string, options: RequestOptions = {}, retried = false): Promise<T> {
    const token = await this.deps.getAccessToken();
    if (!token) throw new SyncApiError(401, "not_signed_in");
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.session) headers["x-gumply-device-session"] = await this.deps.getDeviceSession(false);

    const response = await this.doFetch(`${this.deps.baseUrl().replace(/\/+$/, "")}${path}`, {
      method: options.method ?? "GET",
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });

    let body: unknown = null;
    const text = await response.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    const code = (body as { error?: unknown } | null)?.error;

    if (response.status === 403 && code === "device_session_required" && options.session && !retried) {
      await this.deps.getDeviceSession(true);
      return this.request<T>(path, options, true);
    }
    if (!response.ok) {
      throw new SyncApiError(response.status, typeof code === "string" ? code : "request_failed");
    }
    return body as T;
  }

  /** The server's stable account id (not the OIDC subject); used in all bindings. */
  me(): Promise<{ accountId: string }> {
    return this.request("/api/me");
  }

  /** B10c: a one-time ticket for the browser WebSocket (never in a log). */
  wsTicket(): Promise<{ ticket: string }> {
    return this.request("/api/ws/ticket", { method: "POST", session: true });
  }

  registerDevice(name: string, publicKey: string, authPublicKey: string): Promise<SyncDevice> {
    return this.request<SyncDevice>("/api/devices", {
      method: "POST",
      body: { name, publicKey, authPublicKey },
    });
  }

  challenge(deviceId: string): Promise<{ challenge: string; expiresAt: string }> {
    return this.request(`/api/devices/${deviceId}/challenge`, { method: "POST" });
  }

  openSession(deviceId: string, challenge: string, signature: string): Promise<DeviceSessionResult> {
    return this.request(`/api/devices/${deviceId}/session`, {
      method: "POST",
      body: { challenge, signature },
    });
  }

  establishChallenge(deviceId: string): Promise<{ challengeId: string; serverEphemeralPub: string; nonce: string }> {
    return this.request(`/api/devices/${deviceId}/establish/challenge`, { method: "POST", session: true });
  }

  establishProof(deviceId: string, challengeId: string, response: string): Promise<{ established: boolean }> {
    return this.request(`/api/devices/${deviceId}/establish/proof`, {
      method: "POST",
      session: true,
      body: { challengeId, response },
    });
  }

  getAccountPublic(): Promise<{ publicKey: string | null }> {
    return this.request("/api/account/public-key");
  }

  putAccountPublic(publicKey: string): Promise<{ ok: true }> {
    return this.request("/api/account/public-key", { method: "PUT", session: true, body: { publicKey } });
  }

  getRecovery(): Promise<{ blob: string | null }> {
    return this.request("/api/account/recovery");
  }

  putRecovery(blob: string): Promise<{ ok: true }> {
    return this.request("/api/account/recovery", { method: "PUT", session: true, body: { blob } });
  }

  putDeviceWrapping(deviceId: string, blob: string): Promise<{ ok: true }> {
    return this.request(`/api/devices/${deviceId}/wrapping`, { method: "PUT", session: true, body: { blob } });
  }

  getDeviceWrapping(deviceId: string): Promise<{ blob: string | null }> {
    return this.request(`/api/devices/${deviceId}/wrapping`, { session: true });
  }

  startLink(pkN: Uint8Array): Promise<{ rid: string }> {
    return this.request("/api/link", { method: "POST", session: true, body: { pkN: bytesToBase64(pkN) } });
  }

  getLink(rid: string): Promise<unknown> {
    return this.request(`/api/link/${encodeURIComponent(rid)}`, { session: true });
  }

  commitLink(rid: string, pkE: Uint8Array, commitment: Uint8Array): Promise<{ ok: true }> {
    return this.request(`/api/link/${encodeURIComponent(rid)}/commit`, {
      method: "POST",
      session: true,
      body: { pkE: bytesToBase64(pkE), C: bytesToBase64(commitment) },
    });
  }

  nonceLink(rid: string, nN: Uint8Array): Promise<{ ok: true }> {
    return this.request(`/api/link/${encodeURIComponent(rid)}/nonce`, {
      method: "POST",
      session: true,
      body: { nN: bytesToBase64(nN) },
    });
  }

  revealLink(rid: string, nE: Uint8Array): Promise<{ ok: true }> {
    return this.request(`/api/link/${encodeURIComponent(rid)}/reveal`, {
      method: "POST",
      session: true,
      body: { nE: bytesToBase64(nE) },
    });
  }

  payloadLink(rid: string, ct: Uint8Array): Promise<{ ok: true }> {
    return this.request(`/api/link/${encodeURIComponent(rid)}/payload`, {
      method: "POST",
      session: true,
      body: { ct: bytesToBase64(ct) },
    });
  }

  doneLink(rid: string): Promise<{ ok: true }> {
    return this.request(`/api/link/${encodeURIComponent(rid)}/done`, { method: "POST", session: true });
  }

  cancelLink(rid: string, reason: "mismatch" | "cancelled"): Promise<{ ok: true }> {
    return this.request(`/api/link/${encodeURIComponent(rid)}/cancel`, { method: "POST", session: true, body: { reason } });
  }

  listDevices(): Promise<{ devices: SyncDevice[] }> {
    return this.request("/api/devices", { session: true });
  }

  revokeDevice(deviceId: string): Promise<{ ok: true }> {
    return this.request(`/api/devices/${deviceId}`, { method: "DELETE", session: true });
  }
}
