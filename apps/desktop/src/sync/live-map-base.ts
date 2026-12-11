/**
 * L-E3b: the base for a live-map request is the bytes Gumply last wrote (the manifest
 * version), never the device's local file — using the local file makes base == other and the
 * joiner's edit disappears (L-E3b Must 1). `localFileBytes` is accepted only so callers/tests
 * make the hazard explicit; it is deliberately ignored.
 */
import { BaseCache } from "@gumply/sync-engine/local-index";

export interface LiveMapBaseRow {
  fileId?: string;
  localPath?: string;
  path?: string;
  base?: string | null;
}

export async function manifestBaseFor(
  bindingDir: string,
  row: LiveMapBaseRow | null | undefined,
  localFileBytes?: Uint8Array | null,
): Promise<Uint8Array | null> {
  void localFileBytes; // never the base
  if (!row?.base) return null;
  return new BaseCache(`${bindingDir}/base`).get(row.base).catch(() => null);
}
