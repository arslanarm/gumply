/**
 * Node entry for the parity check: boot the shim engine (the real Hono app +
 * `VaultStore` over the browser fs shims) on an in-memory backend, seed the
 * same invented vault, run the shared scenario, print JSON.
 *
 * Built by `node apps/web/scripts/build-engine-worker.mjs --smoke`.
 */

import { bootEngine } from "../bootstrap.js";
import { MemoryBackend } from "../storage/memory-backend.js";
import { runScenario } from "./scenario.js";

async function main(): Promise<void> {
  const seedNotes = Number(process.argv[2] ?? 200);
  const engine = await bootEngine({ backend: new MemoryBackend(), seedNotes, instanceId: "parity-shim-0001" });
  const result = await runScenario(engine.app);
  // B1: a PUT's response must come after the bytes reached the backend. The
  // scenario edits Page 1, so its marker must be in the persisted store.
  const files = await engine.backend.loadAll();
  const page = files.find((entry) => entry.path === "/vault/Page 1.md");
  const persistedEdit = page ? new TextDecoder().decode(page.file.data).includes("PARITY-MARKER") : false;
  process.stdout.write(JSON.stringify({ ...result, persistedEdit }));
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
