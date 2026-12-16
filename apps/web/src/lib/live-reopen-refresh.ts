/**
 * #89eck9ze: whether the saved page on disk differs from the page an editor loaded.
 * Compare the server's version strings for equality, never their ordering: a device's clock can
 * put an end commit's `updated` behind the version this device loaded. The same version also
 * means this device's own flush is already reflected in the loaded page (no needless reload).
 */
export function liveReopenNeedsReload(loadedVersion: string, latestVersion: string): boolean {
  return latestVersion !== loadedVersion;
}

