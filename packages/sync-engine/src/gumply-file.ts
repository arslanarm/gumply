/** Gumply Sync's own small files in a vault's `.gumply/`, replaced in one step. */
import { atomicWrite } from "./fs-retry.js";
import { join } from "./platform-path.js";

export async function writeGumplyFile(root: string, name: string, text: string): Promise<void> {
  // A file in the person's vault: the usual permissions, not app data's 0o600.
  await atomicWrite(join(root, ".gumply", name), text, { mode: 0o666 });
}
