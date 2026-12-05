/**
 * The desktop app's log file (#yw65mcv9): a blank window on Windows left
 * nothing to look at, so the main process keeps a small rotating log in
 * `<userData>/logs/main.log`. It holds only structured desktop events, never
 * vault content: free text is not logged, and paths under the vault are cut to
 * `<vault>/…`, the app's data and home folders to `<userData>` and `<home>`.
 */
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export const LOG_DIR = "logs";
export const LOG_FILE = "main.log";
/** Rotate at about 1 MB, keeping the previous file as `main.log.1` (2 files). */
export const MAX_LOG_BYTES = 1024 * 1024;

/** Folders whose absolute paths must never reach the log as they are. */
export interface LogPaths {
  vault?: string | null;
  userData?: string | null;
  home?: string | null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The path with both separators, so a Windows or Unix spelling is caught. */
function pathVariants(path: string): string[] {
  const variants = new Set([path, path.replaceAll("\\", "/"), path.replaceAll("/", "\\")]);
  // A bare root would match everything.
  return [...variants].filter((variant) => variant !== "" && variant !== "/" && variant !== "\\");
}

/**
 * Belt-and-braces redaction. Structured events normally carry no paths at all;
 * if one ever does, the vault path is cut together with everything after it up
 * to the closing quote or the end of the line, so a note name with spaces
 * (`My Diary.md`) can't survive. The app's data and home folders become
 * `<userData>` and `<home>`.
 */
export function redactForLog(text: string, paths: LogPaths = {}): string {
  let out = String(text);
  const vault = paths.vault;
  if (vault) {
    const variants = pathVariants(vault).map(escapeRegExp).join("|");
    if (variants) {
      out = out.replace(new RegExp(`(?:${variants})[^"'\`\\n]*`, "gi"), (match) =>
        match.length === vault.length ? "<vault>" : "<vault>/…",
      );
    }
  }
  // The app's data folder before home, so `<userData>` wins when it is inside home.
  for (const [path, label] of [
    [paths.userData, "<userData>"],
    [paths.home, "<home>"],
  ] as const) {
    if (!path) continue;
    for (const variant of pathVariants(path)) out = out.split(variant).join(label);
  }
  return out;
}

/** One timestamped line, tagged with the pid so two launches can be told apart. */
export function formatLogLine(date: Date, pid: number, message: string): string {
  return `${date.toISOString()} [${pid}] ${message.replaceAll("\r\n", "\n")}\n`;
}

/**
 * Append-only log with size rotation: when the next line would pass
 * `maxBytes`, the current file becomes `<file>.1` (replacing an older one)
 * and a new file starts. A second launch passes `rotate: false`, so it can
 * write its one hand-over line without touching the running instance's files.
 * Logging never throws: a full disk or a permission problem must not take the
 * app down.
 */
export class LogFile {
  readonly dir: string;
  readonly file: string;
  private readonly maxBytes: number;
  private readonly now: () => Date;
  private readonly pid: number;
  private readonly rotate: boolean;
  private size: number;

  constructor(options: { dir: string; maxBytes?: number; now?: () => Date; pid?: number; rotate?: boolean }) {
    this.dir = options.dir;
    this.file = join(options.dir, LOG_FILE);
    this.maxBytes = options.maxBytes ?? MAX_LOG_BYTES;
    this.now = options.now ?? (() => new Date());
    this.pid = options.pid ?? process.pid;
    this.rotate = options.rotate ?? true;
    mkdirSync(this.dir, { recursive: true });
    this.size = this.currentSize();
  }

  private currentSize(): number {
    try {
      return statSync(this.file).size;
    } catch {
      return 0;
    }
  }

  write(message: string): void {
    const line = formatLogLine(this.now(), this.pid, message);
    const bytes = Buffer.byteLength(line);
    if (this.rotate && this.size > 0 && this.size + bytes > this.maxBytes) this.rotateFile();
    try {
      appendFileSync(this.file, line);
      this.size += bytes;
    } catch {
      // Never let a log write break the app.
    }
  }

  private rotateFile(): void {
    try {
      rmSync(`${this.file}.1`, { force: true });
      renameSync(this.file, `${this.file}.1`);
    } catch {
      // The old file could not be moved: keep appending to it.
    }
    this.size = 0;
  }
}
