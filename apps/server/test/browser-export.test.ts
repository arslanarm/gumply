import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { browserExportRoutes } from "../src/browser-export.js";

/** B5: the browser export's file route stays inside the vault. */

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function vault(): Promise<{ root: string; outside: string }> {
  const root = await mkdtemp(join(tmpdir(), "gumply-export-root-"));
  const outsideDir = await mkdtemp(join(tmpdir(), "gumply-export-outside-"));
  dirs.push(root, outsideDir);
  await writeFile(join(root, "Note.md"), "# Note\n");
  const outside = join(outsideDir, "secret.txt");
  await writeFile(outside, "secret");
  await symlink(outside, join(root, "escape"));
  return { root, outside };
}

describe("browser export file route", () => {
  it("serves a file in the vault byte for byte", async () => {
    const { root } = await vault();
    const response = await browserExportRoutes(root).request("/export/file?path=Note.md");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("# Note\n");
  });

  it("lists the vault tree for the manifest", async () => {
    const { root } = await vault();
    const response = await browserExportRoutes(root).request("/export/manifest");
    const body = (await response.json()) as { files: Array<{ path: string }> };
    expect(body.files.map((file) => file.path)).toContain("Note.md");
  });

  it("refuses .., absolute paths and symlinks that leave the vault", async () => {
    const { root, outside } = await vault();
    const routes = browserExportRoutes(root);
    expect((await routes.request("/export/file?path=../outside.txt")).status).toBe(400);
    expect((await routes.request(`/export/file?path=${encodeURIComponent(outside)}`)).status).toBe(400);
    expect((await routes.request("/export/file?path=escape")).status).toBe(400);
    expect((await routes.request("/export/file?path=missing.md")).status).toBe(404);
  });
});
