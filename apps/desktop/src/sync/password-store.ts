/**
 * L2: choose a real OS keyring on Linux. Chromium only auto-selects
 * libsecret/kwallet on GNOME/KDE (`XDG_CURRENT_DESKTOP`); on sway, Hyprland,
 * i3 and the like it falls back to basic_text even when a Secret Service is
 * running. Packaged builds then refuse to store tokens (never plain text), so
 * we ask for gnome-libsecret explicitly. KDE keeps Chromium's kwallet default,
 * and an explicit `--password-store` (or the dev basic_text escape hatch) wins.
 */
export interface PasswordStoreInput {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  argv?: readonly string[];
}

export function linuxPasswordStoreSwitch({ platform, env, argv = [] }: PasswordStoreInput): string | null {
  if (platform !== "linux") return null;
  // An explicit --password-store from the user is never overridden.
  if (argv.some((arg) => arg === "--password-store" || arg.startsWith("--password-store="))) return null;
  // The dev/test escape hatch (basic_text) is chosen elsewhere; don't fight it.
  if (env.GUMPLY_SYNC_PASSWORD_STORE === "basic") return null;
  const desktop = (env.XDG_CURRENT_DESKTOP ?? "").toUpperCase();
  // KDE/Plasma already get kwallet from Chromium's default.
  if (desktop.includes("KDE") || desktop.includes("PLASMA")) return null;
  return "gnome-libsecret";
}
