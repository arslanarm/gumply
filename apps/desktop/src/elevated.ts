/**
 * #4agaezh5: whether Gumply runs as administrator on Windows ("Run as administrator", or started
 * by an elevated program). Files and folders it makes then belong to Administrators, and the
 * person's normal account may later be refused (EPERM) changing or deleting them.
 *
 * `whoami /groups` lists the process token's mandatory label: High (S-1-16-12288) or System
 * (S-1-16-16384) means elevated; a normal launch is Medium (S-1-16-8192). Null when it can't tell.
 * No Electron import, so this is unit-tested directly.
 */
import { execFile } from "node:child_process";

export type RunWhoami = () => Promise<string>;

const ELEVATED_LABELS = ["S-1-16-12288", "S-1-16-16384"];
const NORMAL_LABELS = ["S-1-16-8192", "S-1-16-4096", "S-1-16-0"];

const runWhoami: RunWhoami = () =>
  new Promise((resolve, reject) => {
    execFile("whoami", ["/groups", "/fo", "csv", "/nh"], { windowsHide: true, timeout: 5_000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });

/** On Windows: true when elevated, false when not, null when unknown. Elsewhere: null. */
export async function windowsElevated(options: { platform?: NodeJS.Platform; run?: RunWhoami } = {}): Promise<boolean | null> {
  if ((options.platform ?? process.platform) !== "win32") return null;
  let groups: string;
  try {
    groups = await (options.run ?? runWhoami)();
  } catch {
    return null;
  }
  if (ELEVATED_LABELS.some((label) => groups.includes(label))) return true;
  if (NORMAL_LABELS.some((label) => groups.includes(label))) return false;
  return null;
}
