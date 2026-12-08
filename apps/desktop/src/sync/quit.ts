/** W3: a hung sync round must not stop the app from quitting. */
export async function closeWithBound(close: () => Promise<void>, log: (code: string) => void, ms = 5000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    close().catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log(`sync-host: close timed out after ${ms} ms`);
        resolve();
      }, ms);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/** W3: a cancelled quit must leave sync running; only a real quit closes it. */
export async function closeAfterSettle(
  settle: () => Promise<string>,
  close: () => Promise<void>,
  log: (code: string) => void,
  ms = 5000,
): Promise<string> {
  const outcome = await settle();
  if (outcome === "cancel") return outcome;
  await closeWithBound(close, log, ms);
  return outcome;
}
