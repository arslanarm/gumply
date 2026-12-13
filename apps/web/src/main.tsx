import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { AuthCallback } from "./components/AuthCallback.js";
import { RootErrorBoundary } from "./components/RootErrorBoundary.js";
import { BrowserRoot } from "./components/BrowserRoot.js";
import { initLanguage } from "./i18n/preference.js";
import { setDesktopApp } from "./lib/desktop-app.js";
import { requestRenderCrash } from "./lib/root-error.js";
import { restoreUiState } from "./lib/ui-state";
import { ensureFileServiceWorker, refuseFileServiceWorkerRequests, unregisterFileServiceWorker } from "./api/file-service-worker.js";
import { workerFetch, workerTransportEnabled } from "./api/worker-transport.js";
import { applyPageAppearance } from "./lib/page-appearance";
import { applyLinkColor } from "./lib/link-color";
import "./styles.css";

import { isAuthCallbackPath } from "./lib/routing.js";
import { installBrowserSyncBridge } from "./lib/browser-sync-bridge.js";

// B10b: the browser's Sync UI talks to the Worker, not an Electron preload.
installBrowserSyncBridge();

// #w7jv4dwx: tests prove the Rust smoke module ships and loads in every build
// (web, browser, desktop) through this hook. Its chunk loads only when called.
(window as unknown as { __gumplyWasmSmoke?: () => Promise<unknown> }).__gumplyWasmSmoke = () =>
  import("./wasm/smoke.js").then((module) => module.loadWasmSmoke());

function Root() {
  // B8: the OIDC redirect lands on a real path, not a hash. Keep the app
  // mounted in place after the callback so a shared-computer session (memory
  // only) survives the return from the issuer.
  const [done, setDone] = useState(() => !isAuthCallbackPath());
  if (!done) return <AuthCallback onDone={() => setDone(true)} />;
  return (
    <BrowserRoot>
      <App />
    </BrowserRoot>
  );
}

// Test hook (#e6zd94ma): take `?__gumplyRenderCrash` out of the address bar
// before anything renders, so Reload comes back to a normal app. Development
// builds only (the e2e suite runs the Vite dev server).
if (import.meta.env.DEV) requestRenderCrash();

// Browser build only: serve `<img>`, covers, window.open and fetch(fileUrl())
// from the engine Worker through a Service Worker (B3). The server-backed app
// removes a registration a browser build may have left on this origin.
if (!workerTransportEnabled()) {
  refuseFileServiceWorkerRequests();
  unregisterFileServiceWorker();
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");
const container = root;

// The desktop app's saved preferences go into localStorage before the first
// render (#c7fzzxk8); the browser app has no such route and starts at once.
// The interface language loads next, so no English flashes (#7h5utv23).
void restoreUiState()
  // The desktop app's own preferences answered: the root error screen may
  // offer "Open logs" even if App crashes before its own health check.
  .then(
    (desktop) => setDesktopApp(desktop),
    () => undefined,
  )
  // v0.9 F: the page font and width before the first paint of a page.
  .finally(() => applyPageAppearance())
  // #dssv5666: the "Link colour" setting, before the first paint of a link.
  .finally(() => applyLinkColor())
  .finally(() => initLanguage())
  .finally(() => {
    const mount = () =>
      createRoot(container).render(
        <StrictMode>
          <RootErrorBoundary>
            <Root />
          </RootErrorBoundary>
        </StrictMode>,
      );
    // Browser build: wait briefly for the file SW to control the page, so the
    // first render's images don't go to the network. Never blocks the mount.
    if (workerTransportEnabled()) void ensureFileServiceWorker((url, init) => workerFetch(url, init)).finally(mount);
    else mount();
  });
