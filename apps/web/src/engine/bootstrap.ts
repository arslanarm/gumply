/**
 * Boot the unmodified Gumply engine (the Hono app + `VaultStore`) over a browser
 * storage backend. The Worker entry (`entry.ts`) and the parity harness
 * (`dev/shim-harness.ts`) share this.
 */

import { createBrowserApp } from "../../../server/src/browser-app.js";
import { setAtomicWriter } from "../../../server/src/temp-files.js";
import { VaultStore } from "../../../server/src/vault-store.js";
import { browserAtomicWriter } from "./atomic-writer.js";
import type { VaultStorageBackend } from "./storage/backend.js";
import { cspFixtureFiles, fixtureFiles, largeFixtureFiles, mediaFixtureFiles, realisticFixtureFiles, type FixtureKind } from "./storage/fixtures.js";
import { backendKind, fileCount, loadFromBackend, persistAll, seedFiles, useBackend } from "./storage/memfs.js";
import { ROOT } from "./storage/paths.js";

export interface BootOptions {
  backend: VaultStorageBackend;
  /** Seed this many invented pages when the vault is empty (tests and the demo). */
  seedNotes?: number;
  /** Which invented shape to seed: `small` (B1 parity) or `realistic` (B2). */
  fixture?: FixtureKind;
  /** B2: false forces the eager index (the measurement compares both). */
  lazyIndex?: boolean;
  /** B4: arm the first-run demo seed when the user chose the demo vault. */
  demo?: boolean;
  /** A stable id for the store's History/instance identity. */
  instanceId?: string;
}

export interface EngineHandle {
  app: { fetch: (request: Request) => Response | Promise<Response> };
  store: VaultStore;
  /** The persistence backend, exposed so tests can check what reached it. */
  backend: VaultStorageBackend;
  backendKind: string;
  files: number;
  timings: Record<string, number>;
}

export async function bootEngine(options: BootOptions): Promise<EngineHandle> {
  const started = performance.now();
  // #q528r8s4: the server's whole-file replaces go through memfs's own steps here.
  setAtomicWriter(browserAtomicWriter);
  useBackend(options.backend);
  await options.backend.init();
  const loaded = await loadFromBackend();
  const afterLoad = performance.now();

  let seeded = false;
  if (loaded === 0 && (options.seedNotes ?? 0) > 0) {
    const generator =
      options.fixture === "realistic"
        ? realisticFixtureFiles
        : options.fixture === "media"
          ? mediaFixtureFiles
          : options.fixture === "large"
            ? largeFixtureFiles
            : options.fixture === "csp"
              ? cspFixtureFiles
              : fixtureFiles;
    seedFiles(generator(options.seedNotes!));
    await persistAll();
    seeded = true;
  }
  const afterSeed = performance.now();

  const store = new VaultStore(ROOT, {
    instanceId: options.instanceId ?? `browser-${options.backend.kind}-0001`,
    // B2 ruling: the browser default is the eager index (fast; ~220 MB on a
    // realistic 10k vault, under the 400 MB budget). Lazy is kept as tested,
    // opt-in code (`?engine-index=lazy`) for a future memory-bound follow-up.
    lazyIndex: options.lazyIndex === true,
  });
  // B4: "Try the demo vault" arms the existing demo seed for the first list.
  if (options.demo) store.armDemo(() => undefined);
  // Background init, as the desktop/server start: answer before the link index
  // and warm-up finish, then warm search/mention caches in short slices so the
  // first search after opening is not the slow one.
  await store.init({ background: true });
  const afterIndex = performance.now();

  const app = createBrowserApp({ store });
  const afterApp = performance.now();

  return {
    app,
    store,
    backend: options.backend,
    backendKind: backendKind() ?? options.backend.kind,
    files: fileCount(),
    timings: {
      loadMs: Math.round(afterLoad - started),
      seedMs: Math.round(afterSeed - afterLoad),
      indexMs: Math.round(afterIndex - afterSeed),
      appMs: Math.round(afterApp - afterIndex),
      totalMs: Math.round(afterApp - started),
      notes: fileCount(),
      seeded: seeded ? 1 : 0,
    },
  };
}
