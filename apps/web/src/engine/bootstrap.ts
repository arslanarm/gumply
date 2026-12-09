/**
 * Boot the unmodified Gumply engine (the Hono app + `VaultStore`) over a browser
 * storage backend. The Worker entry (`entry.ts`) and the parity harness
 * (`dev/shim-harness.ts`) share this.
 */

import { createBrowserApp } from "../../../server/src/browser-app.js";
import { VaultStore } from "../../../server/src/vault-store.js";
import type { VaultStorageBackend } from "./storage/backend.js";
import { fixtureFiles, realisticFixtureFiles, type FixtureKind } from "./storage/fixtures.js";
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
  useBackend(options.backend);
  await options.backend.init();
  const loaded = await loadFromBackend();
  const afterLoad = performance.now();

  let seeded = false;
  if (loaded === 0 && (options.seedNotes ?? 0) > 0) {
    const generator = options.fixture === "realistic" ? realisticFixtureFiles : fixtureFiles;
    seedFiles(generator(options.seedNotes!));
    await persistAll();
    seeded = true;
  }
  const afterSeed = performance.now();

  const store = new VaultStore(ROOT, {
    instanceId: options.instanceId ?? `browser-${options.backend.kind}-0001`,
    // B2: the browser engine builds search/mention text on demand instead of
    // warming every page at boot, so a 10k vault's index stays off the heap.
    // `lazyIndex: false` is the measurement's eager control.
    lazyIndex: options.lazyIndex !== false,
  });
  await store.init();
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
