/**
 * L3: wake Linux's Secret Service before Electron picks the safeStorage
 * backend. After a reboot on Hyprland/KDE, `org.freedesktop.secrets` may not
 * exist yet (only `org.kde.secretservicecompat` is activatable), so Chromium
 * falls back to basic_text and the saved session can't be opened. Ping the
 * Secret Service, start the wallet service that is activatable, then re-ping.
 * Bounded to a short total; never a hard startup requirement.
 */
import { execFileSync } from "node:child_process";

export type KeyringWakeResult =
  | "already"
  | "not-present"
  | "unavailable"
  | "timeout"
  | `activated:${string}`;

export interface BusReply {
  ok: boolean;
  stdout: string;
}

/** One `dbus-send` call, or null when the tool is missing. */
export type BusCall = (args: string[], timeoutMs: number) => BusReply | null;

export interface KeyringWakeInput {
  call: BusCall;
  log?: (code: string) => void;
  now?: () => number;
  totalMs?: number;
}

const SECRET_SERVICE = "org.freedesktop.secrets";
/** In order: KWallet 6/5, then ksecretd's compat hook, then GNOME Keyring. */
export const ACTIVATABLE_CANDIDATES = ["org.kde.kwalletd6", "org.kde.kwalletd5", "org.kde.secretservicecompat", "org.gnome.keyring"] as const;

const DBUS = ["--session", "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus"];

function names(output: string): string[] {
  return [...output.matchAll(/string "([^"]+)"/g)].map((match) => match[1]!);
}

/** L3 only applies when L2 selected libsecret (gnome-libsecret). */
export function shouldWakeSecretService(input: { platform: NodeJS.Platform; store: string | null; env: Record<string, string | undefined> }): boolean {
  return input.platform === "linux" && input.store === "gnome-libsecret" && input.env.GUMPLY_SYNC_PASSWORD_STORE !== "basic";
}

/**
 * Ping, start one activatable wallet service, re-ping. Returns which name
 * worked (or why not), all within `totalMs` (2 s by default).
 */
export function wakeSecretService({ call, log, now = Date.now, totalMs = 2000 }: KeyringWakeInput): KeyringWakeResult {
  const deadline = now() + totalMs;
  const remaining = () => Math.max(1, deadline - now());
  const timedOut = () => now() >= deadline;
  const ping = (): boolean | null => {
    const reply = call([...DBUS, "org.freedesktop.DBus.NameHasOwner", `string:${SECRET_SERVICE}`], remaining());
    if (!reply) return null;
    return reply.stdout.includes("boolean true");
  };

  try {
    const first = ping();
    if (first === null) return "unavailable";
    if (first) return "already";
    if (timedOut()) return "timeout";
    const listed = call([...DBUS, "org.freedesktop.DBus.ListActivatableNames"], remaining());
    if (!listed) return "unavailable";
    const activatable = new Set(names(listed.stdout));
    for (const candidate of ACTIVATABLE_CANDIDATES) {
      if (!activatable.has(candidate)) continue;
      if (timedOut()) return "timeout";
      const started = call([...DBUS, "org.freedesktop.DBus.StartServiceByName", `string:${candidate}`, "uint32:0"], remaining());
      if (!started?.ok) continue;
      const second = ping();
      if (second) return `activated:${candidate}`;
      if (timedOut()) return "timeout";
    }
    return "not-present";
  } catch {
    log?.("wake_error");
    return "unavailable";
  }
}

/** The real bus, or null when `dbus-send` is not installed. */
export function dbusCall(): BusCall {
  return (args, timeoutMs) => {
    try {
      const stdout = execFileSync("dbus-send", args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"] });
      return { ok: true, stdout };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      return { ok: false, stdout: "" };
    }
  };
}
