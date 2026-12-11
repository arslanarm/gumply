/**
 * Match a vault folder to its sync binding robustly. The saved `localFolder` is compared
 * exactly first, then resolved, then by real path, so a trailing slash or a symlinked/mounted
 * path still finds the binding. On Windows and macOS another spelling in upper or lower case is
 * accepted too, but only if the disk says it is the same folder: both systems can also have
 * `Vault` and `vault` side by side, and syncing one as the other would upload it and delete
 * the other's pages. A moved folder cannot be identified without a stable vault id, so this
 * does not guess.
 */
import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";

export interface BindingFolder {
  localFolder: string;
}

export interface MatchDeps {
  platform?: NodeJS.Platform;
  realpath?: (path: string) => Promise<string>;
  stat?: (path: string) => Promise<{ dev: bigint; ino: bigint }>;
}

async function sameFolder(a: string, b: string, deps: MatchDeps): Promise<boolean> {
  const facts = deps.stat ?? ((path: string) => stat(path, { bigint: true }));
  try {
    const [one, other] = await Promise.all([facts(a), facts(b)]);
    // Some network and FAT drives report no id (0): then it can't be told, so it isn't the same.
    return one.ino !== 0n && one.dev === other.dev && one.ino === other.ino;
  } catch {
    return false;
  }
}

export async function findBindingFor<T extends BindingFolder>(
  bindings: readonly T[],
  root: string | null | undefined,
  deps: MatchDeps = {},
): Promise<T | undefined> {
  if (!root) return undefined;
  const exact = bindings.find((binding) => binding.localFolder === root);
  if (exact) return exact;
  const resolved = resolve(root);
  const plain = bindings.find((binding) => resolve(binding.localFolder) === resolved);
  if (plain) return plain;
  const real = async (path: string) => {
    const target = resolve(path);
    return (await (deps.realpath ?? realpath)(target).catch(() => null)) ?? target;
  };
  const realRoot = await real(root);
  const rows = await Promise.all(bindings.map(async (binding) => ({ binding, path: await real(binding.localFolder) })));
  const same = rows.find((row) => row.path === realRoot);
  if (same) return same.binding;
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32" && platform !== "darwin") return undefined;
  for (const row of rows) {
    if (row.path.toLowerCase() === realRoot.toLowerCase() && (await sameFolder(row.path, realRoot, deps))) return row.binding;
  }
  return undefined;
}
