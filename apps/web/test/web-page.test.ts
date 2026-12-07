import { describe, expect, it } from "vitest";
import { webPageAddress } from "../src/lib/web-page.js";

const page = (value: unknown, key = "gumply-web") => ({ properties: [{ key, value }] });

describe("webPageAddress (§1.2)", () => {
  it("reads one https string on a public host", () => {
    expect(webPageAddress(page("https://example.com/dashboard"))?.href).toBe("https://example.com/dashboard");
  });

  it("is case-sensitive on the key and rejects other values", () => {
    expect(webPageAddress(page("https://example.com", "Gumply-Web"))).toBeNull();
    expect(webPageAddress(page(["https://example.com"]))).toBeNull();
    expect(webPageAddress(page("http://example.com"))).toBeNull();
    expect(webPageAddress(page("https://localhost"))).toBeNull();
    expect(webPageAddress(page("nope"))).toBeNull();
    expect(webPageAddress({ properties: [] })).toBeNull();
    expect(webPageAddress(null)).toBeNull();
  });

  it("does not take a common website/url key", () => {
    expect(webPageAddress({ properties: [{ key: "website", value: "https://example.com" }] })).toBeNull();
  });
});
