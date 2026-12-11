/**
 * While a page is live its outside changes go only through the live map; the ordinary disk
 * refresh must not reload it under the session. When the session ends this is true again.
 */
export function pageReloadAllowed(pageId: string, isLive: (id: string) => boolean): boolean {
  return true; /* mutation */
}
