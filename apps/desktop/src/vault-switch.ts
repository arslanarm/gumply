/**
 * Serialized desktop vault switches (#dw2damj8). A switch closes the current
 * server, starts the target's and tells the app it opened. Two switches never
 * run at once, and a newer request replaces one still queued (the latest click
 * wins). A failed start never leaves the app without a server: the previous
 * vault is restarted, and the caller learns whether that worked.
 *
 * No Electron import, so this is unit-tested with injected start/close/log.
 */
import { resolve } from "node:path";

/** The part of a running server the switcher keeps: its loopback URL. */
export interface SwitchedServer {
  readonly url: string;
}

/** What a failed switch carries: the target, its error code, and whether the old vault came back. */
export interface SwitchFailure extends Error {
  readonly path: string;
  readonly code: string;
  readonly restored: boolean;
}

/** After this long a start that hasn't resolved counts as a failure (#r4vx3dvp). */
export const START_TIMEOUT_MS = 60_000;

const TIMED_OUT = Symbol("start-timeout");
type StartTimeout = Error & { [TIMED_OUT]?: true };

export interface VaultSwitchDeps<S extends SwitchedServer> {
  /** Start the server for a vault folder. */
  start(path: string): Promise<S>;
  /** Close a server (and its sync binding). Errors are logged, never fatal. */
  close(server: S): Promise<void>;
  /** Close a server that lost its switch after a timeout; it was never shown or used. */
  discard?(server: S): Promise<void>;
  /** A structured line in the app log: `server-start-failed:<code>`, `server-restore-previous`, … */
  log(code: string): void;
  /** How long a start may take before it counts as a hang (default {@link START_TIMEOUT_MS}). */
  startTimeoutMs?: number;
  /**
   * Called before the old server closes (flush the page). Returning false
   * cancels this switch and leaves the current vault open.
   */
  beforeClose?(): Promise<boolean>;
  /**
   * A server is up for `path`. `restored` is true when this replaced a failed
   * switch and the window must go back to the previous vault.
   */
  opened?(server: S, path: string, restored: boolean): Promise<void> | void;
}

interface Request {
  path: string;
  resolve(): void;
  reject(error: SwitchFailure): void;
}

export class VaultSwitcher<S extends SwitchedServer> {
  private currentVault: { path: string; server: S } | null = null;
  private pending: Request | null = null;
  private draining = false;
  private active = false;
  private lastClosedOriginValue: string | null = null;

  constructor(private readonly deps: VaultSwitchDeps<S>) {}

  /** The open vault and its server, or null while a switch is between servers. */
  get current(): { path: string; server: S } | null {
    return this.currentVault;
  }

  /** True while a switch is closing, starting or restoring. */
  get switching(): boolean {
    return this.active;
  }

  /** The origin of the server a switch just closed, for the rail bridge's "switching" answer. */
  get lastClosedOrigin(): string | null {
    return this.lastClosedOriginValue;
  }

  /**
   * Open `path` after any running switch. A newer call replaces a request that
   * is still waiting; the replaced promise resolves without a switch.
   */
  request(path: string): Promise<void> {
    return new Promise<void>((resolvePromise, reject) => {
      // The latest click wins: drop an earlier one that hasn't started.
      this.pending?.resolve();
      this.pending = { path, resolve: resolvePromise, reject };
      if (!this.draining) void this.drain();
    });
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.pending) {
        const request = this.pending;
        this.pending = null;
        await this.run(request);
      }
    } finally {
      this.draining = false;
      this.active = false;
    }
  }

  private async run(request: Request): Promise<void> {
    this.active = true;
    const target = request.path;
    // Already open: nothing to flush, close or start.
    if (this.currentVault && resolve(this.currentVault.path) === resolve(target)) {
      request.resolve();
      return;
    }
    const previous = this.currentVault;
    if (previous && this.deps.beforeClose && !(await this.deps.beforeClose())) {
      request.resolve();
      return;
    }
    // A newer click arrived while we flushed: let it run instead of this one.
    if (this.pending) {
      request.resolve();
      return;
    }
    if (previous) {
      this.currentVault = null;
      this.lastClosedOriginValue = originOf(previous.server.url);
      try {
        await this.deps.close(previous.server);
      } catch (error) {
        this.deps.log(`server-close-failed:${errorCode(error)}`);
      }
    }
    let server: S;
    try {
      server = await this.startWithDeadline(target);
    } catch (error) {
      const code = errorCode(error);
      this.deps.log(`server-start-failed:${code}`);
      this.currentVault = null;
      await this.restore(previous, request, target, code);
      return;
    }
    this.currentVault = { path: target, server };
    this.lastClosedOriginValue = null;
    // A newer click is waiting: skip this window load, the next switch takes over.
    if (!this.pending) await this.announce(server, target, false);
    request.resolve();
  }

  private async restore(previous: { path: string; server: S } | null, request: Request, target: string, code: string): Promise<void> {
    if (!previous) {
      request.reject(failure(target, code, false));
      return;
    }
    this.deps.log("server-restore-previous");
    try {
      const server = await this.startWithDeadline(previous.path);
      this.currentVault = { path: previous.path, server };
      this.lastClosedOriginValue = null;
      if (!this.pending) await this.announce(server, previous.path, true);
      request.reject(failure(target, code, true));
    } catch (restoreError) {
      this.deps.log(`server-restore-failed:${errorCode(restoreError)}`);
      this.currentVault = null;
      request.reject(failure(target, code, false));
    }
  }

  /**
   * Start, but never wait forever: a hung start (no `server-started` ever) is a
   * failure after {@link START_TIMEOUT_MS}. A server that still arrives later is
   * closed at once and never loaded, so it can't take over the window.
   */
  private async startWithDeadline(target: string): Promise<S> {
    const starting = (async () => this.deps.start(target))();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(startTimeout()), this.deps.startTimeoutMs ?? START_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([starting, deadline]);
    } catch (error) {
      if ((error as StartTimeout)[TIMED_OUT]) {
        starting.then(
          (late) => this.discardLater(late),
          () => undefined,
        );
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private discardLater(server: S): void {
    const close = this.deps.discard ?? this.deps.close;
    void close(server).catch((error) => this.deps.log(`server-close-failed:${errorCode(error)}`));
  }

  private async announce(server: S, path: string, restored: boolean): Promise<void> {
    if (!this.deps.opened) return;
    try {
      await this.deps.opened(server, path, restored);
    } catch (error) {
      this.deps.log(`server-opened-failed:${errorCode(error)}`);
    }
  }
}

function startTimeout(): StartTimeout {
  return Object.assign(new Error("start timed out"), { code: "timeout", [TIMED_OUT]: true as const });
}

function failure(path: string, code: string, restored: boolean): SwitchFailure {
  const error = new Error(`${code}${restored ? "" : ":not-restored"}`) as SwitchFailure;
  return Object.assign(error, { path, code, restored });
}

/** A stable tag for a start error: its `code` when it has one, else its name. */
function errorCode(error: unknown): string {
  const value = error as { name?: unknown; code?: unknown } | null;
  const code = value?.code;
  if (typeof code === "string" || typeof code === "number") return String(code).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40) || "unknown";
  const name = typeof value?.name === "string" ? value.name.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40) : "";
  return name || "unknown";
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
