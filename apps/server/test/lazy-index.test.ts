import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VaultStore } from "../src/vault-store";

/**
 * B2: the browser engine's lazy index must give exactly the eager index's
 * results (search, backlinks, graph, mentions) while keeping no per-page
 * derived text on the heap. Desktop/server keep the default eager warm-up.
 */

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const PAGES = 120;

async function makeVault(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gumply-lazy-"));
  dirs.push(dir);
  for (let index = 1; index <= PAGES; index += 1) {
    const next = (index % PAGES) + 1;
    const body = [
      `# Page ${index}`,
      "",
      `Alpha beta gamma. Page ${index} is mentioned by the previous note.`,
      index % 3 === 0 ? "This one says Page 1 in plain text." : "",
      index === 2 ? "Café-Résumé is cited here." : "",
      `Related: [[Page ${next}]]`,
      "",
      "#seed",
      "",
    ]
      .filter((line) => line !== "")
      .join("\n");
    const frontmatter = index % 5 === 0 ? `---\nstatus: open\naliases: [Alias ${index}]\n---\n` : "";
    await writeFile(join(dir, `Page ${index}.md`), frontmatter + body);
  }
  await writeFile(join(dir, "Café-Résumé.md"), "# Café-Résumé\n\nA summary of the trip.\n");
  return dir;
}

async function open(dir: string, lazyIndex: boolean): Promise<VaultStore> {
  const store = new VaultStore(dir, { lazyIndex });
  await store.init({ background: true });
  await store.whenIndexed();
  await store.warmed;
  return store;
}

interface Snapshot {
  search: unknown;
  backlinks: unknown;
  graph: unknown;
  mentions: unknown;
  mentionsAccent: unknown;
}

async function snapshot(store: VaultStore): Promise<Snapshot> {
  return {
    search: store.searchPage("Alpha", { limit: 200 }).items.map((item) => ({ id: item.page.id, score: item.score, snippet: item.snippet })),
    backlinks: store.backlinks("Page 1"),
    graph: store.graph(),
    mentions: await store.mentions("Page 1"),
    mentionsAccent: await store.mentions("Café-Résumé"),
  };
}

describe("B2: lazy index parity", () => {
  it("gives the eager index's search, backlinks, graph and mentions", async () => {
    const dir = await makeVault();
    const eager = await open(dir, false);
    const lazy = await open(dir, true);
    expect(await snapshot(lazy)).toEqual(await snapshot(eager));
  });

  it("keeps no per-page search text or mention postings on the heap", async () => {
    const dir = await makeVault();
    const lazy = await open(dir, true);
    const internals = lazy as unknown as {
      searchTexts: Map<string, unknown>;
      mentionPostings: Map<string, unknown>;
      mentionWordsByPage: Map<string, unknown>;
    };
    expect(internals.searchTexts.size).toBe(0);
    expect(internals.mentionPostings.size).toBe(0);
    expect(internals.mentionWordsByPage.size).toBe(0);

    // A search over every page still caches none of them.
    lazy.searchPage("Alpha", { limit: 200 });
    expect(internals.searchTexts.size).toBe(0);

    // Mentions scan on demand, leaving no inverted index behind.
    await lazy.mentions("Page 1");
    expect(internals.mentionPostings.size).toBe(0);
    expect(internals.mentionWordsByPage.size).toBe(0);
  });

  it("builds properties on demand from the scan's YAML, not a file read per page", async () => {
    const dir = await makeVault();
    const lazy = await open(dir, true);
    const internals = lazy as unknown as { propertyFileReads: number };
    internals.propertyFileReads = 0;
    const properties = await lazy.pageProperties("Page 5");
    expect(properties.find((property) => property.key === "status")).toMatchObject({ value: "open" });
    expect(internals.propertyFileReads).toBe(0);
  });

  it("still warms everything in the default (eager) mode", async () => {
    const dir = await makeVault();
    const eager = await open(dir, false);
    const internals = eager as unknown as { searchTexts: Map<string, unknown>; mentionPostings: Map<string, unknown> };
    expect(internals.searchTexts.size).toBe(PAGES + 1); // the pages plus Café-Résumé
    expect(internals.mentionPostings.size).toBeGreaterThan(0);
  });
});
