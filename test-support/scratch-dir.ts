import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Where tests that write many files put their folders: tmpfs (`/dev/shm`) when
 * the machine has it, else the system temp folder.
 *
 * #v8vg5fbc: under a loaded run, other processes' fsyncs on the shared disk
 * made each of ours wait (median ×19), and tests that build hundreds of files
 * or save through `writeAtomic` (two fsyncs a save since #q528r8s4) timed out.
 * On tmpfs the product code and its fsyncs run unchanged; they just don't queue
 * behind the disk. A test that is about the disk itself shouldn't use this.
 */
export const scratchRoot = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();

/** A new empty folder under {@link scratchRoot}; the caller removes it. */
export function scratchDir(prefix: string): Promise<string> {
  return mkdtemp(join(scratchRoot, prefix));
}
