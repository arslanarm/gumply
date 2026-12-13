/**
 * #952e56mm, docs/engineering.md §1.3: what a round log line says for a path in the vault. Never the
 * path itself (a note's name is the person's text): Gumply's own files (`.gumply/<file>`) by name,
 * anything of the person's as `vault:<kind>#<hash>`, the same form the desktop's shared-vault lines
 * use (#tyvz9xxz). The hash is keyed with a key new in each run and never stored, so a short name
 * can't be found from the log by trying names, and one path gives one hash within a run, so lines
 * about the same file can be matched up.
 */
import { kindOf } from "./scan.js";
import { createHash, randomBytes } from "./platform-crypto.js";

let key: Uint8Array | null = null;

export function logPlace(path: string): string {
  const parts = path.split("/");
  if (path === ".gumply" || (parts.length === 2 && parts[0] === ".gumply")) return `vault:${path}`;
  key ??= randomBytes(32);
  const hash = createHash("sha256").update(key).update(new Uint8Array([0])).update(path).digest("hex").slice(0, 8);
  return `vault:${kindOf(path)}#${hash}`;
}

/**
 * #qh4q9byk: a code from elsewhere (an error's `code`, a server's error string) for a log line, if it
 * is one: letters, digits and `_`, at most 40. Anything else, which could be text with a path in it,
 * is `fallback`.
 */
export function logCode(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[A-Za-z0-9_]{1,40}$/.test(value) ? value : fallback;
}

/** An error for a log code: its `code` (`ENOENT`, `EACCES`, …) or its name, never its message (it may hold a path). */
export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
  return error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "Error";
}
