/**
 * The desktop window's launch arguments (read by preload-desktop.ts).
 *
 * - `--gumply-sync-bridge`: the sync bridge, when sync is configured.
 * - `--gumply-e2e-seams` (#5tuxvscu): the renderer's e2e-only seams (`window.gumplyE2eSeams`), only
 *   in an unpackaged build started in the e2e mode (`GUMPLY_SYNC_DEV=1`, as the main process's
 *   own seams are). A packaged build never passes it, whatever its environment says.
 */
export const E2E_SEAMS_ARG = "--gumply-e2e-seams";

export function windowArguments(options: { syncEnabled: boolean; isDev: boolean; env: NodeJS.ProcessEnv }): string[] {
  const args: string[] = [];
  if (options.syncEnabled) args.push("--gumply-sync-bridge");
  if (options.isDev && options.env.GUMPLY_SYNC_DEV === "1") args.push(E2E_SEAMS_ARG);
  return args;
}
