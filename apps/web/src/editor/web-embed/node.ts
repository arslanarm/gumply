/**
 * A web page embedded in a page (format v1.7, D51, spec/web-embeds §1.1).
 *
 * On disk it is one raw `<iframe …></iframe>` line. The node keeps the exact
 * line it was read from and writes it back byte for byte while untouched
 * (D37); a new embed or an edit writes the canonical form via core's writers.
 */
import { Node, mergeAttributes } from "@tiptap/core";
import { clampWebEmbedHeight, WEB_EMBED_DEFAULT_HEIGHT } from "@gumply/core";
import { ReactNodeViewRenderer } from "@tiptap/react";
import { WebEmbedView } from "../../components/WebEmbedView.js";
import { trustedWebEmbedSource, webEmbedMarkdown, type WebEmbedAttrs } from "./markdown.js";
import { webEmbedMarkdownPlugin } from "./markdown-plugin.js";

export const WebEmbed = Node.create({
  name: "webEmbed",
  group: "block",
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      src: {
        default: "",
        parseHTML: (element: HTMLElement) => element.getAttribute("data-src") ?? "",
        renderHTML: (attributes: Record<string, unknown>) => ({ "data-src": attributes.src }),
      },
      height: {
        default: 400,
        parseHTML: (element: HTMLElement) => {
          const raw = element.getAttribute("data-height");
          if (raw === null || raw.trim() === "") return WEB_EMBED_DEFAULT_HEIGHT;
          return clampWebEmbedHeight(Number(raw));
        },
        renderHTML: (attributes: Record<string, unknown>) => ({ "data-height": attributes.height }),
      },
      /** The exact line as read; empty for a new embed. */
      source: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          trustedWebEmbedSource(element.getAttribute("data-source"), element.getAttribute("data-src") ?? ""),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.source ? { "data-source": attributes.source } : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: "web-embed" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["web-embed", mergeAttributes(HTMLAttributes)];
  },

  addNodeView() {
    return ReactNodeViewRenderer(WebEmbedView);
  },

  addStorage() {
    return {
      markdown: {
        serialize(state: any, node: any) {
          const attrs: WebEmbedAttrs = {
            src: String(node.attrs.src ?? ""),
            height: Number(node.attrs.height ?? 400),
            source: typeof node.attrs.source === "string" ? node.attrs.source : null,
          };
          state.write(webEmbedMarkdown(attrs));
          state.closeBlock(node);
        },
        parse: {
          setup(md: any) {
            webEmbedMarkdownPlugin(md);
          },
        },
      },
    };
  },
});
