/**
 * The shared dev-only sync bridge's pure core: command allowlist and sender check.
 * No Electron import, so it is unit-testable.
 */
export type SyncCommandName =
  | "link.start"
  | "link.approve"
  | "link.reject"
  | "link.typeCode"
  | "link.cancel"
  | "sync.state"
  | "sync.signIn"
  | "sync.signOut"
  | "sync.setup"
  | "sync.confirmWords"
  | "sync.listDevices"
  | "sync.ensureDevice"
  | "sync.revokeDevice"
  | "sync.vault.list"
  | "sync.vault.turnOff"
  | "sync.brake.review"
  | "sync.brake.continue"
  | "sync.brake.stop"
  | "sync.resume";

export type SyncCommandArgs =
  | Record<string, never>
  | { code: string }
  | { words: [string, string] }
  | { deviceId: string };

export interface SyncCommandError {
  error: "unknown_command" | "bad_arguments";
  detail?: string;
}

const NO_ARGS = new Set<SyncCommandName>([
  "link.start",
  "link.approve",
  "link.reject",
  "link.cancel",
  "sync.state",
  "sync.signIn",
  "sync.signOut",
  "sync.setup",
  "sync.listDevices",
  "sync.ensureDevice",
  "sync.vault.list",
  "sync.vault.turnOff",
  "sync.brake.review",
  "sync.brake.continue",
  "sync.brake.stop",
  "sync.resume",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateSyncCommand(name: unknown, args: unknown): { command: SyncCommandName; args: SyncCommandArgs } {
  if (typeof name !== "string") throw bad("command name must be a string");
  if (name !== "link.typeCode" && name !== "sync.confirmWords" && name !== "sync.revokeDevice" && !NO_ARGS.has(name as SyncCommandName)) {
    throw bad(`unknown command ${name}`);
  }
  const command = name as SyncCommandName;
  const record = args ?? {};
  if (typeof record !== "object" || Array.isArray(record)) throw bad("arguments must be an object");
  if (NO_ARGS.has(command)) {
    if (Object.keys(record as object).length > 0) throw bad(`${command} takes no arguments`);
    return { command, args: {} };
  }
  if (command === "link.typeCode") {
    const code = (record as { code?: unknown }).code;
    if (typeof code !== "string") throw bad("code must be a string");
    const digits = code.replace(/\s/g, "");
    if (!/^\d{6}$/.test(digits)) throw bad("code must be six digits");
    if (Object.keys(record as object).some((key) => key !== "code")) throw bad("typeCode takes only code");
    return { command, args: { code: digits } };
  }
  if (command === "sync.confirmWords") {
    const words = (record as { words?: unknown }).words;
    if (!Array.isArray(words) || words.length !== 2) throw bad("words must be two values");
    if (!words.every((word) => typeof word === "string" && word.trim().length > 0 && word.length <= 64)) {
      throw bad("words must be two non-empty strings");
    }
    if (Object.keys(record as object).some((key) => key !== "words")) throw bad("confirmWords takes only words");
    return { command, args: { words: [words[0].trim(), words[1].trim()] } };
  }
  const deviceId = (record as { deviceId?: unknown }).deviceId;
  if (typeof deviceId !== "string" || !UUID.test(deviceId)) throw bad("deviceId must be a uuid");
  if (Object.keys(record as object).some((key) => key !== "deviceId")) throw bad("revokeDevice takes only deviceId");
  return { command, args: { deviceId } };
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
