import { describe, expect, it } from "vitest";
import { serverProxy } from "../vite.config.js";

/** Safety: browser mode has no /api proxy, so an escaped request cannot reach a real server. */

describe("Vite dev proxy in browser mode", () => {
  it("has no /api proxy when VITE_GUMPLY_WORKER=1", () => {
    const proxy = serverProxy({ VITE_GUMPLY_WORKER: "1" });
    expect(proxy["/api"]).toBeUndefined();
    expect(Object.keys(proxy)).not.toContain("/api");
  });

  it("keeps the local-server proxy only outside browser mode", () => {
    const proxy = serverProxy({ GUMPLY_PORT: "8977" });
    expect(proxy["/api"]).toMatchObject({ target: "http://127.0.0.1:8977", changeOrigin: false });
  });
});
