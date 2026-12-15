/**
 * Debounced autosave with serialised writes.
 *
 * One instance per open page. The UI shows `state` through `save-status`;
 * e2e waits for `data-state="saved"`. Writes never reject: failures keep the
 * pending value so the next edit or `flush()` retries, and surface as
 * `state === "error"`.
 *
 * `saving` is deliberately delayed (spec/ux §7): a fast local write goes
 * straight from blank idle to `saved`, so "Saving…" never flashes on every
 * keystroke. It only appears if a write is still running after 500ms.
 *
 * Leaving the page (#3t6v62cb): `flushOnExit()` sends what is pending right
 * now, synchronously, with `exitSave` (a `keepalive` request that outlives
 * the page). It reports whether that was possible, so the caller can warn
 * instead (too big for keepalive, a conflict, no `exitSave`).
 */

export type SaveState = "idle" | "saving" | "saved" | "error" | "conflict";

/** #m4xra6w8: a hold may not keep typed text out of the file longer than the old 15 s wait. */
export const HOLD_MAX_MS = 15_000;

export interface AutosaveOptions {
  /**
   * Persist one snapshot. May reject; Autosave converts that to `error`. May resolve to the text
   * the server actually wrote when it differs from `value` (N10: a Keep mine that kept a rename's
   * link changes); that becomes the saved baseline.
   */
  save: (value: string) => Promise<void | string>;
  onState?: (state: SaveState) => void;
  /** Debounce in ms (default 600). */
  delay?: number;
  /** Show `saving` only after a write has been in flight this long (default 500). */
  indicatorDelay?: number;
  /** Treat this error as "page changed on disk" and stop automatic retries. */
  isConflict?: (error: unknown) => boolean;
  /** #bajn9rna: the error a failed write ended with (shown as the reason, e.g. a read-only file). */
  onError?: (error: unknown) => void;
  /**
   * Start a write that survives the page unloading (`fetch` with
   * `keepalive`), synchronously. `afterInFlight`: a normal write is still
   * running, so this one lands after it. Return null when it can't be sent
   * (e.g. over the 64 KB keepalive limit).
   */
  exitSave?: (value: string, afterInFlight: boolean) => Promise<void> | null;
}

export class Autosave {
  private readonly saveValue: (value: string) => Promise<void | string>;
  private readonly onState: ((state: SaveState) => void) | undefined;
  private readonly delay: number;
  private readonly indicatorDelay: number;
  private readonly isConflict: ((error: unknown) => boolean) | undefined;
  private readonly exitSave: AutosaveOptions["exitSave"];
  private readonly onError: AutosaveOptions["onError"];

  private timer: ReturnType<typeof setTimeout> | null = null;
  private indicatorTimer: ReturnType<typeof setTimeout> | null = null;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private pending: string | null = null;
  private lastSaved = "";
  private status: SaveState = "idle";
  private writing = false;
  /** The value a normal write is sending right now. */
  private inFlight: string | null = null;
  /** The value an exit (keepalive) write is sending right now. */
  private exiting: string | null = null;
  private chain: Promise<void> = Promise.resolve();
  /**
   * A read was refused (a lone surrogate): the newest text is not on disk. No older snapshot may
   * be written, and the error/notice must stay until a fresh read succeeds (#97jdck6u).
   */
  private refused = false;
  /** The document is gone (deleted): nothing more is sent or reported for it. */
  private retired = false;
  /** #4qkzg8zp: quiet doesn't write while held; an explicit flush (leaving, Cmd+S, quit) still does. */
  private held = false;
  /**
   * #acx8dmzx: the newest text, not read yet (`scheduleRead`). Reading a big page on every key
   * (serialising the whole document) cost ~50 ms per key on a 1 MB page; it is read once, when a
   * write or a flush needs it. While set, the page is dirty.
   */
  private reader: (() => string) | null = null;

  constructor(options: AutosaveOptions) {
    this.saveValue = options.save;
    this.onState = options.onState;
    this.delay = options.delay ?? 600;
    this.indicatorDelay = options.indicatorDelay ?? 500;
    this.isConflict = options.isConflict;
    this.exitSave = options.exitSave;
    this.onError = options.onError;
  }

  get state(): SaveState {
    return this.status;
  }

  /** Treat `value` as the persisted baseline (call after loading a page). */
  reset(value: string): void {
    this.clearTimer();
    this.clearIndicatorTimer();
    this.clearReleaseTimer();
    this.held = false;
    this.pending = null;
    this.writing = false;
    this.inFlight = null;
    this.exiting = null;
    this.retired = false;
    this.refused = false;
    this.reader = null;
    this.lastSaved = value;
    this.setStatus("idle");
  }

  /** Queue `value`; writes happen after `delay` of quiet. */
  schedule(value: string): void {
    if (this.retired) return;
    // `value` is at least as new as a text not read yet.
    this.reader = null;
    if (!this.accept(value)) return;
    this.clearTimer();
    this.queue();
  }

  /**
   * #acx8dmzx: like `schedule`, but the text is read only when it is needed: when the quiet ends
   * (the write), on `flush` (Cmd+S, leaving the page, unmount) and on `flushOnExit`, always
   * synchronously at that call. A read that throws fails as a refused read does (`fail`).
   */
  scheduleRead(read: () => string): void {
    if (this.retired) return;
    this.reader = read;
    this.clearTimer();
    this.queue();
  }

  /** Take `value` as the newest text. False when it is already the saved one (nothing to write). */
  private accept(value: string): boolean {
    // Every caller passes a value from a successful read: the text is no longer refused.
    this.refused = false;
    if (value === this.lastSaved && this.pending === null) {
      this.clearTimer();
      if (this.status === "error") this.setStatus("idle");
      return false;
    }
    this.pending = value;
    return true;
  }

  /** Read a text scheduled with `scheduleRead`, now. False when the read was refused. */
  private takeRead(): boolean {
    const read = this.reader;
    if (read === null) return true;
    this.reader = null;
    let value: string;
    try {
      value = read();
    } catch (error) {
      this.fail(error);
      return false;
    }
    this.accept(value);
    return true;
  }

  /** Show the edit and start the quiet before a write. */
  private queue(): void {
    // Stay in conflict until the user chooses Reload / Keep mine.
    if (this.status === "conflict") return;
    // Typing hides a stale "Saved" label, but a write already in flight keeps
    // its "Saving…" state, and an unresolved error stays visible until retry.
    if (!this.writing && this.status !== "error") this.setStatus("idle");
    if (this.held) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.delay);
  }

  /**
   * #4qkzg8zp: a live page waits for its room, which compares the file as it was opened. Typing goes
   * on and is kept here; `release` writes it after the usual quiet. Nothing is lost while held:
   * leaving, Cmd+S and quitting still write at once.
   * #m4xra6w8: a slow start-up may wait longer than 15 s, but typed text must not stay unsaved that
   * long: the hold releases itself at `maxMs` (15 s by default), then the page saves normally while
   * still waiting; the late join merges that saved text with the room.
   */
  hold(maxMs = HOLD_MAX_MS): void {
    this.held = true;
    this.clearTimer();
    this.clearReleaseTimer();
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null;
      if (this.held) this.release();
    }, Math.max(0, maxMs));
  }

  release(): void {
    this.clearReleaseTimer();
    this.held = false;
    if (this.reader !== null) {
      this.clearTimer();
      this.queue();
    } else if (this.pending !== null) this.schedule(this.pending);
  }

  /** Write immediately (page switch, Cmd+S, unmount). Safe to call anytime. */
  flush(): Promise<void> {
    this.clearTimer();
    this.takeRead();
    this.chain = this.chain.then(() => this.drain());
    return this.chain;
  }

  /**
   * The text could not even be read/serialized (e.g. a lone surrogate was refused): show the normal
   * save-error notice without scheduling a write. The last good file stays on disk.
   */
  fail(error: unknown): void {
    if (this.retired) return;
    this.refused = true;
    this.clearTimer();
    this.clearIndicatorTimer();
    this.onError?.(error);
    this.setStatus("error");
  }

  /**
   * Retry after a refused read (#97jdck6u): re-read the text first. If it is still refused, fail
   * again and NEVER flush the older pending snapshot; a clean read replaces it with the fresh text
   * before the write.
   */
  retryWith(read: () => string): Promise<void> {
    let value: string;
    try {
      value = read();
    } catch (error) {
      this.fail(error);
      return Promise.resolve();
    }
    this.schedule(value);
    return this.flush();
  }

  /** Retry after a conflict (used by "Keep mine"). */
  retry(): Promise<void> {
    if (this.refused) return Promise.resolve();
    if (this.status === "conflict") this.setStatus("idle");
    return this.flush();
  }

  /**
   * The document was deleted: drop anything pending and any failed save, so
   * nothing retries it and no "Couldn't save" stays for a page that is gone.
   * Call it after the delete (and after a flush, when the words must reach the
   * Trash copy first); anything sent after this is ignored.
   */
  retire(): void {
    this.retired = true;
    this.refused = false;
    this.reader = null;
    this.clearTimer();
    this.clearIndicatorTimer();
    this.clearReleaseTimer();
    this.held = false;
    this.pending = null;
    this.exiting = null;
    this.setStatus("idle");
  }

  /** #z9hufufn: the persisted baseline (what the server last had from or gave this editor). */
  baseline(): string {
    return this.lastSaved;
  }

  /**
   * #z9hufufn: the server rewrote the page itself (a rename's link changes) and the editor took that in
   * place: `value` is the new baseline. Pending and in-flight writes are left as they are.
   */
  rebase(value: string): void {
    this.lastSaved = value;
  }

  /** True while local edits are newer than the last successful save. */
  isDirty(): boolean {
    return this.reader !== null || this.pending !== null || this.writing || this.exiting !== null;
  }

  /** The last write failed or conflicted: these edits are not on disk. */
  hasFailed(): boolean {
    return this.status === "error" || this.status === "conflict";
  }

  /**
   * The page is going away (reload, close, quit): send the newest unsaved
   * value now with `exitSave`. True when nothing is left unsent; false when it
   * couldn't be sent (the caller warns before unloading).
   */
  flushOnExit(): boolean {
    this.clearTimer();
    if (!this.takeRead()) return false;
    if (this.status === "conflict") return false;
    // A refused text cannot be sent, and an older snapshot must not be sent in its place.
    if (this.refused) return false;
    // A normal write still in flight may be cancelled by the unload: resend it.
    const value = this.pending ?? (this.writing ? this.inFlight : null);
    if (value === null) return true;
    if (value === this.lastSaved && !this.writing) {
      this.pending = null;
      return true;
    }
    if (value === this.exiting) return true;
    const request = this.exitSave?.(value, this.writing) ?? null;
    if (!request) return false;
    if (this.pending === value) this.pending = null;
    this.exiting = value;
    request.then(
      () => {
        if (this.exiting === value) this.exiting = null;
        this.lastSaved = value;
        if (!this.isDirty()) this.setStatus("saved");
      },
      (error: unknown) => {
        if (this.exiting === value) this.exiting = null;
        if (this.pending === null && value !== this.lastSaved) this.pending = value;
        this.onError?.(error);
        this.setStatus(this.isConflict?.(error) ? "conflict" : "error");
      },
    );
    return true;
  }

  /** Flush what is pending and stop the debounce timer. */
  dispose(): void {
    this.clearTimer();
    this.clearIndicatorTimer();
    this.clearReleaseTimer();
    this.held = false;
    void this.flush();
  }

  private async drain(): Promise<void> {
    // The refused text is still the user's newest: never replace it with an older pending snapshot.
    if (this.refused) return;
    let wrote = false;

    while (!this.refused) {
      // #eibntgju: typing while a write was out left only a reader. Take it now, as a
      // scheduled text was taken: written right after, never left for another quiet. A text that is
      // the one just written ends "saved" here instead of waiting idle (the editor took a rename's
      // rewrite in place while the save was held). A live page waiting for its room (`hold`) keeps it
      // for `release`, as a quiet does.
      if (this.pending === null && this.reader !== null && wrote && !this.held) {
        this.clearTimer();
        if (!this.takeRead()) return;
      }
      if (this.pending === null) break;
      const value = this.pending;
      this.pending = null;

      if (value === this.lastSaved) continue;

      this.writing = true;
      this.inFlight = value;
      this.startIndicatorTimer();
      try {
        const written = await this.saveValue(value);
        this.lastSaved = typeof written === "string" ? written : value;
        wrote = true;
      } catch (error) {
        this.writing = false;
        this.inFlight = null;
        this.clearIndicatorTimer();
        // The document is gone: this write can't land anywhere, and no error belongs to it.
        if (this.retired) return;
        // Keep the newest unsaved snapshot for the next attempt.
        if (this.pending === null) this.pending = value;
        this.onError?.(error);
        if (this.isConflict?.(error)) {
          this.setStatus("conflict");
          return;
        }
        this.setStatus("error");
        return;
      }
      this.writing = false;
      this.inFlight = null;
      this.clearIndicatorTimer();
    }

    // A refusal that arrives while a write is in flight must not end "saved": the newest text
    // was never read and is not on disk.
    if (wrote && !this.retired && !this.refused && !this.isDirty()) this.setStatus("saved");
  }

  private startIndicatorTimer(): void {
    this.clearIndicatorTimer();
    this.indicatorTimer = setTimeout(() => {
      this.indicatorTimer = null;
      if (this.writing && this.status !== "error") this.setStatus("saving");
    }, this.indicatorDelay);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private clearReleaseTimer(): void {
    if (this.releaseTimer !== null) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
  }

  private clearIndicatorTimer(): void {
    if (this.indicatorTimer !== null) {
      clearTimeout(this.indicatorTimer);
      this.indicatorTimer = null;
    }
  }

  private setStatus(next: SaveState): void {
    if (this.status === next) return;
    this.status = next;
    this.onState?.(next);
  }
}
