/**
 * Shared desktop-e2e teardown. An app killed during a hang test can still be
 * writing in user-data as the test ends, so wait for the child to exit before
 * removing the scratch folder, and retry the removal under load.
 */
import { once } from "node:events";
import { rmSync } from "node:fs";
import type { ChildProcess } from "node:child_process";

/** Kill if needed, then wait for exit (bounded; a process that ignores SIGKILL is not ours to fix). */
export async function stopProcess(child: ChildProcess, timeoutMs = 10_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await Promise.race([
    once(child, "exit").then(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

/** Remove a scratch tree; retries cover an app that was still flushing when it exited. */
export function removeScratch(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
