/**
 * Browser-only export routes (plan/web-app §4, B5): the page reads the vault's
 * raw files to build a streamed zip, byte for byte. Not mounted by the server
 * or desktop app; `createBrowserApp` adds it.
 *
 * - `GET /api/export/manifest` → `{ files: [{ path, size }] }` (vault-relative,
 *   forward slashes, including `.gumply/` and `.trash/`).
 * - `GET /api/export/file?path=…` → the raw bytes of one file.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { Hono } from "hono";

export interface ExportManifestFile {
  path: string;
  size: number;
}

async function listFiles(root: string): Promise<ExportManifestFile[]> {
  const files: ExportManifestFile[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(absolute, path);
      else if (entry.isFile()) {
        try {
          files.push({ path, size: (await stat(absolute)).size });
        } catch {
          // vanished during the walk: skip it
        }
      }
    }
  };
  await walk(root, "");
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function browserExportRoutes(root: string): Hono {
  const api = new Hono();
  const vaultRoot = resolve(root);

  api.get("/export/manifest", async (c) => c.json({ files: await listFiles(vaultRoot) }));

  api.get("/export/file", async (c) => {
    const requested = c.req.query("path") ?? "";
    const absolute = resolve(vaultRoot, requested);
    if (absolute !== vaultRoot && !absolute.startsWith(vaultRoot + sep)) {
      return c.json({ error: "Path escapes the vault" }, 400);
    }
    try {
      const data = await readFile(absolute);
      return c.body(data, 200, {
        "content-type": "application/octet-stream",
        "content-length": String(data.length),
        "cache-control": "no-store",
      });
    } catch {
      return c.json({ error: "Not found" }, 404);
    }
  });

  return api;
}
