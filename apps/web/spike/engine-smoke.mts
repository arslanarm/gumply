// Smoke-check the spike's engine without a browser: the real Hono app and
// VaultStore over the in-memory fs, driven by app.fetch. Run with:
//
//   node apps/web/scripts/build-spike-worker.mjs --smoke
//   node /tmp/gumply-spike-smoke.cjs [notes]

import { createApp } from "../../server/src/app.js";
import { VaultStore } from "../../server/src/vault-store.js";
import { fixtureFiles } from "./engine/fixtures.js";
import { fileCount, ROOT, seedFiles } from "./engine/memfs.js";

async function main(): Promise<void> {
  const notes = Number(process.argv[2] ?? 1000);
  seedFiles(fixtureFiles(notes));

  const started = performance.now();
  const store = new VaultStore(ROOT, { instanceId: "spike-smoke-0001" });
  await store.init();
  const indexMs = Math.round(performance.now() - started);
  const app = createApp({ vaultPath: ROOT, store, security: { webPorts: [5173] } });

  async function call(path: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
    const response = await app.fetch(new Request(`http://localhost/api${path}`, init));
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  const id = encodeURIComponent("Page 1");
  const list = (await call("/pages")) as { status: number; body: Array<{ id: string }> };
  const before = (await call(`/pages/${id}`)) as { body: { content: string; updated: string } };
  const marker = `SMOKE-${Date.now()}`;
  const saved = await call(`/pages/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: `${before.body.content}\n\n${marker}`, expectedUpdated: before.body.updated, writer: "smoke" }),
  });
  const after = (await call(`/pages/${id}`)) as { body: { content: string } };
  const search = (await call("/search?q=Page%2042&limit=20")) as { body: unknown[] };
  const backlinks = (await call(`/pages/${id}/backlinks`)) as { body: unknown[] };
  const graphStart = performance.now();
  const graph = (await call("/graph")) as { body: { nodes: unknown[]; links: unknown[] } };
  const graphMs = Math.round(performance.now() - graphStart);

  const summary = {
    notes,
    files: fileCount(),
    pages: list.body.length,
    indexMs,
    saveStatus: saved.status,
    editPersisted: after.body.content.includes(marker),
    searchHits: search.body.length,
    backlinks: backlinks.body.length,
    graph: { nodes: graph.body.nodes.length, links: graph.body.links.length, ms: graphMs },
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.editPersisted && summary.saveStatus === 200 ? 0 : 1);
}

void main();
