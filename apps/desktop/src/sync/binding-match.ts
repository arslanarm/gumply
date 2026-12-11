/**
 * Match a vault folder to its sync binding robustly. The saved `localFolder` is compared
 * exactly first; otherwise both sides are resolved (and realpath'd when it exists), so a
 * trailing slash or a symlinked/mounted path still finds the binding. Case is folded on
 * Windows and macOS. A moved folder cannot be identified without a stable vault id, so this
 * does not guess.
 */
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

export interface BindingFolder {
  localFolder: string;
}

export interface MatchDeps {
  platform?: NodeJS.Platform;
  realpath?: (path: string) => Promise<string>;
}

function foldCase(path: string, platform: NodeJS.Platform): string {
  return platform === "win32" || platform === "darwin" ? path.toLowerCase() : path;
}

async function canonical(path: string, deps: MatchDeps): Promise<string> {
  const resolved = resolve(path);
  const real = await (deps.realpath ?? realpath)(resolved).catch(() => null);
  return foldCase(real ?? resolved, deps.platform ?? process.platform);
}

function key(path: string, deps: MatchDeps): string {
  return foldCase(resolve(path), deps.platform ?? process.platform);
}

export async function findBindingFor<T extends BindingFolder>(
  bindings: readonly T[],
  root: string | null | undefined,
  deps: MatchDeps = {},
): Promise<T | undefined> {
  if (!root) return undefined;
  const exact = bindings.find((binding) => binding.localFolder === root);
  if (exact) return exact;
  const rootKey = key(root, deps);
  const fast = bindings.find((binding) => key(binding.localFolder, deps) === rootKey);
  if (fast) return fast;
  const canonicalRoot = await canonical(root, deps);
  for (const binding of bindings) {
    if ((await canonical(binding.localFolder, deps)) === canonicalRoot) return binding;
  }
  return undefined;
}
