/**
 * A web embed block in a page (format v1.7, D51, spec/web-embeds §1.1).
 *
 * The block is one raw `<iframe …></iframe>` line read by `readWebEmbed`; an
 * untouched block keeps that line byte for byte (D37). A new block or an edit
 * writes the canonical form through core's writers, so the file is always one
 * line and the URL is attribute-escaped.
 */
import {
  clampWebEmbedHeight,
  formatWebEmbed,
  readWebEmbed,
  resizeWebEmbed,
  setWebEmbedSrc,
  webEmbedUrl,
  WEB_EMBED_DEFAULT_HEIGHT,
  type WebEmbedRefusal,
} from "@gumply/core";

export { WEB_EMBED_DEFAULT_HEIGHT };

/**
 * A `data-source` from HTML may only be trusted when it reads back as one
 * embed whose `src` is the element's `data-src`. Otherwise a pasted element
 * could show one site and save different bytes.
 */
export function trustedWebEmbedSource(source: string | null, src: string): string | null {
  if (!source) return null;
  const embed = readWebEmbed(source);
  return embed && embed.src === src ? source : null;
}

export interface WebEmbedAttrs {
  /** The entity-decoded `src` as read. */
  src: string;
  /** The exact line this node was read from, or null for a new embed. */
  source: string | null;
  /** The height to show, in CSS px. */
  height: number;
}

/** The attrs for a line, or null when it must stay a raw HTML block. */
export function webEmbedFromMarkdown(markdown: string, parentType = "root"): WebEmbedAttrs | null {
  const embed = readWebEmbed(markdown, parentType);
  if (!embed) return null;
  return { src: embed.src, source: embed.source, height: embed.height };
}

/** The line to write: kept as read while unchanged, canonical after an edit. */
export function webEmbedMarkdown(attrs: WebEmbedAttrs): string {
  if (attrs.source !== null) return attrs.source;
  const address = webEmbedUrl(attrs.src);
  return formatWebEmbed(address instanceof URL ? address.href : attrs.src, attrs.height);
}

/** A resize: only the `height` value changes; an untouched embed keeps its bytes. */
export function resizedWebEmbed(attrs: WebEmbedAttrs, height: number): WebEmbedAttrs {
  const clamped = clampWebEmbedHeight(height);
  return {
    ...attrs,
    height: clamped,
    source: attrs.source === null ? null : resizeWebEmbed(attrs.source, clamped),
  };
}

/** An edit link: only the `src` value changes; an untouched embed keeps its bytes. */
export function reLinkedWebEmbed(attrs: WebEmbedAttrs, src: string): WebEmbedAttrs {
  return {
    ...attrs,
    src,
    source: attrs.source === null ? null : setWebEmbedSrc(attrs.source, src),
  };
}

/** Why an address can't be framed, or null when it can (§2.3). */
export function webEmbedRefusal(src: string): WebEmbedRefusal | null {
  const address = webEmbedUrl(src);
  return address instanceof URL ? null : address.refused;
}
