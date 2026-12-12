/** Gumply Sync's own small files in a vault's `.gumply/`, replaced in one step. */
import { randomBytes } from "./platform-crypto.js";
import { mkdir, open } from "./platform-fs.js";
import { renameWithRetry } from "./fs-retry.js";
import { join } from "./platform-path.js";
import { bytesToHex } from "./encoding.js";

export async function writeGumplyFile(root: string, name: string, text: string): Promise<void> {
  const dir = join(root, ".gumply");
  await mkdir(dir, { recursive: true });
  const temp = join(dir, `.~gumply-${bytesToHex(randomBytes(8))}.tmp`);
  const handle = await open(temp, "w");
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await renameWithRetry(temp, join(dir, name));
}
