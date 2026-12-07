/**
 * Web embeds and website pages (format v1.7, D51; spec/web-embeds §1, §2.3).
 *
 * A **web embed** is a raw HTML block that is exactly one `<iframe …></iframe>`
 * element on one line, at the top level of a page or directly inside a column,
 * with a quoted `src` and no `srcdoc`. Anything else stays a raw HTML block,
 * byte for byte (D37). The file's own attributes are kept and ignored: Gumply
 * always applies its own (`spec/web-embeds` §2.1).
 *
 * A **website page** is an ordinary page whose `gumply-web:` frontmatter key is
 * a single https address on a public host. Any other value is a normal
 * property, so imported and clipped notes never turn into websites by accident.
 *
 * `webEmbedUrl` decides which addresses may be framed (§2.3): https only, a
 * public host, and no credentials. It is pure and shared by the web app and the
 * desktop app, so the browser and Electron make the same decision.
 */

/** The default and the clamp for an embed's height, in CSS px (§1.1). */
export const WEB_EMBED_DEFAULT_HEIGHT = 400;
export const WEB_EMBED_MIN_HEIGHT = 160;
export const WEB_EMBED_MAX_HEIGHT = 1200;

/** The exact frontmatter key that makes a page a website page (§1.2). */
export const WEB_PAGE_KEY = "gumply-web";

/** Why `webEmbedUrl` refused an address. */
export type WebEmbedRefusal = "https" | "local" | "credentials" | "invalid";

/** A refused address, or the parsed URL when it may be framed. */
export type WebEmbedAddress = URL | { refused: WebEmbedRefusal };

/** The blocks that may hold a web embed: the page root or directly a column (§1.1). */
const WEB_EMBED_CONTAINERS = new Set(["root", "gumply_column"]);

/**
 * Whether a block at this Markdown parent may be a web embed. The web parser
 * passes markdown-it's `state.parentType`; only the page root and a column
 * qualify. A quote, callout, list or table keeps the line as a raw HTML block.
 */
export function allowsWebEmbed(parentType: string): boolean {
  return WEB_EMBED_CONTAINERS.has(parentType);
}

/**
 * Clamp a height to 160–1200 px (§1.1). A non-finite value means the default.
 */
export function clampWebEmbedHeight(height: number): number {
  if (!Number.isFinite(height)) return WEB_EMBED_DEFAULT_HEIGHT;
  return Math.min(WEB_EMBED_MAX_HEIGHT, Math.max(WEB_EMBED_MIN_HEIGHT, Math.round(height)));
}

function parseIPv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isLocalIPv4(octets: readonly number[]): boolean {
  const [a = -1, b = -1, c = -1, d = -1] = octets;
  if (a === 0) return true; // 0.0.0.0/8 ("this network", incl. unspecified)
  if (a === 127) return true; // loopback
  if (a === 10) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 shared (CGNAT, tailnets)
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 169 && b === 254) return true; // link-local
  if (a === 255 && b === 255 && c === 255 && d === 255) return true; // limited broadcast
  return false;
}

/** An IPv6 address as eight hextets, or null when it isn't one. */
function parseIPv6(host: string): number[] | null {
  let text = host;
  if (text.includes(".")) {
    const colon = text.lastIndexOf(":");
    const ipv4 = parseIPv4(text.slice(colon + 1));
    if (!ipv4) return null;
    const high = ((ipv4[0]! << 8) | ipv4[1]!).toString(16);
    const low = ((ipv4[2]! << 8) | ipv4[3]!).toString(16);
    text = `${text.slice(0, colon + 1)}${high}:${low}`;
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  // `::` stands for at least one zero group; without it there must be exactly eight.
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = halves.length === 2 ? [...left, ...Array<string>(missing).fill("0"), ...right] : left;
  if (groups.length !== 8) return null;

  const hextets: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    hextets.push(parseInt(group, 16));
  }
  return hextets;
}

function isLocalIPv6(hextets: readonly number[]): boolean {
  const zero = (from: number, to: number) => hextets.slice(from, to).every((hextet) => hextet === 0);
  const v4 = (high: number, low: number) => [high >> 8, high & 0xff, low >> 8, low & 0xff];
  const first = hextets[0]!;

  if (hextets.every((hextet) => hextet === 0)) return true; // ::
  if (hextets[7] === 1 && hextets.slice(0, 7).every((hextet) => hextet === 0)) return true; // ::1
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if (hextets[0] === 0x64 && hextets[1] === 0xff9b && hextets[2] === 1) return true; // 64:ff9b:1::/48 local-use NAT64

  // IPv6 forms that carry an IPv4 address are judged by that address: ::/96
  // (IPv4-compatible), ::ffff:a.b.c.d (mapped), ::ffff:0:a.b.c.d (SIIT),
  // 64:ff9b::/96 (NAT64) and 2002::/16 (6to4).
  if (zero(0, 6)) return isLocalIPv4(v4(hextets[6]!, hextets[7]!));
  if (zero(0, 5) && hextets[5] === 0xffff) return isLocalIPv4(v4(hextets[6]!, hextets[7]!));
  if (zero(0, 4) && hextets[4] === 0xffff && hextets[5] === 0) return isLocalIPv4(v4(hextets[6]!, hextets[7]!));
  if (hextets[0] === 0x64 && hextets[1] === 0xff9b && zero(2, 6)) {
    return isLocalIPv4(v4(hextets[6]!, hextets[7]!));
  }
  if (first === 0x2002) return isLocalIPv4(v4(hextets[1]!, hextets[2]!));
  return false;
}

/**
 * Whether a parsed `URL.hostname` is local: `localhost`, a `*.localhost`,
 * `.local` or `.internal` name, or an IP literal in a loopback, private,
 * link-local or unspecified range (§2.3). IPv4 forms were already normalised
 * by the URL parser, so decimal and hex literals are caught too.
 */
export function isLocalHostname(hostname: string): boolean {
  let host = hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  // A trailing dot is the same DNS name (`localhost.` resolves to localhost).
  while (host.endsWith(".")) host = host.slice(0, -1);

  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal")) return true;

  const ipv4 = parseIPv4(host);
  if (ipv4) return isLocalIPv4(ipv4);
  if (host.includes(":")) {
    const ipv6 = parseIPv6(host);
    return ipv6 ? isLocalIPv6(ipv6) : true;
  }
  return false;
}

/**
 * The address of a web embed, or why it is refused (§2.3). Only `https:` on a
 * public host and without credentials may be framed.
 */
export function webEmbedUrl(src: string): WebEmbedAddress {
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return { refused: "invalid" };
  }
  if (url.protocol !== "https:") return { refused: "https" };
  if (isLocalHostname(url.hostname)) return { refused: "local" };
  if (url.username !== "" || url.password !== "") return { refused: "credentials" };
  return url;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

/**
 * Decode the HTML entities an `src` attribute may hold. Unknown ones stay as
 * written. Only the six common named entities and semicolon-terminated forms
 * are known; a semicolon-less `&amp` may read differently from Obsidian. That
 * is safe here because the decoded value is what `webEmbedUrl` validates and
 * uses.
 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/g, (whole, decimal, hex, name) => {
    if (decimal !== undefined) {
      const code = Number(decimal);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (hex !== undefined) {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[String(name).toLowerCase()] ?? whole;
  });
}

/**
 * Percent-encode C0 controls and DEL so a value can never add a line to the
 * file (which would end the html_block, §1.1) or break the attribute.
 */
function sanitizeAttributeValue(value: string): string {
  return value.replace(
    /[\u0000-\u001f\u007f]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
}

/** Escape a value for a quoted attribute: `&` always, then the quote in use. */
function escapeAttribute(value: string, quote: '"' | "'" = '"'): string {
  const escaped = sanitizeAttributeValue(value).replace(/&/g, "&amp;");
  return quote === '"' ? escaped.replace(/"/g, "&quot;") : escaped.replace(/'/g, "&#39;");
}

interface RawAttribute {
  name: string;
  value: string | null;
  quote: '"' | "'" | null;
  /** The attribute's name and where it ends, so a bare attribute can be completed in place. */
  start: number;
  nameEnd: number;
  /** Where the value sits in the source, quotes excluded; null for a bare attribute. */
  valueStart: number | null;
  valueEnd: number | null;
  /** Where the attribute (name or value) ends in the source. */
  end: number;
}

/** The end of an opening tag: the first `>` outside a quoted attribute value. */
function openingTagEnd(text: string, from: number): number {
  let quote: '"' | "'" | null = null;
  for (let index = from; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ">") {
      return index;
    }
  }
  return -1;
}

/** Parse `name="value"` attributes between two positions, or null when malformed. */
function parseAttributes(text: string, from: number, to: number): RawAttribute[] | null {
  const attributes: RawAttribute[] = [];
  let index = from;
  const isSpace = (char: string) => char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f";

  while (index < to) {
    while (index < to && isSpace(text.charAt(index))) index += 1;
    if (index >= to) break;

    const start = index;
    while (index < to && !isSpace(text.charAt(index)) && !"=/>".includes(text.charAt(index))) index += 1;
    const nameEnd = index;
    const name = text.slice(start, nameEnd);
    if (name.length === 0) return null;

    // Look ahead past spaces without consuming them, so a bare attribute's end
    // stays at its name (the spaces belong to the next token).
    let cursor = index;
    while (cursor < to && isSpace(text.charAt(cursor))) cursor += 1;

    let value: string | null = null;
    let quote: '"' | "'" | null = null;
    let valueStart: number | null = null;
    let valueEnd: number | null = null;
    let end = nameEnd;

    if (text.charAt(cursor) === "=") {
      index = cursor + 1;
      while (index < to && isSpace(text.charAt(index))) index += 1;
      const mark = text.charAt(index);
      if (mark === '"' || mark === "'") {
        quote = mark;
        index += 1;
        valueStart = index;
        while (index < to && text.charAt(index) !== mark) index += 1;
        if (index >= to) return null;
        valueEnd = index;
        value = text.slice(valueStart, valueEnd);
        index += 1;
      } else {
        valueStart = index;
        while (index < to && !isSpace(text.charAt(index)) && text.charAt(index) !== ">") index += 1;
        valueEnd = index;
        value = text.slice(valueStart, valueEnd);
      }
      end = index;
    }

    attributes.push({ name: name.toLowerCase(), value, quote, start, nameEnd, valueStart, valueEnd, end });
  }
  return attributes;
}

interface ScannedWebEmbed {
  /** The line without its trailing newline. */
  line: string;
  /** The trailing newline as read (`"\r\n"`, `"\n"` or `""`). */
  newline: string;
  attrs: RawAttribute[];
  /** The index of the opening tag's closing `>`. */
  tagEnd: number;
  src: RawAttribute | null;
  height: RawAttribute | null;
  hasSrcdoc: boolean;
}

/** The exact-form check of §1.1, with positions for the writers. */
function scanWebEmbed(source: string): ScannedWebEmbed | null {
  // Keep a CRLF file's own line ending (format §2.3); anything else that is
  // still a CR or LF means the element spans more than one line.
  const newline = source.endsWith("\r\n") ? "\r\n" : source.endsWith("\n") ? "\n" : "";
  const line = newline ? source.slice(0, -newline.length) : source;
  if (/[\r\n]/.test(line)) return null;

  let start = 0;
  while (start < line.length && /\s/.test(line.charAt(start))) start += 1;
  if (start >= line.length) return null;
  if (!/^<iframe\b/i.test(line.slice(start))) return null;

  let end = line.length;
  while (end > start && /\s/.test(line.charAt(end - 1))) end -= 1;
  const closing = /<\/iframe\s*>$/i.exec(line.slice(0, end));
  if (!closing) return null;
  const closeStart = end - closing[0].length;

  const nameEnd = start + "<iframe".length;
  const tagEnd = openingTagEnd(line, nameEnd);
  if (tagEnd < 0 || tagEnd >= closeStart) return null;
  // An iframe renders its children, so only an empty element is an embed line.
  if (!/^\s*$/.test(line.slice(tagEnd + 1, closeStart))) return null;

  const attrs = parseAttributes(line, nameEnd, tagEnd);
  if (!attrs) return null;
  return {
    line,
    newline,
    attrs,
    tagEnd,
    src: attrs.find((attr) => attr.name === "src") ?? null,
    height: attrs.find((attr) => attr.name === "height") ?? null,
    hasSrcdoc: attrs.some((attr) => attr.name === "srcdoc"),
  };
}

function heightPixels(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const match = /^\s*(\d+)\s*$/.exec(value);
  return match ? clampWebEmbedHeight(Number(match[1])) : null;
}

export interface WebEmbed {
  /** The exact line as read, including a trailing newline when it had one (D37). */
  source: string;
  /** The entity-decoded `src`. */
  src: string;
  /** The address when `webEmbedUrl` allows it; null when it is refused. */
  url: URL | null;
  /** Why the address is refused, or null when it is allowed. */
  refused: WebEmbedRefusal | null;
  /** The height to show, in CSS px, clamped to 160–1200. */
  height: number;
  /** The `height` attribute as written (e.g. `60%`), or null when absent. */
  heightValue: string | null;
}

/**
 * Read a single line as a web embed (§1.1). Returns null for anything that must
 * stay a raw HTML block, byte for byte. `parentType` is markdown-it's container
 * type: only the page root and a column are allowed.
 */
export function readWebEmbed(source: string, parentType = "root"): WebEmbed | null {
  if (!allowsWebEmbed(parentType)) return null;
  const scan = scanWebEmbed(source);
  if (!scan) return null;
  if (scan.hasSrcdoc) return null;
  if (!scan.src || scan.src.quote === null || scan.src.value === null) return null;

  const src = decodeHtmlEntities(scan.src.value);
  const address = webEmbedUrl(src);
  const heightValue = scan.height?.value ?? null;
  return {
    source,
    src,
    url: address instanceof URL ? address : null,
    refused: address instanceof URL ? null : address.refused,
    height: heightPixels(heightValue) ?? WEB_EMBED_DEFAULT_HEIGHT,
    heightValue,
  };
}

/**
 * The value to write for `src`: the URL parser's `href` when `webEmbedUrl`
 * accepts it (it strips tabs/newlines and percent-encodes the rest), else the
 * raw value with every C0 control and DEL percent-encoded. Either way a writer
 * can never add a line to the file.
 */
function writableSrc(src: string): string {
  const address = webEmbedUrl(src);
  return address instanceof URL ? address.href : sanitizeAttributeValue(src);
}

/** The canonical line for a new embed (§1.1), with the URL attribute-escaped. */
export function formatWebEmbed(src: string, height: number = WEB_EMBED_DEFAULT_HEIGHT): string {
  return `<iframe src="${escapeAttribute(writableSrc(src))}" width="100%" height="${clampWebEmbedHeight(height)}"></iframe>`;
}

/**
 * The line with only its `height` value changed, or the attribute added before
 * the opening tag's `>` when it was missing (§1.1). Anything else stays as
 * written, including the trailing newline.
 */
export function resizeWebEmbed(source: string, height: number): string {
  const scan = scanWebEmbed(source);
  if (!scan) return source;
  const value = String(clampWebEmbedHeight(height));
  const attr = scan.height;

  if (attr && attr.valueStart !== null && attr.valueEnd !== null) {
    return `${scan.line.slice(0, attr.valueStart)}${value}${scan.line.slice(attr.valueEnd)}${scan.newline}`;
  }
  if (attr) {
    // A bare `height`: complete it in place instead of adding a second one.
    return `${scan.line.slice(0, attr.nameEnd)}="${value}"${scan.line.slice(attr.end)}${scan.newline}`;
  }
  return `${scan.line.slice(0, scan.tagEnd)} height="${value}"${scan.line.slice(scan.tagEnd)}${scan.newline}`;
}

/**
 * The line with only its `src` value changed, keeping the attribute's own
 * quoting and every other byte (§1.1, "Edit link"). Returns the source
 * unchanged when it isn't an embed.
 */
export function setWebEmbedSrc(source: string, src: string): string {
  const scan = scanWebEmbed(source);
  if (!scan || !scan.src || scan.src.quote === null || scan.src.valueStart === null || scan.src.valueEnd === null) {
    return source;
  }
  const value = escapeAttribute(writableSrc(src), scan.src.quote);
  return `${scan.line.slice(0, scan.src.valueStart)}${value}${scan.line.slice(scan.src.valueEnd)}${scan.newline}`;
}

/**
 * The address of a website page, or null when the page is ordinary (§1.2).
 * The key is matched exactly (`gumply-web`), and its value must be one string
 * that `webEmbedUrl` accepts; a list or any other value is a normal property.
 */
export function webPageUrl(frontmatter: Readonly<Record<string, unknown>>): URL | null {
  const value = frontmatter[WEB_PAGE_KEY];
  if (typeof value !== "string") return null;
  const address = webEmbedUrl(value);
  return address instanceof URL ? address : null;
}
