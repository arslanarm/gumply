/**
 * The desktop vault rail bridge's pure core (#5iyfksze): a fixed command
 * allowlist and argument shapes. No Electron import, so it is unit-tested.
 */
export type VaultRailCommand =
  | "vault.list"
  | "vault.switch"
  | "vault.openDialog"
  | "vault.createDialog"
  | "vault.showInFolder"
  | "vault.remove"
  | "vault.reorder";

/** Why a rail command was turned away, or null when the sender may act. */
export type VaultBridgeRejection = "switching" | "refused" | null;

/**
 * The bridge's answer for an untrusted sender (#dw2damj8). While a vault switch
 * runs, the page still showing belongs to the vault just closed: its rail
 * commands say "switching" instead of a refusal, so the rail can show
 * "Opening…" rather than a silent error.
 */
export function vaultBridgeRejection(options: {
  trusted: boolean;
  senderFrame: { url: string } | null | undefined;
  mainFrame: { url: string } | null | undefined;
  switching: boolean;
  closedOrigin: string | null | undefined;
}): VaultBridgeRejection {
  if (options.trusted) return null;
  const { senderFrame, mainFrame, closedOrigin } = options;
  if (!options.switching || !closedOrigin || !senderFrame || !mainFrame || senderFrame !== mainFrame) return "refused";
  try {
    return new URL(senderFrame.url).origin === closedOrigin ? "switching" : "refused";
  } catch {
    return "refused";
  }
}

export type VaultRailArgs =
  | Record<string, never>
  | { path: string }
  | { paths: string[] };

const NO_ARGS = new Set<VaultRailCommand>(["vault.list", "vault.openDialog", "vault.createDialog"]);
const PATH_COMMANDS = new Set<VaultRailCommand>(["vault.switch", "vault.showInFolder", "vault.remove"]);

function bad(detail: string): Error {
  return Object.assign(new Error(detail), { error: "bad_arguments" as const, detail });
}

function pathArg(value: unknown, field = "path"): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) throw bad(`${field} must be a path`);
  if (value.includes("\0")) throw bad(`${field} is not a path`);
  return value;
}

export function validateVaultRailCommand(name: unknown, args: unknown): { command: VaultRailCommand; args: VaultRailArgs } {
  if (typeof name !== "string" || (!NO_ARGS.has(name as VaultRailCommand) && !PATH_COMMANDS.has(name as VaultRailCommand) && name !== "vault.reorder")) {
    throw bad("unknown command");
  }
  const command = name as VaultRailCommand;
  const record = args ?? {};
  if (typeof record !== "object" || Array.isArray(record)) throw bad("arguments must be an object");
  if (NO_ARGS.has(command)) {
    if (Object.keys(record as object).length > 0) throw bad(`${command} takes no arguments`);
    return { command, args: {} };
  }
  if (command === "vault.reorder") {
    const paths = (record as { paths?: unknown }).paths;
    if (!Array.isArray(paths) || paths.length > 100) throw bad("paths must be a list");
    if (Object.keys(record as object).some((key) => key !== "paths")) throw bad("reorder takes only paths");
    return { command, args: { paths: paths.map((item) => pathArg(item, "paths[]")) } };
  }
  const path = (record as { path?: unknown }).path;
  if (Object.keys(record as object).some((key) => key !== "path")) throw bad(`${command} takes only path`);
  return { command, args: { path: pathArg(path) } };
}
