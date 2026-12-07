/**
 * The local HTTPS sites for the web-embed security tests (spec/web-embeds §4).
 *
 * No test touches the internet. These hosts are mapped to loopback in the
 * test Electron through `--host-resolver-rules="MAP *.gumply.test 127.0.0.1"`,
 * so `webEmbedUrl` runs for real. The certificate is self-signed and trusted
 * only under the test's own `ignore-certificate-errors` switch.
 */
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cert = readFileSync(join(here, "web-embed-cert.pem"));
const key = readFileSync(join(here, "web-embed-key.pem"));

export interface WebEmbedFixtures {
  port: number;
  /** How many requests any fixture host answered (the "switch off" test uses it). */
  requests: number;
  close(): Promise<void>;
}

const OK_PAGE = `<!doctype html><html><body>
<h1>ok.gumply.test</h1>
<button id="attack-fetch">fetch</button>
<button id="attack-post">post</button>
<button id="attack-parent">parent</button>
<button id="popup-files">popup files</button>
<button id="popup-page">popup page</button>
<button id="top-nav">top nav</button>
<a id="download" href="#">download</a>
<a id="blank" href="https://example.com/" target="_blank">blank</a>
<pre id="result"></pre>
<script>
const result = document.getElementById("result");
const qs = new URLSearchParams(location.search);
const app = qs.get("app") || "";
const port = qs.get("port") || location.port;
document.getElementById("attack-fetch").onclick = async () => {
  try { const r = await fetch(app + "/api/pages"); result.textContent = "read " + (await r.text()).length; }
  catch (e) { result.textContent = "fetch blocked: " + e.name; }
};
document.getElementById("attack-post").onclick = async () => {
  try { await fetch(app + "/api/pages", { method: "POST", body: "{}" }); result.textContent = "post ok"; }
  catch (e) { result.textContent = "post blocked: " + e.name; }
};
document.getElementById("attack-parent").onclick = () => {
  try { result.textContent = "parent " + parent.document.title; } catch (e) { result.textContent = "parent blocked: " + e.name; }
};
document.getElementById("popup-files").onclick = () => { window.open(app + "/api/files/attachments/x.pdf"); };
document.getElementById("popup-page").onclick = () => { window.open(app + "/#/Page"); };
document.getElementById("top-nav").onclick = () => { top.location = "https://ok.gumply.test:" + port + "/"; };
document.getElementById("download").href = "https://dl.gumply.test:" + port + "/";
</script>
</body></html>`;

const INPUT_PAGE = `<!doctype html><html><body>
<input id="field" value="type here">
<script>document.getElementById("field").focus();</script>
</body></html>`;

/** #vwvxk35x: a framed site asking to read the clipboard; the result goes in #result. */
const CLIPBOARD_PAGE = `<!doctype html><html><body>
<button id="read">read clipboard</button>
<pre id="result">pending</pre>
<script>
document.getElementById("read").onclick = async () => {
  const result = document.getElementById("result");
  try { result.textContent = "read:" + (await navigator.clipboard.readText()); }
  catch (e) { result.textContent = "denied:" + e.name; }
};
</script>
</body></html>`;

function send(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...headers });
  res.end(body);
}

/**
 * Start the fixture sites on `port` (0 picks a free one). `GUMPLY_WEB_EMBED_PORT`
 * sets it in the desktop tests; never a shared port.
 */
export async function startWebEmbedFixtures(port = Number(process.env.GUMPLY_WEB_EMBED_PORT ?? 0)): Promise<WebEmbedFixtures> {
  let requests = 0;
  const sockets = new Set<{ destroy(): void }>();

  const handler = (req: import("node:http").IncomingMessage, res: ServerResponse): void => {
    requests += 1;
    const host = (req.headers.host ?? "").split(":")[0]!.toLowerCase();
    const url = new URL(req.url ?? "/", `https://${host}`);
    const path = url.pathname;
    // Every test host is on the same random port; child URLs and redirects must carry it.
    const port = req.socket.localPort!;

    if (host === "slow.gumply.test") return; // never answers; the test times out the frame
    if (host === "dl.gumply.test") {
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": 'attachment; filename="evil.bin"',
      });
      res.end("payload");
      return;
    }
    if (host === "xfo.gumply.test") {
      send(res, 200, "<p>xfo</p>", { "X-Frame-Options": "DENY" });
      return;
    }
    if (host === "fa.gumply.test") {
      send(res, 200, "<p>fa</p>", { "Content-Security-Policy": "frame-ancestors 'none'" });
      return;
    }
    if (host === "redir.gumply.test") {
      res.writeHead(302, { Location: `https://www.redir.gumply.test:${port}/` });
      res.end();
      return;
    }
    if (host === "www.redir.gumply.test") {
      send(res, 200, "<p>landed after redirect</p>", { "X-Frame-Options": "DENY" });
      return;
    }
    if (host === "input.gumply.test") {
      send(res, 200, INPUT_PAGE);
      return;
    }

    // ok.gumply.test
    if (path === "/clipboard") {
      send(res, 200, CLIPBOARD_PAGE);
      return;
    }
    if (path === "/redirect-ok") {
      res.writeHead(302, { Location: `https://ok.gumply.test:${port}/landed` });
      res.end();
      return;
    }
    if (path === "/landed") {
      send(res, 200, "<p id=landed>landed</p>");
      return;
    }
    if (path === "/nested-xfo") {
      send(res, 200, `<iframe src="https://xfo.gumply.test:${port}/"></iframe>`);
      return;
    }
    if (path === "/nested-srcdoc") {
      send(res, 200, '<iframe srcdoc="<p id=child>srcdoc ok</p><input id=srcdoc-field value=x>"></iframe>');
      return;
    }
    if (path === "/nested-app") {
      const app = url.searchParams.get("app") ?? "";
      send(res, 200, `<iframe src="${app.replace(/"/g, "&quot;")}"></iframe>`);
      return;
    }
    if (path === "/nested-popup") {
      const app = url.searchParams.get("app") ?? "";
      const inner = `https://ok.gumply.test:${port}/?app=${encodeURIComponent(app)}&port=${port}`;
      send(res, 200, `<iframe src="${inner.replace(/"/g, "&quot;")}"></iframe>`);
      return;
    }
    if (path === "/probe") {
      send(res, 200, probePage(port));
      return;
    }
    if (path === "/input-embed") {
      send(
        res,
        200,
        `<iframe name="gumply-embed-9" src="https://input.gumply.test:${port}/" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>`,
      );
      return;
    }
    send(res, 200, OK_PAGE);
  };

  const server: Server = createServer({ cert, key }, handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const actual = (server.address() as import("node:net").AddressInfo).port;

  return {
    port: actual,
    get requests() {
      return requests;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** The page the probes load: one healthy embed, one XFO, one frame-ancestors site. */
const probePage = (port: number) => `<!doctype html><html><body>
<iframe name="gumply-embed-1" src="https://ok.gumply.test:${port}/" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>
<iframe name="gumply-embed-2" src="https://xfo.gumply.test:${port}/" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>
<iframe name="gumply-embed-3" src="https://fa.gumply.test:${port}/" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>
<iframe name="gumply-embed-4" src="https://redir.gumply.test:${port}/" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>
</body></html>`;

/** The probe page's URL on the fixture server. */
export const PROBE_PATH = "/probe";
