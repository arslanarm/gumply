import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startGumplyServer, type RunningServer } from "../src/start";
import { scratchDir } from "../../../test-support/scratch-dir";

/**
 * #vv29m9eh: a new vault's first page list waits for the demo seed, and on a busy shared disk its
 * fsyncs made that list take seconds. The seed's time goes to the app's log as a code (no paths,
 * no titles), so a slow first list says whether the seed held it up.
 */
const open: RunningServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const server of open.splice(0)) await server.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function start(seed: (vault: string) => Promise<void> = async () => undefined) {
  const dir = await scratchDir("gumply-demo-seed-event-");
  dirs.push(dir);
  const vault = join(dir, "vault");
  await mkdir(vault);
  await seed(vault);
  const events: string[] = [];
  const server = await startGumplyServer({ vaultPath: vault, port: 0, watch: false, log: () => undefined, logEvent: (code) => events.push(code) });
  open.push(server);
  const list = () => fetch(`${server.url}/api/pages`, { headers: { "accept-language": "en" } });
  return { events, list };
}

describe("the demo seed's time is logged as a code (#vv29m9eh)", () => {
  it("the first list of a new vault logs `demo-seed <ms> ms` once", async () => {
    const { events, list } = await start();
    expect((await list()).status).toBe(200);
    await list();
    const seeds = events.filter((code) => code.startsWith("demo-seed"));
    expect(seeds).toHaveLength(1);
    expect(seeds[0]).toMatch(/^demo-seed \d+ ms$/);
  });

  it("a vault that isn't seeded logs no demo-seed", async () => {
    const { events, list } = await start((vault) => writeFile(join(vault, "Mine.md"), "My note.\n"));
    expect((await list()).status).toBe(200);
    expect(events.filter((code) => code.startsWith("demo-seed"))).toEqual([]);
  });
});
