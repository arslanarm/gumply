/** L-U2: which page History should open for a live outside-change Compare. */
export interface ComparePage { id: string }

export function liveCompareTarget<T extends ComparePage>(
  pages: readonly T[],
  selected: T | null,
  detail: { copyId?: unknown; copyPath?: unknown } | null | undefined,
): T | null {
  const copyId = typeof detail?.copyId === "string" ? detail.copyId : undefined;
  const copyPath = typeof detail?.copyPath === "string" ? detail.copyPath.replace(/\.md$/i, "") : undefined;
  return pages.find((page) => page.id === copyId || (copyPath !== undefined && page.id === copyPath)) ?? selected;
}
