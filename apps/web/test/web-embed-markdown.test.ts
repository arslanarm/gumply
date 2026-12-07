import { describe, expect, it } from "vitest";
import {
  trustedWebEmbedSource,
  reLinkedWebEmbed,
  resizedWebEmbed,
  webEmbedFromMarkdown,
  webEmbedMarkdown,
  webEmbedRefusal,
} from "../src/editor/web-embed/markdown";

const LINE = '<iframe src="https://example.com" width="100%" height="400"></iframe>';

describe("web embed block markdown (format v1.7, D51)", () => {
  it("reads the exact line form only", () => {
    expect(webEmbedFromMarkdown(LINE)).toEqual({ src: "https://example.com", source: LINE, height: 400 });
    expect(webEmbedFromMarkdown(LINE, "gumply_column")).not.toBeNull();
    expect(webEmbedFromMarkdown(LINE, "blockquote")).toBeNull();
    expect(webEmbedFromMarkdown('<iframe srcdoc="x"></iframe>')).toBeNull();
    expect(webEmbedFromMarkdown("not an embed")).toBeNull();
  });

  it("keeps an untouched block's bytes", () => {
    const source = '<IFRAME SRC=\'https://example.com\' height=\'450\' sandbox="allow-popups"></IFRAME>\r\n';
    const attrs = webEmbedFromMarkdown(source)!;
    expect(webEmbedMarkdown(attrs)).toBe(source);
  });

  it("writes a new block in canonical form", () => {
    expect(webEmbedMarkdown({ src: "https://example.com/?a=1&b=2", source: null, height: 400 })).toBe(
      '<iframe src="https://example.com/?a=1&amp;b=2" width="100%" height="400"></iframe>',
    );
  });

  it("resizes only the height, adding it when missing", () => {
    const attrs = webEmbedFromMarkdown('<iframe src="https://example.com"></iframe>')!;
    const next = resizedWebEmbed(attrs, 600);
    expect(next.height).toBe(600);
    expect(webEmbedMarkdown(next)).toBe('<iframe src="https://example.com" height="600"></iframe>');
    expect(resizedWebEmbed(attrs, 10).height).toBe(160);
    expect(resizedWebEmbed(attrs, 9999).height).toBe(1200);
  });

  it("edits only the src, keeping the rest", () => {
    const attrs = webEmbedFromMarkdown('<iframe src=\'https://old.example\' height="400"></iframe>')!;
    expect(webEmbedMarkdown(reLinkedWebEmbed(attrs, "https://new.example/a&b"))).toBe(
      '<iframe src=\'https://new.example/a&amp;b\' height="400"></iframe>',
    );
  });

  it("resizes a new block by changing only the attrs (canonical on write)", () => {
    const next = resizedWebEmbed({ src: "https://example.com", source: null, height: 400 }, 500);
    expect(next.source).toBeNull();
    expect(webEmbedMarkdown(next)).toBe(
      '<iframe src="https://example.com/" width="100%" height="500"></iframe>',
    );
  });

  it("reports why an address is refused", () => {
    expect(webEmbedRefusal("https://example.com")).toBeNull();
    expect(webEmbedRefusal("http://example.com")).toBe("https");
    expect(webEmbedRefusal("https://localhost")).toBe("local");
    expect(webEmbedRefusal("https://user@example.com")).toBe("credentials");
    expect(webEmbedRefusal("nope")).toBe("invalid");
  });
});

describe("trustedWebEmbedSource (M3)", () => {
  it("keeps a source only when it reads back as the same single-line embed", () => {
    const line = '<iframe src="https://example.com"></iframe>';
    expect(trustedWebEmbedSource(line, "https://example.com")).toBe(line);
    expect(trustedWebEmbedSource(line, "https://other.example")).toBeNull();
    expect(trustedWebEmbedSource(`<iframe src="https://example.com"></iframe>\ntext`, "https://example.com")).toBeNull();
    expect(trustedWebEmbedSource("<iframe srcdoc=\"x\"></iframe>", "https://example.com")).toBeNull();
    expect(trustedWebEmbedSource(null, "https://example.com")).toBeNull();
  });
});
