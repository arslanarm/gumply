/**
 * Browser build only: the first-visit choice before the app mounts, then the
 * app with the browser notices. Desktop and the server-backed app render their
 * children untouched.
 */
import { useEffect, useState, type ReactNode } from "react";
import { workerTransportEnabled } from "../api/worker-transport.js";
import { browserStarted, ensurePersistenceResult } from "../lib/browser-start.js";
import { BrowserFirstRun } from "./BrowserFirstRun.js";
import { BrowserNotices } from "./BrowserNotices.js";

/** E2E/dev boots pass `engine-*` parameters; they skip the first-visit screen. */
function isEngineBoot(): boolean {
  if (typeof location === "undefined") return false;
  return ["engine-seed", "engine-vault", "engine-fixture", "engine-test-api", "engine-index", "engine-opfs"].some((key) =>
    new URLSearchParams(location.search).has(key),
  );
}

export function BrowserRoot({ children }: { children: ReactNode }) {
  const browser = workerTransportEnabled();
  const [started, setStarted] = useState(() => !browser || browserStarted() || isEngineBoot());
  // A tab closed during the first-visit permission prompt never stored a result;
  // ask again on the next boot.
  useEffect(() => {
    if (browser && started) void ensurePersistenceResult();
  }, [browser, started]);
  if (!browser) return <>{children}</>;
  // Reload after the choice: the Worker is created lazily and reads the chosen
  // demo/empty mode then (any Worker created before the first render is new).
  if (!started) return <BrowserFirstRun onDone={() => location.reload()} />;
  return (
    <>
      <BrowserNotices />
      {children}
    </>
  );
}
