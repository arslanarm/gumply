/**
 * `/api/desktop/sync` (C3): the dev-only first-device setup, recovery confirmation
 * and Settings → Devices. Mounted only when the desktop app passes its sync
 * controller, so the browser build answers 404. Local-only through the same
 * `/api` guard as everything else.
 *
 * Tokens and private keys never appear here; the one-time recovery words are
 * returned only by `POST /setup` and never from the state.
 */
import { Hono } from "hono";

export type SyncPhase = "signed-out" | "needs-setup" | "awaiting-recovery-confirm" | "ready" | "needs-recovery";

export interface SyncState {
  phase: SyncPhase;
  accountId?: string;
  deviceId?: string;
  deviceName?: string;
}

export interface SyncRecovery {
  words: string[];
  /** 1-based word positions to type back, in order. */
  confirmIndices: number[];
}

export interface SyncDeviceView {
  id: string;
  name: string;
  current: boolean;
  createdAt: string;
}

export interface SetupResult {
  state: SyncState;
  recovery?: SyncRecovery;
}

/** A sync operation's refusal, mapped to `{error: code}`. */
export class SyncRequestError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 502,
    readonly code: string,
  ) {
    super(code);
    this.name = "SyncRequestError";
  }
}

export interface DesktopSync {
  state(): Promise<SyncState>;
  signIn(): Promise<SyncState>;
  signOut(): Promise<SyncState>;
  setup(): Promise<SetupResult>;
  confirmRecovery(words: string[]): Promise<SyncState>;
  devices(): Promise<SyncDeviceView[]>;
  revoke(deviceId: string): Promise<void>;
}

async function jsonBody(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new SyncRequestError(400, "bad_request");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new SyncRequestError(400, "bad_request");
  return body as Record<string, unknown>;
}

export function desktopSyncRoutes(sync: DesktopSync): Hono {
  const routes = new Hono();

  const mapError = (c: import("hono").Context, error: unknown) => {
    if (error instanceof SyncRequestError) return c.json({ error: error.code }, error.status);
    throw error;
  };

  routes.get("/", async (c) => {
    try {
      return c.json(await sync.state());
    } catch (error) {
      return mapError(c, error);
    }
  });

  routes.post("/sign-in", async (c) => {
    try {
      return c.json(await sync.signIn());
    } catch (error) {
      return mapError(c, error);
    }
  });

  routes.post("/sign-out", async (c) => {
    try {
      return c.json(await sync.signOut());
    } catch (error) {
      return mapError(c, error);
    }
  });

  routes.post("/setup", async (c) => {
    try {
      return c.json(await sync.setup());
    } catch (error) {
      return mapError(c, error);
    }
  });

  routes.post("/recovery/confirm", async (c) => {
    try {
      const body = await jsonBody(c);
      const words = body.words;
      if (!Array.isArray(words) || words.length !== 2 || !words.every((word) => typeof word === "string")) {
        throw new SyncRequestError(400, "bad_request");
      }
      return c.json(await sync.confirmRecovery(words));
    } catch (error) {
      return mapError(c, error);
    }
  });

  routes.get("/devices", async (c) => {
    try {
      return c.json({ devices: await sync.devices() });
    } catch (error) {
      return mapError(c, error);
    }
  });

  routes.post("/devices/:id/revoke", async (c) => {
    try {
      await sync.revoke(c.req.param("id"));
      return c.json({ ok: true });
    } catch (error) {
      return mapError(c, error);
    }
  });

  return routes;
}
