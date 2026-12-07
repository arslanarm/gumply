import { request } from "node:https";
import { afterEach, describe, expect, it } from "vitest";
import { startWebEmbedFixtures, type WebEmbedFixtures } from "../e2e/support/web-embed-fixtures";

let fixtures: WebEmbedFixtures | null = null;

afterEach(async () => {
  await fixtures?.close();
  fixtures = null;
});

function get(port: number, host: string, path = "/"): Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "GET",
        servername: host,
        rejectUnauthorized: false,
        headers: { Host: host },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("web-embed HTTPS fixtures (§4)", () => {
  it("serves the sites the desktop security tests need, with their headers", async () => {
    fixtures = await startWebEmbedFixtures(0);
    const { port } = fixtures;

    const ok = await get(port, "ok.gumply.test");
    expect(ok.status).toBe(200);
    expect(ok.body).toContain("ok.gumply.test");
    expect((await get(port, "ok.gumply.test", "/probe")).body).toContain(`src="https://xfo.gumply.test:${port}/"`);

    expect((await get(port, "xfo.gumply.test")).headers["x-frame-options"]).toBe("DENY");
    expect((await get(port, "fa.gumply.test")).headers["content-security-policy"]).toContain("frame-ancestors 'none'");

    const redir = await get(port, "redir.gumply.test");
    expect(redir.status).toBe(302);
    expect(redir.headers.location).toBe(`https://www.redir.gumply.test:${port}/`);
    expect((await get(port, "www.redir.gumply.test")).headers["x-frame-options"]).toBe("DENY");

    const nestedXfo = await get(port, "ok.gumply.test", "/nested-xfo");
    expect(nestedXfo.body).toContain(`src="https://xfo.gumply.test:${port}/"`);
    const srcDoc = await get(port, "ok.gumply.test", "/nested-srcdoc");
    expect(srcDoc.body).toContain("srcdoc=");
    const nestedApp = await get(port, "ok.gumply.test", "/nested-app?app=https%3A%2F%2Fapp.example%2F");
    expect(nestedApp.body).toContain('src="https://app.example/"');

    const redirectOk = await get(port, "ok.gumply.test", "/redirect-ok");
    expect(redirectOk.status).toBe(302);
    expect(redirectOk.headers.location).toBe(`https://ok.gumply.test:${port}/landed`);
    expect((await get(port, "ok.gumply.test", "/landed")).body).toContain("landed");

    const download = await get(port, "dl.gumply.test");
    expect(download.headers["content-disposition"]).toContain("attachment");

    expect(fixtures.requests).toBeGreaterThan(10);
  });
});
