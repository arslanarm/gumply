import { describe, expect, it } from "vitest";
import { registerEmbedHandle, type EmbedFailure } from "../src/editor/web-embed/frame.js";

interface Bridge {
  __gumplyWebEmbedFailed?: (token: string, kind: EmbedFailure) => void;
  __gumplyLeaveWebEmbed?: (token: string) => void;
}

describe("the shared embed bridge (S2)", () => {
  it("routes failures and leave to each registered view", () => {
    const target: Bridge = {};
    const seen: string[] = [];
    const offA = registerEmbedHandle("gumply-embed-1", {
      fail: (kind) => seen.push(`a:${kind}`),
      leave: () => seen.push("a:leave"),
    }, target);
    const offB = registerEmbedHandle("gumply-embed-2", {
      fail: (kind) => seen.push(`b:${kind}`),
      leave: () => seen.push("b:leave"),
    }, target);

    target.__gumplyWebEmbedFailed?.("gumply-embed-1", "refused");
    target.__gumplyWebEmbedFailed?.("gumply-embed-2", "network");
    target.__gumplyLeaveWebEmbed?.("gumply-embed-1");
    target.__gumplyLeaveWebEmbed?.("gumply-embed-2");
    expect(seen).toEqual(["a:refused", "b:network", "a:leave", "b:leave"]);

    offA();
    target.__gumplyWebEmbedFailed?.("gumply-embed-1", "refused");
    expect(seen).toEqual(["a:refused", "b:network", "a:leave", "b:leave"]);
    offB();
  });
});
