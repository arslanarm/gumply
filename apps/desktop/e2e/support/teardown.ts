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
import { expect, type ElectronApplication, type TestInfo } from "@playwright/test";

/** Kill if needed, then wait for exit (bounded; a process that ignores SIGKILL is not ours to fix). */
export async function stopProcess(child: ChildProcess, timeoutMs = 10_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await Promise.race([
    once(child, "exit").then(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

/** #dnxgv4cb: how long one teardown step may take before it is given up (an app: then killed). */
export const TEARDOWN_STEP_MS = 30_000;

/**
 * #dnxgv4cb: one teardown step, bounded and logged with its time (`teardown <step>: done in <ms> ms`),
 * so a hang says which step held it. On timeout `onTimeout` runs (an app: kill its process) and the
 * teardown goes on. A step that throws is logged and the teardown goes on too.
 */
export async function teardownStep(
  step: string,
  run: () => Promise<unknown> | undefined,
  onTimeout?: () => Promise<void>,
  timeoutMs = TEARDOWN_STEP_MS,
): Promise<void> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    Promise.resolve(run()).then(
      () => "done",
      (error: unknown) => `failed (${error instanceof Error ? error.name : typeof error})`,
    ),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  if (outcome !== "timeout") {
    console.log(`teardown ${step}: ${outcome} in ${Date.now() - started} ms`);
    return;
  }
  console.log(`teardown ${step}: timed out after ${Date.now() - started} ms`);
  await onTimeout?.();
}

/**
 * #dnxgv4cb: close an app (bounded). One that doesn't close in time is killed by its PID, logged, and
 * the test fails (softly: the rest of the teardown still runs). A quit that never ends is an app bug
 * (a dialog nobody answers), so it must not pass quietly once the kill unblocks the teardown.
 */
export async function closeApp(app: ElectronApplication, label: string): Promise<void> {
  let child: ChildProcess;
  try {
    child = app.process();
  } catch {
    // Closed by the test already (a device that goes off and comes back): nothing to close.
    console.log(`teardown close ${label}: already closed`);
    return;
  }
  let killed = false;
  await teardownStep(`close ${label}`, () => app.close(), async () => {
    console.log(`teardown close ${label}: killing pid ${child.pid}`);
    killed = true;
    await stopProcess(child);
  });
  expect.soft(killed, `${label} didn't close within ${TEARDOWN_STEP_MS / 1000} s and was killed (see its main.log)`).toBe(false);
}

const failed = (testInfo: TestInfo) => testInfo.status !== testInfo.expectedStatus;

/** Bytes under `path` (files only; links are not followed). */
function treeBytes(path: string): number {
  let total = 0;
  for (const entry of readdirSync(path, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    try {
      total += statSync(join(entry.parentPath, entry.name)).size;
    } catch {
      // Gone meanwhile.
    }
  }
  return total;
}

/**
 * Remove a scratch tree; retries cover an app that was still flushing when it exited.
 * With `KEEP_USERDATA_ON_FAILURE=1`, a failed test's tree (user data, vaults) is kept and its path
 * and size printed: on tmpfs it holds memory until someone removes it (#dnxgv4cb).
 */
export function removeScratch(path: string, testInfo?: TestInfo): void {
  if (testInfo && failed(testInfo) && process.env.KEEP_USERDATA_ON_FAILURE === "1") {
    const mb = existsSync(path) ? (treeBytes(path) / 1024 / 1024).toFixed(1) : "0";
    console.log(`KEEP_USERDATA_ON_FAILURE: kept ${path} (${mb} MB) for "${testInfo.title}"`);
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
