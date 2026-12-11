/** An editor's page version must move forward when main writes the page itself. */
export interface VersionRef {
  current: string | undefined;
}
export interface PageUpdatedInfo {
  id?: unknown;
  updated?: unknown;
}

export function adoptPageUpdated(ref: VersionRef, currentId: string, info: PageUpdatedInfo | null | undefined): void {
  if (!info || info.id !== currentId || typeof info.updated !== "string" || !info.updated) return;
  if (!ref.current || info.updated > ref.current) ref.current = info.updated;
}

/** Subscribe an editor to main's page-version updates; returns an unsubscribe. */
export function subscribePageUpdated(
  bridge: { onPageUpdated?: (cb: (info: PageUpdatedInfo) => void) => () => void } | null | undefined,
  currentId: string,
  ref: VersionRef,
): () => void {
  return bridge?.onPageUpdated?.((info) => adoptPageUpdated(ref, currentId, info)) ?? (() => undefined);
}
