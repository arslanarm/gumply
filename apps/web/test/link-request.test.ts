import { describe, expect, it } from "vitest";
import { LINK_REQUEST_MS, openLinkRequest, type LinkState } from "../src/lib/link-request.js";

const at = Date.parse("2026-12-11T10:00:00Z");
const request: LinkState = { kind: "link", phase: "commit", deviceName: "Laptop", requestedAt: new Date(at).toISOString() };

describe("the link request a closed prompt leaves (#d9kt7e22)", () => {
  it("comes back while it can still be approved", () => {
    expect(openLinkRequest(request, at + LINK_REQUEST_MS - 1)).toBe(request);
  });
  it("is dropped after its 5 minutes", () => {
    expect(openLinkRequest(request, at + LINK_REQUEST_MS)).toBeNull();
  });
  it("is nothing when there was none", () => {
    expect(openLinkRequest(null, at)).toBeNull();
  });
});
