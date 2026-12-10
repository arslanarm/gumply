/**
 * A fixed sequence of API calls that exercises what B1-2 asks to be at parity
 * with the Node engine: search, backlinks, the graph, an edit with History, a
 * rename that rewrites links, and Trash.
 *
 * It only needs `app.fetch`, so the same scenario runs against the real
 * server (`apps/web/test/engine-parity.test.ts`) and against the Worker's shim
 * engine (`dev/shim-harness.ts`). Nothing here knows about Node or the browser.
 */

export interface FetchApp {
  fetch: (request: Request) => Response | Promise<Response>;
}

interface CallResult {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

async function call(app: FetchApp, path: string, init?: RequestInit): Promise<CallResult> {
  const response = await app.fetch(new Request(`http://engine.local/api${path}`, init));
  const text = await response.text();
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    if (key.startsWith("x-gumply-")) headers[key] = value;
  });
  return { status: response.status, body: text ? JSON.parse(text) : null, headers };
}

function ids(items: Array<{ page?: { id: string }; id?: string }>): string[] {
  return items.map((item) => (item.page ? item.page.id : item.id!)).sort();
}

export interface ScenarioResult {
  listStatus: number;
  pages: string[];
  search: { ids: string[]; snippets: string[] };
  backlinks: { ids: string[]; snippets: string[] };
  graph: { nodes: string[]; links: string[]; unresolved: number; tags: string[] };
  edit: { status: number; persisted: boolean; historyKeys: string[]; historyCount: number };
  rename: { status: number; hasNew: boolean; hasOld: boolean; rewroteLink: boolean; oldLinkGone: boolean };
  trash: { titles: string[]; children: string[]; count: number };
  /** Shim harness only: the edited page's bytes are in the storage backend. */
  persistedEdit?: boolean;
}

export async function runScenario(app: FetchApp): Promise<ScenarioResult> {
  const list = await call(app, "/pages");
  const pages = ids((list.body as Array<{ id: string }>) ?? []);

  const searchBody = (await call(app, "/search?q=Page%2042&limit=20")).body as Array<{ page: { id: string }; snippet: string }>;
  const backlinkBody = (await call(app, "/pages/Page%201/backlinks")).body as Array<{ page: { id: string }; snippet: string }>;
  const graphBody = (await call(app, "/graph")).body as {
    nodes: Array<{ id: string }>;
    links: Array<{ source: string; target: string }>;
    tags: string[];
    unresolved: Array<{ source: string; targetTitle: string }>;
  };

  const marker = "PARITY-MARKER";
  const page1 = (await call(app, "/pages/Page%201")).body as { content: string };
  const edit = await call(app, "/pages/Page%201", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: `${page1.content}\n\n${marker}`, writer: "parity" }),
  });
  const afterEdit = (await call(app, "/pages/Page%201")).body as { content: string };
  const history = (await call(app, "/history/Page%201")).body as Record<string, unknown>;
  const historyKeys = Object.keys(history).sort();
  const historyEntries = Array.isArray((history as { items?: unknown[] }).items) ? (history as { items: unknown[] }).items.length : 0;

  const rename = await call(app, "/pages/Page%202", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Renamed Two", exact: true, writer: "parity" }),
  });
  const afterRenamePages = ids(((await call(app, "/pages")).body as Array<{ id: string }>) ?? []);
  const page1AfterRename = (await call(app, "/pages/Page%201")).body as { content: string };

  await call(app, "/pages/Page%203", { method: "DELETE" });
  const trashBody = (await call(app, "/trash")).body as Array<{ title: string; children: Array<{ title: string }> }>;

  return {
    listStatus: list.status,
    pages,
    search: {
      ids: (searchBody ?? []).map((item) => item.page.id),
      snippets: (searchBody ?? []).map((item) => item.snippet),
    },
    backlinks: {
      ids: (backlinkBody ?? []).map((item) => item.page.id),
      snippets: (backlinkBody ?? []).map((item) => item.snippet),
    },
    graph: {
      nodes: (graphBody.nodes ?? []).map((node) => node.id).sort(),
      links: (graphBody.links ?? []).map((link) => `${link.source}->${link.target}`).sort(),
      unresolved: (graphBody.unresolved ?? []).length,
      tags: [...(graphBody.tags ?? [])].sort(),
    },
    edit: {
      status: edit.status,
      persisted: afterEdit.content.includes(marker),
      historyKeys,
      historyCount: historyEntries,
    },
    rename: {
      status: rename.status,
      hasNew: afterRenamePages.includes("Renamed Two"),
      hasOld: afterRenamePages.includes("Page 2"),
      rewroteLink: page1AfterRename.content.includes("[[Renamed Two]]"),
      oldLinkGone: !page1AfterRename.content.includes("[[Page 2]]"),
    },
    trash: {
      titles: (trashBody ?? []).map((item) => item.title).sort(),
      children: (trashBody ?? []).flatMap((item) => item.children.map((child) => child.title)).sort(),
      count: (trashBody ?? []).length,
    },
  };
}
