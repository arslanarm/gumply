import { describe, expect, it } from "vitest";
import MarkdownIt from "markdown-it";
import { webEmbedMarkdownPlugin } from "../src/editor/web-embed/markdown-plugin.js";

const md = () => {
  const instance = new MarkdownIt({ html: true });
  webEmbedMarkdownPlugin(instance);
  return instance;
};

describe("web embed markdown rule (§1.1)", () => {
  it("reads only an element alone on its line", () => {
    expect(md().render('<iframe src="https://a.example"></iframe>\n')).toContain("<web-embed");
  });

  it("leaves a following text line in the same html_block", () => {
    const html = md().render('<iframe src="https://a.example"></iframe>\ntext\n');
    expect(html).not.toContain("<web-embed");
    // html:true keeps it as the raw block it was.
    expect(html).toContain('<iframe src="https://a.example"></iframe>');
  });

  it("reads an element followed by a blank line", () => {
    expect(md().render('<iframe src="https://a.example"></iframe>\n\ntext\n')).toContain("<web-embed");
  });
});
