/**
 * "Vault settings…" on a vault that isn't open: it is opened first, which reloads the window on
 * another origin. `gumply:*` entries follow the window there (ui-state.ts), so one carries the wish.
 */
const KEY = "gumply:open-vault-settings";

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const folder = (path: string) => path.replace(/[\\/]+$/, "");

export function requestVaultSettings(path: string): void {
  storage()?.setItem(KEY, path);
}

export function clearVaultSettingsRequest(): void {
  if (storage()?.getItem(KEY) != null) storage()?.removeItem(KEY);
}

/** Whether this window was opened to show `openVault`'s settings. */
export function vaultSettingsRequested(openVault: string | null): boolean {
  const asked = storage()?.getItem(KEY);
  return Boolean(asked && openVault && folder(asked) === folder(openVault));
}
