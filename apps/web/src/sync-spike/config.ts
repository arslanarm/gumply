/**
 * Sync spike (park/sync-spike): dev-only configuration, passed in the URL.
 * Nothing reads it unless the `syncSpike` query parameter is present, so the
 * normal app is unchanged.
 */
export interface SyncSpikeConfig {
  relay: string;
  /** Base64 32-byte AES-256-GCM test key. */
  key: string;
  epoch: number;
  vaultId: string;
  fileId: string;
  role: "A" | "B";
  /** Crash resume: a base64 Yjs state update loaded before the session binds. */
  resume?: string;
}

export function syncSpikeConfig(): SyncSpikeConfig | null {
  if (typeof location === "undefined") return null;
  const raw = new URLSearchParams(location.search).get("syncSpike");
  if (!raw) return null;
  try {
    const value = JSON.parse(atob(raw)) as Partial<SyncSpikeConfig>;
    if (
      typeof value.relay !== "string" ||
      typeof value.key !== "string" ||
      typeof value.vaultId !== "string" ||
      typeof value.fileId !== "string" ||
      (value.role !== "A" && value.role !== "B")
    ) {
      return null;
    }
    return {
      relay: value.relay,
      key: value.key,
      epoch: Number(value.epoch ?? 1),
      vaultId: value.vaultId,
      fileId: value.fileId,
      role: value.role,
      resume: typeof value.resume === "string" ? value.resume : undefined,
    };
  } catch {
    return null;
  }
}

/** Encode a config into the query parameter the app reads. */
export function encodeSyncSpikeConfig(config: SyncSpikeConfig): string {
  return btoa(JSON.stringify(config));
}
