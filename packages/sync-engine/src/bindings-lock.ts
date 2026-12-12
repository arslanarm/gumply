/**
 * One writer at a time for `vaults.json` (#a5zrq658). Every change to it reads the
 * file, changes it and writes it back; two at once would lose one of them. The
 * queue is per sync folder, within one running app: the desktop and the browser app
 * each make every sync and settings call for a folder from one place.
 */
const queues = new Map<string, Promise<unknown>>();

export function withBindings<T>(syncDir: string, task: () => Promise<T>): Promise<T> {
  const before = queues.get(syncDir) ?? Promise.resolve();
  const run = before.then(task, task);
  const settled = run.then(() => undefined, () => undefined);
  queues.set(syncDir, settled);
  void settled.then(() => {
    if (queues.get(syncDir) === settled) queues.delete(syncDir);
  });
  return run;
}
