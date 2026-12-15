/**
 * The Worker transport (plan/web-app §2, B1): when the web app runs as the
 * browser build (`VITE_GUMPLY_WORKER=1`), `/api/...` requests are answered by
 * the engine Worker (`public/engine-worker.js`) instead of the network. Every
 * other URL still goes to `fetch`.
 *
 * B1-3 asserts that no `/api/` request reaches the network. So every call site
 * that bypassed the transport would show up there; `ui-state.ts` is wired
 * through `apiTransportFetch` for that reason.
 *
 * The factory is exported so a unit test can drive it with a fake Worker.
 */

import { consumeDemoStart } from "../lib/browser-start.js";
import { activeVaultId } from "../lib/vaults.js";
import { authConfig } from "../lib/auth-config.js";
import { isSharedComputer } from "../lib/browser-auth-session.js";

export interface WorkerInit {
  type: "init";
  vaultId: string;
  seedNotes?: number;
  opfs?: boolean;
  fixture?: "small" | "realistic" | "media" | "large" | "csp";
  lazyIndex?: boolean;
  /** B10a: enable the in-Worker sync service for this sign-in/config. */
  sync?: {
    issuer: string;
    clientId: string;
    apiUrl: string;
    sharedComputer?: boolean;
    openVaultId?: string;
  };
}

interface ReadyMessage {
  type: "ready";
  backend?: string;
  timings?: Record<string, number>;
  files?: number;
}

interface ResponseMessage {
  type: "response";
  id: number;
  status?: number;
  statusText?: string;
  headers?: Array<[string, string]>;
  body?: ArrayBuffer;
  error?: string;
}

interface CommandResultMessage {
  type: "command-result";
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
  code?: string;
  refused?: boolean;
}

interface SyncStateMessage {
  type: "sync-state";
  state: unknown;
}

interface SyncOpenDoneMessage {
  type: "sync-open-done";
  vaultId: string;
}

/** #rhvuk939: the Worker's live session asks the editor (as the desktop's main process does). */
export interface LiveAskMessage {
  type: "live-ask";
  id: number;
  kind: "flush" | "map";
  request?: { mode?: string };
}

type WorkerReply = ReadyMessage | ResponseMessage | CommandResultMessage | SyncStateMessage | SyncOpenDoneMessage | LiveAskMessage | { type: "warmed" };

type LiveWindow = {
  __gumplyFlush?: () => unknown;
  __gumplyLiveMap?: (request: unknown) => Promise<unknown>;
};

/** What the editor says; with no editor to ask, a join compared nothing ("gone"). */
export async function answerLiveAsk(message: LiveAskMessage, target: LiveWindow | undefined): Promise<unknown> {
  if (message.kind === "flush") {
    await target?.__gumplyFlush?.();
    return undefined;
  }
  if (!target?.__gumplyLiveMap) return message.request?.mode === "join" ? { mapped: false, gone: true } : { mapped: false };
  return target.__gumplyLiveMap(message.request);
}

interface Pending {
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
}

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** The narrow slice of `Worker` the transport uses (a fake is easy to test). */
export interface WorkerLike {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: (() => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

export interface WorkerTransportOptions {
  enabled: boolean;
  /** Builds the Worker on first use (defaults to `new Worker(baseUrl + engine-worker.js)`). */
  createWorker?: () => WorkerLike;
  init?: WorkerInit | (() => WorkerInit);
  /** Expose diagnostics on `globalThis` (e2e only, `?engine-test-api=1`). */
  exposeTestState?: boolean;
}

export class WorkerTransport {
  private worker: WorkerLike | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly commands = new Map<number, PendingCommand>();
  private readonly syncListeners = new Set<(state: unknown) => void>();

  constructor(private readonly options: WorkerTransportOptions) {}

  get enabled(): boolean {
    return this.options.enabled;
  }

  private ensureWorker(): WorkerLike {
    if (this.worker) return this.worker;
    const worker = this.options.createWorker?.() ?? defaultWorker();
    worker.onmessage = (event: MessageEvent) => this.receive(event.data as WorkerReply);
    worker.onerror = () => this.failAll(new Error("engine worker failed"));
    const init = this.options.init;
    worker.postMessage(typeof init === "function" ? init() : (init ?? { type: "init", vaultId: "default" }));
    this.worker = worker;
    return worker;
  }

  private receive(message: WorkerReply): void {
    if (message.type === "ready") {
      (globalThis as { __gumplyEngineReady?: ReadyMessage }).__gumplyEngineReady = message;
      return;
    }
    if (message.type === "warmed") {
      if (this.options.exposeTestState) (globalThis as { __gumplyEngineWarmed?: boolean }).__gumplyEngineWarmed = true;
      return;
    }
    if (message.type === "sync-state") {
      for (const listener of this.syncListeners) listener(message.state);
      return;
    }
    if (message.type === "live-ask") {
      const worker = this.worker;
      const target = typeof window === "undefined" ? undefined : (window as unknown as LiveWindow);
      // Always answer: the session waits for it. A failed map is "not mapped", as on the desktop.
      void answerLiveAsk(message, target)
        .catch(() => (message.kind === "map" ? { mapped: false } : undefined))
        .then((result) => worker?.postMessage({ type: "live-answer", id: message.id, result }));
      return;
    }
    if (message.type === "sync-open-done") {
      if (readSyncOpen() === message.vaultId) clearSyncOpen();
      return;
    }
    if (message.type === "command-result") {
      const entry = this.commands.get(message.id);
      if (!entry) return;
      this.commands.delete(message.id);
      if (!message.ok) {
        entry.reject(Object.assign(new Error(message.error ?? "command_failed"), { code: message.code ?? "command_failed", ...(message.refused === true ? { refused: true } : {}) }));
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    if (message.error !== undefined) {
      entry.reject(new Error(message.error));
      return;
    }
    const status = message.status ?? 500;
    const noBody = status === 204 || status === 205 || status === 304;
    entry.resolve(
      new Response(noBody ? null : (message.body ?? null), {
        status,
        statusText: message.statusText,
        headers: message.headers ?? [],
      }),
    );
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    for (const entry of this.commands.values()) entry.reject(error);
    this.commands.clear();
  }

  /** B10a: run a sync command inside the Engine Worker. */
  command<T = unknown>(name: string, args?: unknown): Promise<T> {
    const worker = this.ensureWorker();
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolve, reject) => {
      this.commands.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ type: "command", id, name, args });
    });
  }

  /** B10a: unsolicited sync states from the Worker. */
  onSyncState(listener: (state: unknown) => void): () => void {
    this.syncListeners.add(listener);
    return () => this.syncListeners.delete(listener);
  }

  /** `fetch` against the Worker's `app.fetch`; the URL is made absolute for it. */
  fetch(url: string, init?: RequestInit): Promise<Response> {
    const worker = this.ensureWorker();
    const headers = new Headers(init?.headers);
    // The Worker calls `app.fetch` in-process: there is no cross-site origin to guard.
    headers.delete("origin");
    const id = this.nextId;
    this.nextId += 1;
    const absolute = new URL(url, globalThis.location.origin).href;
    const message = {
      type: "request" as const,
      id,
      url: absolute,
      method: (init?.method ?? "GET").toUpperCase(),
      headers: [...headers.entries()],
      body: bodyOf(init),
    };
    return new Promise<Response>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage(message);
    });
  }

  /** True when this URL should go to the Worker. */
  handles(url: string): boolean {
    return this.enabled && url.startsWith("/api");
  }
}

function bodyOf(init: RequestInit | undefined): string | ArrayBuffer | undefined {
  const body = init?.body;
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof ArrayBuffer) return body;
  if (ArrayBuffer.isView(body)) {
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return bytes.slice().buffer;
  }
  throw new Error("worker transport: unsupported request body");
}

function defaultWorker(): WorkerLike {
  const env = (import.meta as unknown as { env?: Record<string, string | boolean | undefined> }).env;
  return new Worker(`${env?.BASE_URL ?? "/"}engine-worker.js`) as unknown as WorkerLike;
}

function urlParams(): URLSearchParams {
  if (typeof location === "undefined") return new URLSearchParams();
  return new URLSearchParams(location.search);
}

/** The init message the built app sends; tests may add `?engine-*` parameters. */
function initFromLocation(): WorkerInit {
  const params = urlParams();
  const seed = Number(params.get("engine-seed") ?? "");
  return {
    type: "init",
    vaultId: params.get("engine-vault") ?? activeVaultId(),
    ...(Number.isInteger(seed) && seed > 0 ? { seedNotes: seed } : {}),
    ...(params.get("engine-opfs") === "0" ? { opfs: false } : {}),
    ...(["realistic", "media", "large", "csp"].includes(params.get("engine-fixture") ?? "")
      ? { fixture: params.get("engine-fixture") as "realistic" | "media" | "large" | "csp" }
      : {}),
    ...(params.get("engine-index") === "lazy" ? { lazyIndex: true } : {}),
    ...(params.get("engine-seed") ? {} : { demo: consumeDemoStart() }),
    ...syncInit(),
  };
}

function syncInit(): { sync?: WorkerInit["sync"] } {
  const openVaultId = readSyncOpen();
  const config = authConfig();
  if (!config.clientId) return openVaultId ? { sync: { issuer: config.issuer, clientId: "", apiUrl: config.syncBaseUrl, openVaultId } } : {};
  return {
    sync: {
      issuer: config.issuer,
      clientId: config.clientId,
      apiUrl: config.syncBaseUrl,
      sharedComputer: isSharedComputer(),
      ...(openVaultId ? { openVaultId } : {}),
    },
  };
}

const SYNC_OPEN_KEY = "gumply:sync-open";

function readSyncOpen(): string | undefined {
  try {
    return localStorage.getItem(SYNC_OPEN_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Page side of the two-phase open: set before reloading into the new vault. */
export function setSyncOpen(vaultId: string): void {
  localStorage.setItem(SYNC_OPEN_KEY, vaultId);
}

export function clearSyncOpen(): void {
  localStorage.removeItem(SYNC_OPEN_KEY);
}

const env = (import.meta as unknown as { env?: Record<string, string | boolean | undefined> }).env;
// e2e only (`?engine-test-api=1`): diagnostics on `globalThis`. They grant
// nothing the app doesn't already have, but must not ship exposed.
// VITE_GUMPLY_E2E is read as `import.meta.env.X` so Vite replaces it at build
// time and a production build drops the hooks entirely (check-web-dist.mjs).
const testApi =
  (import.meta as unknown as { env: Record<string, string | undefined> }).env.VITE_GUMPLY_E2E === "1" ||
  ((env?.DEV === true || env?.DEV === "true" || env?.MODE === "test") && urlParams().get("engine-test-api") === "1");
const singleton = new WorkerTransport({
  enabled: env?.VITE_GUMPLY_WORKER === "1",
  // A thunk: evaluated when the Worker is created, after the first-visit choice.
  init: initFromLocation,
  exposeTestState: testApi,
});

if (singleton.enabled && testApi) {
  (globalThis as { __gumplyEngineFetch?: (url: string, init?: RequestInit) => Promise<Response> }).__gumplyEngineFetch = (url, init) =>
    singleton.fetch(url, init);
  (globalThis as { __gumplySyncCommand?: (name: string, args?: unknown) => Promise<unknown> }).__gumplySyncCommand = (name, args) =>
    singleton.command(name, args);
}

export function workerCommand<T = unknown>(name: string, args?: unknown): Promise<T> {
  return singleton.command<T>(name, args);
}

/** B10a interim triggers: a focused, visible tab syncs on focus/visibility. */
if (singleton.enabled && typeof document !== "undefined") {
  const report = () => {
    void singleton.command("sync.visibility", { visible: document.visibilityState === "visible" }).catch(() => undefined);
  };
  document.addEventListener("visibilitychange", report);
  // #acbkcdbh: the Worker's live socket is replaced when the network comes back.
  const network = (online: boolean) => () => {
    void singleton.command("sync.network", { online }).catch(() => undefined);
  };
  window.addEventListener("online", network(true));
  window.addEventListener("offline", network(false));
  window.addEventListener("focus", () => {
    void singleton.command("sync.focus").catch(() => undefined);
  });
}

export function onWorkerSyncState(listener: (state: unknown) => void): () => void {
  return singleton.onSyncState(listener);
}

export function workerTransportEnabled(): boolean {
  return singleton.enabled;
}

/** `fetch` that goes to the Worker's `app.fetch` instead of the network. */
export function workerFetch(url: string, init?: RequestInit): Promise<Response> {
  return singleton.fetch(url, init);
}

/** `/api/...` goes to the Worker when enabled; everything else to the network. */
export function apiTransportFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return singleton.handles(url) ? singleton.fetch(url, init) : fetch(input, init);
}
