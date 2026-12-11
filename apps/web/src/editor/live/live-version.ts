/** An editor's page version must move forward when main writes the page itself. */
export interface VersionRef {
  current: string | undefined;
}
export interface PageUpdatedInfo {
  id?: unknown;
  updated?: unknown;
  /** The merged frontmatter main wrote; the next save must send it (a frontmatter-only map). */
  frontmatter?: unknown;
}
export interface FrontmatterRef { pending: Record<string, unknown> | undefined }

export function adoptPageUpdated(
  ref: VersionRef,
  currentId: string,
  info: PageUpdatedInfo | null | undefined,
  frontmatter?: FrontmatterRef,
): void {
  if (!info || info.id !== currentId) return;
  if (typeof info.updated === "string" && info.updated && (!ref.current || info.updated > ref.current)) {
    ref.current = info.updated;
  }
  if (frontmatter && info.frontmatter && typeof info.frontmatter === "object") {
    frontmatter.pending = info.frontmatter as Record<string, unknown>;
  }
}

/** The properties patch the next save adds (then clears), or undefined. */
export function takeFrontmatterPatch(frontmatter: FrontmatterRef): { set: Record<string, unknown> } | undefined {
  if (!frontmatter.pending) return undefined;
  const set = frontmatter.pending;
  frontmatter.pending = undefined;
  return { set };
}

/** Subscribe an editor to main's page-version updates; returns an unsubscribe. */
export function subscribePageUpdated(
  bridge: { onPageUpdated?: (cb: (info: PageUpdatedInfo) => void) => () => void } | null | undefined,
  currentId: string,
  ref: VersionRef,
  frontmatter?: FrontmatterRef,
): () => void {
  return bridge?.onPageUpdated?.((info) => adoptPageUpdated(ref, currentId, info, frontmatter)) ?? (() => undefined);
}
