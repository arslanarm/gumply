/**
 * The desktop vault rail bridge's pure core (#5iyfksze): a fixed command
 * allowlist and argument shapes. No Electron import, so it is unit-tested.
 */
export type VaultRailCommand =
  | "vault.list"
  | "vault.switch"
  | "vault.switchIndex"
  | "vault.openDialog"
  | "vault.createDialog"
  | "vault.newWindow"
  | "vault.showInFolder"
  | "vault.remove"
  | "vault.reorder";

export type VaultRailArgs =
  | Record<string, never>
  | { path: string }
  | { index: number }
  | { paths: string[] };

const NO_ARGS = new Set<VaultRailCommand>(["vault.list", "vault.openDialog", "vault.createDialog"]);
const PATH_COMMANDS = new Set<VaultRailCommand>(["vault.switch", "vault.newWindow", "vault.showInFolder", "vault.remove"]);

function bad(detail: string): Error {
  return Object.assign(new Error(detail), { error: "bad_arguments" as const, detail });
}

function pathArg(value: unknown, field = "path"): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) throw bad(`${field} must be a path`);
  if (value.includes("\0")) throw bad(`${field} is not a path`);
  return value;
}

export function validateVaultRailCommand(name: unknown, args: unknown): { command: VaultRailCommand; args: VaultRailArgs } {
  if (typeof name !== "string" || (!NO_ARGS.has(name as VaultRailCommand) && !PATH_COMMANDS.has(name as VaultRailCommand) && name !== "vault.reorder" && name !== "vault.switchIndex")) {
    throw bad("unknown command");
  }
  const command = name as VaultRailCommand;
  const record = args ?? {};
  if (typeof record !== "object" || Array.isArray(record)) throw bad("arguments must be an object");
  if (NO_ARGS.has(command)) {
    if (Object.keys(record as object).length > 0) throw bad(`${command} takes no arguments`);
    return { command, args: {} };
  }
  if (command === "vault.switchIndex") {
    const index = (record as { index?: unknown }).index;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > 99) throw bad("index must be a small integer");
    if (Object.keys(record as object).some((key) => key !== "index")) throw bad("switchIndex takes only index");
    return { command, args: { index } };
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
