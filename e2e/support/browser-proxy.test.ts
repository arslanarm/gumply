import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Safety (#e4kyy99e): no e2e config may default to the owner's app port 8787. */

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");

describe("e2e ports and the browser proxy", () => {
  it("env.ts defaults to non-owner ports (8977/5477), never 8787", () => {
    const source = read("./env.ts");
    expect(source).toContain("GUMPLY_PORT ?? 8977");
    expect(source).toContain("GUMPLY_WEB_PORT ?? 5477");
    expect(source).not.toMatch(/GUMPLY_PORT\s*\?\?\s*8787/);
    expect(source).not.toMatch(/8787/);
  });

  it("the browser e2e config runs the app in Worker mode (proxy disabled)", () => {
    const config = read("../playwright.browser.config.ts");
    expect(config).toContain("VITE_GUMPLY_WORKER=1");
    expect(config).not.toMatch(/\?\?\s*8787|PORT\s*[:=]\s*['"]?8787/);
  });

  it("the normal e2e config takes its ports from env.ts", () => {
    const config = read("../playwright.config.ts");
    expect(config).toContain("API_PORT");
    expect(config).toContain("WEB_PORT");
    expect(config).not.toMatch(/\?\?\s*8787|PORT\s*[:=]\s*['"]?8787/);
  });
});
