/**
 * The shared dev-only sync bridge's pure core: command allowlist and sender check.
 * No Electron import, so it is unit-testable.
 */
export type SyncCommandName = "link.start" | "link.approve" | "link.reject" | "link.typeCode" | "link.cancel";

export interface SyncCommandError {
  error: "unknown_command" | "bad_arguments";
  detail?: string;
}

const NO_ARGS = new Set<SyncCommandName>(["link.start", "link.approve", "link.reject", "link.cancel"]);

export function validateSyncCommand(name: unknown, args: unknown): { command: SyncCommandName; args: Record<string, never> | { code: string } } {
  if (typeof name !== "string") throw bad("command name must be a string");
  if (![...NO_ARGS, "link.typeCode"].includes(name as SyncCommandName)) throw bad(`unknown command ${name}`);
  const command = name as SyncCommandName;
  const record = args ?? {};
  if (typeof record !== "object" || Array.isArray(record)) throw bad("arguments must be an object");
  if (command !== "link.typeCode") {
    if (Object.keys(record as object).length > 0) throw bad(`${command} takes no arguments`);
    return { command, args: {} };
  }
  const code = (record as { code?: unknown }).code;
  if (typeof code !== "string") throw bad("code must be a string");
  const digits = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(digits)) throw bad("code must be six digits");
  if (Object.keys(record as object).some((key) => key !== "code")) throw bad("typeCode takes only code");
  return { command, args: { code: digits } };
}

/**
 * IPC is accepted only from our window's main frame at the app origin. A
 * web-embed child frame never loads the preload (`nodeIntegrationInSubFrames`
 * stays false), and anything else is dropped.
 */
export function isTrustedSyncSender(options: {
  senderFrame: { url: string } | null | undefined;
  mainFrame: { url: string } | null | undefined;
  allowedOrigin: string | null | undefined;
}): boolean {
  const { senderFrame, mainFrame, allowedOrigin } = options;
  if (!senderFrame || !mainFrame || !allowedOrigin) return false;
  if (senderFrame !== mainFrame) return false;
  try {
    return new URL(senderFrame.url).origin === allowedOrigin;
  } catch {
    return false;
  }
}

function bad(detail: string): SyncCommandError & Error {
  return Object.assign(new Error(detail), { error: "bad_arguments" as const, detail });
}
