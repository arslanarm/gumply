/** Public sync state shared by the main process and the dev-only bridge (no secrets). */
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

/** A sync operation's refusal, mapped to a command error. */
export class SyncRequestError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 502,
    readonly code: string,
  ) {
    super(code);
    this.name = "SyncRequestError";
  }
}
