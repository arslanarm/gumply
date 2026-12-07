import { describe, expect, it } from "vitest";
import {
  allowsWebEmbed,
  clampWebEmbedHeight,
  decodeHtmlEntities,
  formatWebEmbed,
  isLocalHostname,
  readWebEmbed,
  resizeWebEmbed,
  setWebEmbedSrc,
  webEmbedUrl,
  webPageUrl,
  WEB_EMBED_DEFAULT_HEIGHT,
} from "../src/web-embeds.js";

const refused = (result: URL | { refused: string }): string | null =>
  result instanceof URL ? null : result.refused;

const url = (href: string) => {
  const result = webEmbedUrl(href);
  if (!(result instanceof URL)) throw new Error(`refused: ${result.refused}`);
  return result;
};

describe("webEmbedUrl (§2.3)", () => {
  it("accepts https addresses on a public host", () => {
    expect(url("https://example.com/page?q=1#top").href).toBe("https://example.com/page?q=1#top");
    expect(url("https://www.example.com:8443/x").href).toBe("https://www.example.com:8443/x");
    expect(url("https://sub.example.co.uk/x").hostname).toBe("sub.example.co.uk");
  });

  it("accepts public IPv4 and IPv6 literals", () => {
    expect(url("https://8.8.8.8/").href).toBe("https://8.8.8.8/");
    expect(url("https://172.32.0.1/").href).toBe("https://172.32.0.1/");
    expect(url("https://192.169.0.1/").href).toBe("https://192.169.0.1/");
    expect(url("https://[2001:db8::1]/").href).toBe("https://[2001:db8::1]/");
    expect(url("https://[::ffff:8.8.8.8]/").href).toBe("https://[::ffff:808:808]/");
    expect(url("https://100.128.0.1/").href).toBe("https://100.128.0.1/");
    // IPv6 forms carrying a public IPv4 stay public.
    expect(url("https://[::8.8.8.8]/").href).toBe("https://[::808:808]/");
    expect(url("https://[64:ff9b::8.8.8.8]/").href).toBe("https://[64:ff9b::808:808]/");
    expect(url("https://[2002:808:808::]/").href).toBe("https://[2002:808:808::]/");
  });

  it("refuses anything that isn't https", () => {
    expect(refused(webEmbedUrl("http://example.com"))).toBe("https");
    expect(refused(webEmbedUrl("ftp://example.com"))).toBe("https");
    expect(refused(webEmbedUrl("file:///etc/passwd"))).toBe("https");
    expect(refused(webEmbedUrl("javascript:alert(1)"))).toBe("https");
    expect(refused(webEmbedUrl("mailto:a@example.com"))).toBe("https");
  });

  it("refuses localhost and local-only host names", () => {
    for (const host of [
      "localhost",
      "LOCALHOST",
      "localhost.",
      "localhost..",
      "app.localhost",
      "router.local",
      "router.local..",
      "printer.internal",
    ]) {
      expect(refused(webEmbedUrl(`https://${host}/`))).toBe("local");
    }
    expect(isLocalHostname("example.com")).toBe(false);
    expect(isLocalHostname("notlocal.com")).toBe(false);
    expect(isLocalHostname("mylocal.example")).toBe(false);
  });

  it("refuses loopback, private, link-local and unspecified IPv4 literals", () => {
    for (const host of [
      "127.0.0.1",
      "127.1",
      "127.255.255.255",
      "0x7f000001",
      "2130706433",
      "0177.0.0.1",
      "10.0.0.1",
      "10.255.255.255",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "192.168.255.255",
      "169.254.1.1",
      "0.0.0.0",
      "0.1.2.3",
      "0.255.255.255",
      "100.64.0.1",
      "100.127.255.255",
      "255.255.255.255",
    ]) {
      expect(refused(webEmbedUrl(`https://${host}/`))).toBe("local");
    }
  });

  it("refuses loopback, unique-local, link-local and unspecified IPv6 literals", () => {
    for (const host of [
      "[::1]",
      "[::]",
      "[::ffff:127.0.0.1]",
      "[::ffff:7f00:1]",
      "[::ffff:10.0.0.1]",
      "[fc00::1]",
      "[fd12:3456::1]",
      "[fe80::1]",
      "[febf::1]",
      "[fec0::1]",
      // IPv6 forms that carry a local IPv4.
      "[::127.0.0.1]",
      "[::ffff:0:7f00:1]",
      "[64:ff9b::7f00:1]",
      "[64:ff9b::a00:1]",
      "[64:ff9b:1::1]",
      "[2002:7f00:1::]",
    ]) {
      expect(refused(webEmbedUrl(`https://${host}/`))).toBe("local");
    }
  });

  it("does not treat a public IPv6 prefix as local", () => {
    expect(refused(webEmbedUrl("https://[fc00::1]/"))).toBe("local");
    expect(refused(webEmbedUrl("https://[fdff::1]/"))).toBe("local");
    expect(refused(webEmbedUrl("https://[fe00::1]/"))).toBe(null);
    expect(refused(webEmbedUrl("https://[ff00::1]/"))).toBe(null);
  });

  it("refuses credentials", () => {
    expect(refused(webEmbedUrl("https://user@example.com"))).toBe("credentials");
    expect(refused(webEmbedUrl("https://user:pass@example.com"))).toBe("credentials");
  });

  it("refuses text that isn't an absolute URL", () => {
    expect(refused(webEmbedUrl("example.com"))).toBe("invalid");
    expect(refused(webEmbedUrl(""))).toBe("invalid");
    expect(refused(webEmbedUrl("not a url"))).toBe("invalid");
    expect(refused(webEmbedUrl("https://"))).toBe("invalid");
  });
});

describe("readWebEmbed: the exact line form (§1.1)", () => {
  it("reads the canonical line", () => {
    const source = '<iframe src="https://example.com/page" width="100%" height="400"></iframe>';
    const embed = readWebEmbed(source);
    expect(embed).toMatchObject({
      source,
      src: "https://example.com/page",
      height: 400,
      heightValue: "400",
      refused: null,
    });
    expect(embed?.url?.href).toBe("https://example.com/page");
    expect(embed?.url).toBeInstanceOf(URL);
  });

  it("accepts any tag case, single quotes and a trailing newline", () => {
    const embed = readWebEmbed(`<IFRAME SRC='https://example.com/x'></IFRAME>\n`);
    expect(embed?.src).toBe("https://example.com/x");
    expect(embed?.source).toBe(`<IFRAME SRC='https://example.com/x'></IFRAME>\n`);
    expect(embed?.height).toBe(WEB_EMBED_DEFAULT_HEIGHT);
    expect(embed?.heightValue).toBeNull();
  });

  it("keeps every other attribute in the source and ignores it", () => {
    const source =
      '<iframe name="x" sandbox="allow-popups" allow="camera" style="color:red" title="T" src="https://example.com" width="50" referrerpolicy="no-referrer"></iframe>';
    const embed = readWebEmbed(source);
    expect(embed?.source).toBe(source);
    expect(embed?.src).toBe("https://example.com");
    expect(embed?.height).toBe(WEB_EMBED_DEFAULT_HEIGHT);
  });

  it("entity-decodes src", () => {
    expect(readWebEmbed('<iframe src="https://example.com/?a=1&amp;b=2"></iframe>')?.src).toBe(
      "https://example.com/?a=1&b=2",
    );
    expect(readWebEmbed('<iframe src="https://example.com/?a=1&#38;b=2"></iframe>')?.src).toBe(
      "https://example.com/?a=1&b=2",
    );
    expect(readWebEmbed('<iframe src="https://example.com/?a=1&#x26;b=2"></iframe>')?.src).toBe(
      "https://example.com/?a=1&b=2",
    );
  });

  it("keeps an address it refuses as an embed with a reason", () => {
    expect(readWebEmbed('<iframe src="http://example.com"></iframe>')).toMatchObject({
      src: "http://example.com",
      url: null,
      refused: "https",
    });
    expect(readWebEmbed('<iframe src="https://localhost/x"></iframe>')).toMatchObject({
      url: null,
      refused: "local",
    });
    expect(readWebEmbed('<iframe src="https://user@example.com"></iframe>')).toMatchObject({
      url: null,
      refused: "credentials",
    });
    expect(readWebEmbed('<iframe src=""></iframe>')).toMatchObject({
      src: "",
      url: null,
      refused: "invalid",
    });
  });

  it("refuses srcdoc, even next to a src", () => {
    expect(readWebEmbed('<iframe srcdoc="<p>hi</p>"></iframe>')).toBeNull();
    expect(readWebEmbed('<iframe src="https://example.com" SRCDOC="x"></iframe>')).toBeNull();
  });

  it("requires a quoted src", () => {
    expect(readWebEmbed("<iframe src=https://example.com></iframe>")).toBeNull();
    expect(readWebEmbed('<iframe width="100%"></iframe>')).toBeNull();
  });

  it("allows whitespace around the element but no other text", () => {
    expect(readWebEmbed('  <iframe src="https://example.com"></iframe>  ')).not.toBeNull();
    expect(readWebEmbed('before <iframe src="https://example.com"></iframe>')).toBeNull();
    expect(readWebEmbed('<iframe src="https://example.com"></iframe> after')).toBeNull();
  });

  it("refuses two elements on one line", () => {
    expect(
      readWebEmbed('<iframe src="https://a.example"></iframe><iframe src="https://b.example"></iframe>'),
    ).toBeNull();
  });

  it("refuses fallback content and a self-closed element", () => {
    expect(readWebEmbed('<iframe src="https://example.com">fallback</iframe>')).toBeNull();
    expect(readWebEmbed('<iframe src="https://example.com" />')).toBeNull();
  });

  it("refuses an element spread over more than one line", () => {
    expect(readWebEmbed('<iframe\nsrc="https://example.com"></iframe>')).toBeNull();
    expect(readWebEmbed('<iframe src="https://example.com"\n></iframe>')).toBeNull();
    expect(readWebEmbed('<iframe src="https://example.com"></iframe>\n\n')).toBeNull();
    expect(readWebEmbed('<iframe src="https://example.com"></iframe>\r')).toBeNull();
    expect(readWebEmbed('<iframe\r\nsrc="https://example.com"></iframe>')).toBeNull();
  });

  it("reads a CRLF line and keeps its line ending", () => {
    const source = '<iframe src="https://example.com" height="400"></iframe>\r\n';
    const embed = readWebEmbed(source);
    expect(embed?.source).toBe(source);
    expect(embed?.src).toBe("https://example.com");
    expect(embed?.height).toBe(400);
  });

  it("handles a > inside an attribute value", () => {
    expect(readWebEmbed('<iframe title="a > b" src="https://example.com"></iframe>')?.src).toBe(
      "https://example.com",
    );
  });

  it("reads height, clamps it, and keeps an unreadable value", () => {
    expect(readWebEmbed('<iframe src="https://example.com" height="500"></iframe>')).toMatchObject({
      height: 500,
      heightValue: "500",
    });
    expect(readWebEmbed('<iframe src="https://example.com" height="100"></iframe>')?.height).toBe(160);
    expect(readWebEmbed('<iframe src="https://example.com" height="5000"></iframe>')?.height).toBe(1200);
    expect(readWebEmbed('<iframe src="https://example.com" height="60%"></iframe>')).toMatchObject({
      height: 400,
      heightValue: "60%",
    });
    expect(readWebEmbed('<iframe src="https://example.com" height="abc"></iframe>')).toMatchObject({
      height: 400,
      heightValue: "abc",
    });
  });

  it("is allowed only at the top level or directly in a column", () => {
    const line = '<iframe src="https://example.com"></iframe>';
    expect(allowsWebEmbed("root")).toBe(true);
    expect(allowsWebEmbed("gumply_column")).toBe(true);
    for (const parent of ["blockquote", "list_item", "gumply_callout", "table", "gumply_columns"]) {
      expect(allowsWebEmbed(parent)).toBe(false);
      expect(readWebEmbed(line, parent)).toBeNull();
    }
    expect(readWebEmbed(line, "gumply_column")).not.toBeNull();
  });
});

describe("writers (§1.1)", () => {
  it("writes a new embed in canonical form", () => {
    expect(formatWebEmbed("https://example.com/page")).toBe(
      '<iframe src="https://example.com/page" width="100%" height="400"></iframe>',
    );
    expect(formatWebEmbed("https://example.com/?a=1&b=2", 500)).toBe(
      '<iframe src="https://example.com/?a=1&amp;b=2" width="100%" height="500"></iframe>',
    );
    expect(formatWebEmbed('https://example.com/"quote"', 5000)).toBe(
      '<iframe src="https://example.com/%22quote%22" width="100%" height="1200"></iframe>',
    );
  });

  it("resizes only the height value", () => {
    const source =
      '<iframe src=\'https://example.com\' width="100%" height="400" sandbox="allow-popups"></iframe>';
    expect(resizeWebEmbed(source, 600)).toBe(
      '<iframe src=\'https://example.com\' width="100%" height="600" sandbox="allow-popups"></iframe>',
    );
    expect(resizeWebEmbed(source, 60)).toContain('height="160"');
    expect(resizeWebEmbed(source, 2000)).toContain('height="1200"');
  });

  it("adds a missing height before the opening tag's >", () => {
    expect(resizeWebEmbed('<iframe src="https://example.com"></iframe>', 480)).toBe(
      '<iframe src="https://example.com" height="480"></iframe>',
    );
    expect(resizeWebEmbed(`<iframe src="https://example.com"></iframe>\n`, 480)).toBe(
      `<iframe src="https://example.com" height="480"></iframe>\n`,
    );
  });

  it("keeps a CRLF line ending on resize and src edits", () => {
    const source = '<iframe src="https://a.com" height="400"></iframe>\r\n';
    expect(resizeWebEmbed(source, 600)).toBe(
      '<iframe src="https://a.com" height="600"></iframe>\r\n',
    );
    expect(setWebEmbedSrc(source, "https://b.com")).toBe(
      '<iframe src="https://b.com/" height="400"></iframe>\r\n',
    );
  });

  it("replaces an unreadable height as written", () => {
    expect(resizeWebEmbed('<iframe src="https://example.com" height="60%"></iframe>', 300)).toBe(
      '<iframe src="https://example.com" height="300"></iframe>',
    );
  });

  it("completes a bare height in place instead of adding a second one", () => {
    const source = '<iframe src="https://a.com" height></iframe>';
    const once = resizeWebEmbed(source, 700);
    expect(once).toBe('<iframe src="https://a.com" height="700"></iframe>');
    expect(readWebEmbed(once)?.height).toBe(700);
    expect(resizeWebEmbed(once, 800)).toBe('<iframe src="https://a.com" height="800"></iframe>');
  });

  it("never writes a value that adds a line to the file", () => {
    const injected = "https://b.com/\n\n# injected";
    const formatted = formatWebEmbed(injected, 400);
    expect(formatted).not.toContain("\n");
    expect(readWebEmbed(formatted)).not.toBeNull();

    const edited = setWebEmbedSrc('<iframe src="https://a.com" height="400"></iframe>', injected);
    expect(edited).not.toContain("\n");
    const embed = readWebEmbed(edited);
    expect(embed).not.toBeNull();
    expect(embed?.src).toBe(new URL(injected).href);
    expect(embed?.url?.hostname).toBe("b.com");
  });

  it("edits only the src value, keeping the quoting and other bytes", () => {
    expect(
      setWebEmbedSrc(
        '<iframe src=\'https://old.example\' width="100%" height="400"></iframe>\n',
        "https://new.example/a&b",
      ),
    ).toBe('<iframe src=\'https://new.example/a&amp;b\' width="100%" height="400"></iframe>\n');
    expect(setWebEmbedSrc('<iframe src="https://old.example"></iframe>', 'https://new.example/"x"')).toBe(
      '<iframe src="https://new.example/%22x%22"></iframe>',
    );
  });

  it("leaves a line it can't read unchanged", () => {
    expect(resizeWebEmbed("not an embed", 400)).toBe("not an embed");
    expect(setWebEmbedSrc("not an embed", "https://example.com")).toBe("not an embed");
  });

  it("keeps an untouched embed byte for byte", () => {
    const source = '  <IFRAME SRC=\'https://example.com\' height=\'450\'></IFRAME>\n';
    expect(readWebEmbed(source)?.source).toBe(source);
  });
});

describe("website pages: the gumply-web key (§1.2)", () => {
  it("reads a single https string", () => {
    expect(webPageUrl({ "gumply-web": "https://example.com/dashboard" })?.href).toBe(
      "https://example.com/dashboard",
    );
  });

  it("matches the key case-sensitively", () => {
    expect(webPageUrl({ "Gumply-Web": "https://example.com" })).toBeNull();
    expect(webPageUrl({ "gumply_web": "https://example.com" })).toBeNull();
  });

  it("ignores a list, other types, a missing key and a refused address", () => {
    expect(webPageUrl({ "gumply-web": ["https://example.com"] })).toBeNull();
    expect(webPageUrl({ "gumply-web": 42 })).toBeNull();
    expect(webPageUrl({})).toBeNull();
    expect(webPageUrl({ "gumply-web": "http://example.com" })).toBeNull();
    expect(webPageUrl({ "gumply-web": "https://localhost" })).toBeNull();
    expect(webPageUrl({ "gumply-web": "example.com" })).toBeNull();
  });

  it("does not mistake a common website/url key for a website page", () => {
    expect(webPageUrl({ website: "https://example.com", url: "https://example.com" })).toBeNull();
  });
});

describe("helpers", () => {
  it("clamps heights", () => {
    expect(clampWebEmbedHeight(0)).toBe(160);
    expect(clampWebEmbedHeight(-5)).toBe(160);
    expect(clampWebEmbedHeight(159.6)).toBe(160);
    expect(clampWebEmbedHeight(400)).toBe(400);
    expect(clampWebEmbedHeight(1200.4)).toBe(1200);
    expect(clampWebEmbedHeight(Number.NaN)).toBe(400);
    expect(clampWebEmbedHeight(Number.POSITIVE_INFINITY)).toBe(400);
  });

  it("decodes the entities an src can hold and leaves unknown ones", () => {
    expect(decodeHtmlEntities("a&amp;b")).toBe("a&b");
    expect(decodeHtmlEntities("&amp;lt;")).toBe("&lt;");
    expect(decodeHtmlEntities("&#65;&#x42;")).toBe("AB");
    expect(decodeHtmlEntities("&unknown; &")).toBe("&unknown; &");
  });
});
