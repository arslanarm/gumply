import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** B7: the headers shipped with the browser build carry the required policy. */
const headers = readFileSync(new URL("../../apps/web/public/_headers.caddy", import.meta.url), "utf8");

describe("browser build headers", () => {
  it("has the strict CSP and the required security headers", () => {
    expect(headers).toContain("Content-Security-Policy: default-src 'self'");
    expect(headers).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(headers).toContain("object-src 'none'");
    expect(headers).toContain("base-uri 'none'");
    expect(headers).toContain("frame-ancestors 'none'");
    expect(headers).toContain("worker-src 'self' blob:");
    expect(headers).toContain("connect-src 'self' https://auth.gumply.plony.kz");
    expect(headers).toContain("Cross-Origin-Opener-Policy: same-origin");
    expect(headers).toContain("Referrer-Policy: no-referrer");
    expect(headers).toContain("Permissions-Policy:");
  });

  it("allows no inline script or eval beyond the wasm exception", () => {
    const csp = headers.split("\n").find((line) => line.includes("Content-Security-Policy:")) ?? "";
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain("'unsafe-inline' 'self'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });
});
