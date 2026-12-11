/**
 * Shared desktop-e2e teardown. An app killed during a hang test can still be
 * writing in user-data as the test ends, so wait for the child to exit before
 * removing the scratch folder, and retry the removal under load.
 */
import { once } from "node:events";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { TestInfo } from "@playwright/test";

/** Kill if needed, then wait for exit (bounded; a process that ignores SIGKILL is not ours to fix). */
export async function stopProcess(child: ChildProcess, timeoutMs = 10_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await Promise.race([
    once(child, "exit").then(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

const failed = (testInfo: TestInfo) => testInfo.status !== testInfo.expectedStatus;

/**
 * Remove a scratch tree; retries cover an app that was still flushing when it exited.
 * With `KEEP_USERDATA_ON_FAILURE=1`, a failed test's tree (user data, vaults) is kept and its path printed.
 */
export function removeScratch(path: string, testInfo?: TestInfo): void {
  if (testInfo && failed(testInfo) && process.env.KEEP_USERDATA_ON_FAILURE === "1") {
    console.log(`KEEP_USERDATA_ON_FAILURE: kept ${path} for "${testInfo.title}"`);
    return;
  }
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/**
 * After a failed test, save what each device left behind into the test's output folder (next to
 * Playwright's own artifacts): `<device>/logs` (main.log), `<device>/sync/<vault>/index.json` (what
 * it thinks is synced), and `<device>/vault-hashes.txt` (what is on disk). Call it after the apps
 * have closed, so their logs are flushed. `scratch` holds one folder per device, each with `user-data`
 * and `vault`.
 */
export function saveFailureState(scratch: string, testInfo: TestInfo): void {
  if (!failed(testInfo) || !existsSync(scratch)) return;
  for (const device of readdirSync(scratch)) {
    const userData = join(scratch, device, "user-data");
    const vault = join(scratch, device, "vault");
    if (!existsSync(userData)) continue;
    const out = testInfo.outputPath(device);
    try {
      if (existsSync(join(userData, "logs"))) cpSync(join(userData, "logs"), join(out, "logs"), { recursive: true });
      const sync = join(userData, "sync");
      for (const name of existsSync(sync) ? readdirSync(sync) : []) {
        const index = join(sync, name, "index.json");
        if (existsSync(index)) cpSync(index, join(out, "sync", name, "index.json"));
      }
      if (existsSync(vault)) {
        const lines = (readdirSync(vault, { recursive: true }) as string[])
          .map((name) => join(vault, name))
          .filter((file) => statSync(file).isFile())
          .map((file) => `${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${relative(vault, file)}`);
        writeFileSync(join(out, "vault-hashes.txt"), `${lines.join("\n")}\n`);
      }
    } catch (error) {
      console.log(`saveFailureState: ${device}: ${String(error)}`);
    }
  }
}
