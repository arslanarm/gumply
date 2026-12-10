/**
 * The API the browser engine Worker serves (plan/web-app §2, B1).
 *
 * It is deliberately smaller than `createApp`: only `/api/health` and the vault
 * routes. The local-server pieces a browser cannot offer — the loopback/Origin
 * guard, MCP settings (it spawns a process), desktop updates and static file
 * serving — are absent from the route table, not shimmed. That also keeps their
 * Node-only imports out of the Worker bundle.
 */
import { APP_NAME, CORE_VERSION, type ApiError, type HealthResponse } from "@gumply/core";
import { Hono } from "hono";
import { VaultError } from "./errors.js";
import { browserExportRoutes } from "./browser-export.js";
import { createApiRoutes } from "./routes.js";
import type { VaultStore } from "./vault-store.js";

export interface BrowserAppOptions {
  store: VaultStore;
  /** Reported by `/api/health`; defaults to the core version. */
  version?: string;
}

export function createBrowserApp(options: BrowserAppOptions): Hono {
  const app = new Hono();

  app.get("/api/health", (c) => {
    const body: HealthResponse = {
      ok: true,
      name: APP_NAME,
      version: options.version ?? CORE_VERSION,
      vaultPath: options.store.root,
    };
    return c.json(body);
  });

  app.route("/api", browserExportRoutes(options.store.root));
  app.route("/api", createApiRoutes(options.store));

  app.notFound((c) => c.json<ApiError>({ error: "Not found" }, 404));

  app.onError((error, c) => {
    if (error instanceof VaultError) {
      return c.json<ApiError>(
        { error: error.message, ...(error.reason ? { reason: error.reason } : {}), ...(error.title !== undefined ? { title: error.title } : {}) },
        error.status,
      );
    }
    console.error("[gumply] unhandled error:", error);
    return c.json<ApiError>({ error: "Internal server error" }, 500);
  });

  return app;
}
