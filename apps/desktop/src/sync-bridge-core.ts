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
  | "sync.retry"
  | "sync.signIn"
  | "sync.signOut"
  | "sync.setup"
  | "sync.confirmWords"
  | "sync.recover"
  | "sync.recovery.new"
  | "sync.recovery.confirm"
  | "sync.recovery.cancel"
  | "sync.listDevices"
  | "sync.ensureDevice"
  | "sync.revokeDevice"
  | "sync.vault.list"
  | "sync.vault.turnOff"
  | "sync.vault.rename"
  | "sync.heldBack.answer"
  | "sync.brake.review"
  | "sync.brake.continue"
  | "sync.brake.stop"
  | "sync.resume"
  | "sync.notes.list"
  | "sync.vault.detect"
  | "sync.vault.turnOn"
  | "sync.vault.previewLink"
  | "sync.vault.confirmLink"
  | "sync.vault.place"
  | "sync.vault.choosePlace"
  | "sync.vault.download"
  | "sync.vault.openLocal"
  | "sync.share.lookup"
  | "sync.share.invite"
  | "sync.invites.list"
  | "sync.invites.accept"
  | "sync.invites.decline"
  | "sync.shared.folder"
  | "sync.shared.choose"
  | "sync.shared.resume"
  | "sync.members.list"
  | "sync.members.revoke"
  | "sync.members.setRole"
  | "sync.members.remove"
  | "sync.members.leave"
  | "sync.live.open"
  | "sync.live.update"
  | "sync.live.awareness"
  | "sync.live.close"
  | "sync.live.end"
  | "sync.live.log";

export type SyncCommandArgs =
  | Record<string, never>
  | { code: string }
  | { words: [string, string] }
  | { phrase: string }
  | { deviceId: string }
  | { root: string }
  | { root: string; confirmNotSynced?: boolean }
  | { root: string; vaultId: string; confirmNotSynced?: boolean }
  | { previewId: string }
  | { upload: boolean; files: string[] }
  | { email: string }
  | { vaultId: string; accountId: string; role: "edit" | "read"; codeConfirmed: boolean; qr: string }
  | { inviteId: string }
  | { inviteId: string; codeConfirmed: boolean; qr: string }
  | { vaultId: string }
  | { vaultId: string; inviteId: string }
  | { vaultId: string; accountId: string }
  | { name: string }
  | { path: string }
  | { path: string; bytes: string }
  | { path: string; left: LiveLeftReport };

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
  "sync.retry",
  "sync.signIn",
  "sync.signOut",
  "sync.setup",
  "sync.recovery.new",
  "sync.recovery.cancel",
  "sync.listDevices",
  "sync.ensureDevice",
  "sync.vault.list",
  "sync.vault.turnOff",
  "sync.brake.review",
  "sync.brake.continue",
  "sync.brake.stop",
  "sync.resume",
  "sync.notes.list",
  "sync.invites.list",
  "sync.shared.resume",
]);
const LIVE_LOG_CODE = /^live_[a-z_]+(?::[a-z0-9_]+(?:=[a-z0-9_]+)?)*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The log line for a command that failed validation. #n44wbb6y: a live code the page sent that isn't
 * a code is never logged as it is, but its loss is (§1.2).
 */
export function syncBadCommandLog(name: unknown): string {
  return name === "sync.live.log" ? "live_log_refused" : "sync_bridge_bad_command";
}

/** A failed sync command's log line: name, code and HTTP status (no secrets). */
export function syncCommandFailureLog(command: string, error: unknown): string {
  const code = typeof (error as { code?: unknown } | undefined)?.code === "string" ? (error as { code: string }).code : "failed";
  const status = (error as { status?: unknown } | undefined)?.status;
  return `sync_command_failed:${command}:${code}${typeof status === "number" ? `:${status}` : ""}`;
}

/**
 * #2cfkvgw7: closing a live page, the editor reports its room doc (`parseLeftReport` in the engine
 * reads it; this only checks its shape, dependency-free): `v`, the state vector as base64 (at most
 * `LIVE_CLOSE_MAX_SV` characters, `MAX_STATE_VECTOR_CHARS` in the engine) and the text's SHA-256 hex.
 */
export interface LiveLeftReport {
  v: 1;
  sv: string;
  hash: string;
}

export const LIVE_CLOSE_MAX_SV = 16_384;

function liveLeftReport(value: unknown): LiveLeftReport | null {
  if (!value || typeof value !== "object") return null;
  const { v, sv, hash } = value as { v?: unknown; sv?: unknown; hash?: unknown };
  if (v !== 1 || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return null;
  if (typeof sv !== "string" || sv.length > LIVE_CLOSE_MAX_SV || !/^[A-Za-z0-9+/]*={0,2}$/.test(sv)) return null;
  return { v, sv, hash };
}

export function validateSyncCommand(name: unknown, args: unknown): { command: SyncCommandName; args: SyncCommandArgs } {
  if (typeof name !== "string") throw bad("command name must be a string");
  const SHARING: readonly string[] = ["sync.share.lookup", "sync.share.invite", "sync.invites.accept", "sync.invites.decline", "sync.shared.folder", "sync.shared.choose", "sync.members.list", "sync.members.revoke", "sync.members.setRole", "sync.members.remove", "sync.members.leave", "sync.vault.place", "sync.vault.choosePlace", "sync.vault.download", "sync.vault.openLocal"];
  const LIVE: readonly string[] = ["sync.live.open", "sync.live.update", "sync.live.awareness", "sync.live.close", "sync.live.end", "sync.live.log"];
  if (name !== "link.typeCode" && name !== "sync.confirmWords" && name !== "sync.recovery.confirm" && name !== "sync.recover" && name !== "sync.revokeDevice" && name !== "sync.vault.detect" && name !== "sync.vault.turnOn" && name !== "sync.vault.previewLink" && name !== "sync.vault.confirmLink" && name !== "sync.vault.rename" && name !== "sync.heldBack.answer" && !SHARING.includes(name) && !LIVE.includes(name) && !NO_ARGS.has(name as SyncCommandName)) {
    throw bad(`unknown command ${name}`);
  }
  const command = name as SyncCommandName;
  const record = args ?? {};
  if (typeof record !== "object" || Array.isArray(record)) throw bad("arguments must be an object");
  if (NO_ARGS.has(command)) {
    if (Object.keys(record as object).length > 0) throw bad(`${command} takes no arguments`);
    return { command, args: {} };
  }
  if (command === "sync.live.open") {
    const path = (record as { path?: unknown }).path;
    if (typeof path !== "string" || path.length === 0) throw bad("path must be a non-empty string");
    // Extra keys are ignored: main is authoritative for `fileId`/`readOnly`.
    return { command, args: { path } };
  }
  if (command === "sync.live.update" || command === "sync.live.awareness") {
    const path = (record as { path?: unknown }).path;
    const bytes = (record as { bytes?: unknown }).bytes;
    if (typeof path !== "string" || path.length === 0) throw bad("path must be a non-empty string");
    if (typeof bytes !== "string" || bytes.length === 0) throw bad("bytes must be a non-empty base64 string");
    return { command, args: { path, bytes } };
  }
  if (command === "sync.live.log") {
    // #n44wbb6y: a live code from the page for main's log. A code and counts only (§1.3): never
    // text, a path or a key, so nothing but lowercase words, digits, `_`, `=` and `:`.
    const code = (record as { code?: unknown }).code;
    if (typeof code !== "string" || code.length > 120 || !LIVE_LOG_CODE.test(code)) throw bad("code must be a live code");
    if (Object.keys(record as object).some((key) => key !== "code")) throw bad("sync.live.log takes only code");
    return { command, args: { code } };
  }
  if (command === "sync.live.close" || command === "sync.live.end") {
    const path = (record as { path?: unknown }).path;
    if (typeof path !== "string" || path.length === 0) throw bad("path must be a non-empty string");
    // #2cfkvgw7: closing, the editor may report its room doc. One that isn't well formed is
    // dropped, never the close: a page must always be released.
    const left = command === "sync.live.close" ? liveLeftReport((record as { left?: unknown }).left) : null;
    if (left) return { command, args: { path, left } };
    return { command, args: { path } };
  }
  if (command === "link.typeCode") {
    const code = (record as { code?: unknown }).code;
    if (typeof code !== "string") throw bad("code must be a string");
    const digits = code.replace(/\s/g, "");
    if (!/^\d{6}$/.test(digits)) throw bad("code must be six digits");
    if (Object.keys(record as object).some((key) => key !== "code")) throw bad("typeCode takes only code");
    return { command, args: { code: digits } };
  }
  if (command === "sync.confirmWords" || command === "sync.recovery.confirm") {
    const words = (record as { words?: unknown }).words;
    if (!Array.isArray(words) || words.length !== 2) throw bad("words must be two values");
    if (!words.every((word) => typeof word === "string" && word.trim().length > 0 && word.length <= 64)) {
      throw bad("words must be two non-empty strings");
    }
    if (Object.keys(record as object).some((key) => key !== "words")) throw bad(`${command} takes only words`);
    return { command, args: { words: [words[0].trim(), words[1].trim()] } };
  }
  if (command === "sync.recover") {
    // #4zy8whbt: the 12 recovery words as typed. Checked in main; never echoed in an error.
    const phrase = (record as { phrase?: unknown }).phrase;
    if (typeof phrase !== "string" || phrase.trim().length === 0 || phrase.length > 1024) throw bad("phrase must be a non-empty string");
    if (Object.keys(record as object).some((key) => key !== "phrase")) throw bad("recover takes only phrase");
    return { command, args: { phrase } };
  }
  if (command === "sync.vault.detect") {
    const root = (record as { root?: unknown }).root;
    if (typeof root !== "string" || root.length === 0 || root.length > 4096) throw bad("root must be a path");
    if (Object.keys(record as object).some((key) => key !== "root")) throw bad("detect takes only root");
    return { command, args: { root } };
  }
  if (command === "sync.vault.turnOn" || command === "sync.vault.previewLink") {
    const root = (record as { root?: unknown }).root;
    const confirm = (record as { confirmNotSynced?: unknown }).confirmNotSynced;
    if (typeof root !== "string" || root.length === 0 || root.length > 4096) throw bad("root must be a path");
    if (confirm !== undefined && typeof confirm !== "boolean") throw bad("confirmNotSynced must be boolean");
    if (command === "sync.vault.turnOn") {
      if (Object.keys(record as object).some((key) => key !== "root" && key !== "confirmNotSynced")) throw bad("turnOn takes root and confirmNotSynced");
      return { command, args: { root, ...(confirm !== undefined ? { confirmNotSynced: confirm } : {}) } };
    }
    const vaultId = (record as { vaultId?: unknown }).vaultId;
    if (typeof vaultId !== "string" || !UUID.test(vaultId)) throw bad("vaultId must be a uuid");
    if (Object.keys(record as object).some((key) => key !== "root" && key !== "vaultId" && key !== "confirmNotSynced")) throw bad("previewLink takes root, vaultId and confirmNotSynced");
    return { command, args: { root, vaultId, ...(confirm !== undefined ? { confirmNotSynced: confirm } : {}) } };
  }
  if (command === "sync.vault.rename") {
    const vaultName = (record as { name?: unknown }).name;
    if (typeof vaultName !== "string" || vaultName.trim().length === 0 || vaultName.length > 200) throw bad("name must be 1 to 200 characters");
    if (Object.keys(record as object).some((key) => key !== "name")) throw bad("rename takes only name");
    return { command, args: { name: vaultName } };
  }
  if (command === "sync.heldBack.answer") {
    const { upload, files } = record as { upload?: unknown; files?: unknown };
    if (typeof upload !== "boolean") throw bad("upload must be boolean");
    if (!Array.isArray(files) || !files.every((file) => typeof file === "string" && file.length > 0 && file.length <= 4096)) throw bad("files must be paths");
    if (Object.keys(record as object).some((key) => key !== "upload" && key !== "files")) throw bad("answer takes upload and files");
    return { command, args: { upload, files: files as string[] } };
  }
  if (command === "sync.vault.confirmLink") {
    const previewId = (record as { previewId?: unknown }).previewId;
    if (typeof previewId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(previewId)) throw bad("previewId is invalid");
    if (Object.keys(record as object).some((key) => key !== "previewId")) throw bad("confirmLink takes only previewId");
    return { command, args: { previewId } };
  }
  if (SHARING.includes(command)) {
    const vaultId = (record as { vaultId?: unknown }).vaultId;
    const accountId = (record as { accountId?: unknown }).accountId;
    const inviteId = (record as { inviteId?: unknown }).inviteId;
    const role = (record as { role?: unknown }).role;
    const email = (record as { email?: unknown }).email;
    const codeConfirmed = (record as { codeConfirmed?: unknown }).codeConfirmed;
    const allowed: Record<string, readonly string[]> = {
      "sync.share.lookup": ["email"],
      "sync.share.invite": ["vaultId", "accountId", "role", "codeConfirmed", "qr"],
      "sync.invites.accept": ["inviteId", "codeConfirmed", "qr"],
      "sync.invites.decline": ["inviteId"],
      "sync.shared.folder": ["inviteId"],
      "sync.shared.choose": ["inviteId"],
      "sync.members.list": ["vaultId"],
      "sync.members.revoke": ["vaultId", "inviteId"],
      "sync.members.setRole": ["vaultId", "accountId", "role"],
      "sync.members.remove": ["vaultId", "accountId"],
      "sync.members.leave": ["vaultId"],
      "sync.vault.place": ["vaultId"],
      "sync.vault.choosePlace": ["vaultId"],
      "sync.vault.download": ["vaultId"],
      "sync.vault.openLocal": ["vaultId"],
    };
    const keys = allowed[command]!;
    if (Object.keys(record as object).some((key) => !keys.includes(key))) throw bad(`${command} takes ${keys.join(", ")}`);
    if (keys.includes("vaultId") && (typeof vaultId !== "string" || !UUID.test(vaultId))) throw bad("vaultId must be a uuid");
    if (keys.includes("accountId") && (typeof accountId !== "string" || accountId.length === 0 || accountId.length > 128)) throw bad("accountId is invalid");
    if (keys.includes("inviteId") && (typeof inviteId !== "string" || !UUID.test(inviteId))) throw bad("inviteId must be a uuid");
    if (keys.includes("role") && role !== "edit" && role !== "read") throw bad("role must be edit or read");
    if (keys.includes("email") && (typeof email !== "string" || email.length > 320 || !/^[^@\s]+@[^@\s]+$/.test(email))) throw bad("email is invalid");
    if (keys.includes("codeConfirmed") && typeof codeConfirmed !== "boolean") throw bad("codeConfirmed must be boolean");
    const qr = (record as { qr?: unknown }).qr;
    if (keys.includes("qr") && (typeof qr !== "string" || !/^gumply-member:v1:[A-Za-z0-9_-]{43}$/.test(qr))) throw bad("qr is invalid");
    return { command, args: record as never };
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
