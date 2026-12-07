import { describe, expect, it } from "vitest";
import { appFrameUrl, classifyNavigation, embedFrameUrl, isEmbedFrameName, mayReadClipboard, nestedFrameUrl, newWindowUrl, userGuideUrl, vaultFileAction, webEmbedFailureKind } from "../src/urls";

const origin = "http://127.0.0.1:43123";

describe("desktop navigation policy (D26)", () => {
  it("keeps the app's own origin in the window", () => {
    expect(classifyNavigation(`${origin}/`, origin)).toEqual({ kind: "app" });
    expect(classifyNavigation(`${origin}/#/Projects/Map.canvas`, origin)).toEqual({ kind: "app" });
  });

  it("sends web and mail links to the system", () => {
    expect(classifyNavigation("https://example.com/a?b=1", origin)).toEqual({ kind: "external", url: "https://example.com/a?b=1" });
    expect(classifyNavigation("http://example.com", origin)).toEqual({ kind: "external", url: "http://example.com/" });
    expect(classifyNavigation("mailto:me@example.com", origin)).toEqual({ kind: "external", url: "mailto:me@example.com" });
    // Another local port is another site, not the app.
    expect(classifyNavigation("http://127.0.0.1:9999/", origin)).toEqual({ kind: "external", url: "http://127.0.0.1:9999/" });
  });

  it("ignores every other scheme", () => {
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,<b>x</b>", "obsidian://open?vault=x", "ftp://x", "not a url", ""]) {
      expect(classifyNavigation(url, origin), url).toEqual({ kind: "ignore" });
    }
  });

  it("opens vault files (/api/files/…) with the system, never outside the vault", () => {
    expect(classifyNavigation(`${origin}/api/files/attachments/report%20v2.pdf`, origin)).toEqual({
      kind: "vault-file",
      path: "attachments/report v2.pdf",
    });
    // A literal `../` is resolved by the URL parser: it no longer names a file.
    expect(classifyNavigation(`${origin}/api/files/a/../../b`, origin)).toEqual({ kind: "app" });
    for (const bad of ["/api/files/..%2Fsecret", "/api/files/a%2F..%2F..%2Fb", "/api/files/.gumply/x", "/api/files/%2Fetc%2Fpasswd", "/api/files/", "/api/files/%E0%A4%A"]) {
      expect(classifyNavigation(`${origin}${bad}`, origin), bad).toEqual({ kind: "ignore" });
    }
  });
});

describe("web embed frame kinds (spec/web-embeds §2.4.1)", () => {
  it("recognises only our own embed token names", () => {
    expect(isEmbedFrameName("gumply-embed-1")).toBe(true);
    expect(isEmbedFrameName("gumply-embed-42")).toBe(true);
    for (const name of ["", "gumply-embed-", "gumply-embed-x", "x-gumply-embed-1", "gumply-embed-1-x", "embed-1"]) {
      expect(isEmbedFrameName(name), name).toBe(false);
    }
  });

  it("lets the app's own direct frames use only about:blank and about:srcdoc", () => {
    expect(appFrameUrl("about:blank", origin)).toBe(true);
    expect(appFrameUrl("about:srcdoc", origin)).toBe(true);
    for (const url of [`${origin}/`, "https://example.com/", "data:text/html,x", "http://127.0.0.1/", "about:other", "file:///etc/passwd"]) {
      expect(appFrameUrl(url, origin), url).toBe(false);
    }
  });

  it("maps subframe failure codes to the card kind", () => {
    expect(webEmbedFailureKind(-27)).toBe("refused");
    expect(webEmbedFailureKind(-30)).toBe("refused");
    for (const code of [-105, -102, -201]) expect(webEmbedFailureKind(code), String(code)).toBe("network");
    for (const code of [-3, -20]) expect(webEmbedFailureKind(code), String(code)).toBeNull();
  });
});

describe("web embed frames (spec/web-embeds §2.4.1)", () => {
  it("lets the embed frame load only a webEmbedUrl address", () => {
    expect(embedFrameUrl("https://example.com/page", origin)).toBe(true);
    for (const url of [`${origin}/`, "http://example.com/", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "about:blank", "obsidian://open", "https://localhost/", "https://127.0.0.1/"]) {
      expect(embedFrameUrl(url, origin), url).toBe(false);
    }
  });

  it("lets a nested frame use about/data/blob as well", () => {
    for (const url of [
      "https://example.com/player",
      "about:blank",
      "about:srcdoc",
      "data:text/html,<b>x</b>",
      "blob:https://example.com/0b1c",
    ]) {
      expect(nestedFrameUrl(url, origin), url).toBe(true);
    }
  });

  it("blocks the app, local hosts, http and other schemes even when nested", () => {
    for (const url of [
      `${origin}/api/files/attachments/x.pdf`,
      `${origin}/#/Page`,
      `blob:${origin}/0b1c`,
      "about:other",
      "http://example.com/",
      "http://ok.gumply.test/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "zoommtg://zoom.us/join",
      "https://localhost/x",
      "blob:https://127.0.0.1:8443/x",
      "blob:http://example.com/x",
      "blob:null/x",
      "not a url",
    ]) {
      expect(nestedFrameUrl(url, origin), url).toBe(false);
    }
  });
});

describe("clipboard read: the app's own main frame only (#vwvxk35x)", () => {
  it("grants the app's own main frame", () => {
    expect(mayReadClipboard(`${origin}/`, true, origin)).toBe(true);
    expect(mayReadClipboard(`${origin}/#/Projects/Map.canvas`, true, origin)).toBe(true);
  });

  it("denies any other origin, including the data: crash page", () => {
    // Another local port is another site, and the crash page has an opaque origin.
    expect(mayReadClipboard("http://127.0.0.1:9999/", true, origin)).toBe(false);
    expect(mayReadClipboard("https://example.com/", true, origin)).toBe(false);
    expect(mayReadClipboard("data:text/html,<b>crash</b>", true, origin)).toBe(false);
    expect(mayReadClipboard("file:///etc/passwd", true, origin)).toBe(false);
    expect(mayReadClipboard(undefined, true, origin)).toBe(false);
    expect(mayReadClipboard("", true, origin)).toBe(false);
  });

  it("denies every frame, even the app's own", () => {
    expect(mayReadClipboard(`${origin}/`, false, origin)).toBe(false);
    expect(mayReadClipboard("http://127.0.0.1:9999/", false, origin)).toBe(false);
  });

  it("denies everything before the app's origin is known", () => {
    expect(mayReadClipboard(`${origin}/`, true, "")).toBe(false);
  });
});

describe("trash: Show in file manager (#ppag3ugh)", () => {
  it("is a reveal action for a plain trash id, and nothing else", () => {
    expect(classifyNavigation(`${origin}/api/trash/0b1c-2d3e/reveal`, origin)).toEqual({
      kind: "trash-reveal",
      trashId: "0b1c-2d3e",
    });
    for (const bad of ["/api/trash/..%2F..%2Fx/reveal", "/api/trash/a.b/reveal", "/api/trash/%2E%2E/reveal", "/api/trash//reveal"]) {
      // (`%2E%2E` is resolved by the URL parser into another, harmless app path.)
      expect(classifyNavigation(`${origin}${bad}`, origin).kind, bad).not.toBe("trash-reveal");
    }
    // Another site can't ask for it.
    expect(classifyNavigation("http://127.0.0.1:9999/api/trash/abc/reveal", origin).kind).toBe("external");
  });
});

describe("vault files: open documents, only reveal anything that could run", () => {
  it("opens documents, media and archives with the default app", () => {
    for (const path of ["attachments/report.pdf", "a/b/Photo.JPG", "notes.md", "data.csv", "deck.pptx", "clip.mp4", "song.flac", "backup.tar.gz", "x.zip"]) {
      expect(vaultFileAction(path), path).toBe("open");
    }
  });

  it("never opens programs, scripts or launchers: they are revealed instead", () => {
    for (const path of [
      "attachments/x.exe", "x.bat", "x.cmd", "x.com", "x.ps1", "x.vbs", "x.vbe", "x.js", "x.jse", "x.wsf", "x.hta",
      "x.lnk", "x.url", "x.msi", "x.scr", "x.cpl", "x.jar", "x.reg",
      "x.sh", "x.bash", "x.desktop", "x.AppImage", "x.run", "x.bin", "x.py", "x.pl", "x.deb", "x.rpm",
      "x.app", "x.command", "x.dmg", "x.pkg", "x.html", "x.svg", "x.pdf.exe",
      "noextension", ".hidden", "folder/.bashrc",
    ]) {
      expect(vaultFileAction(path), path).toBe("reveal");
    }
  });
});

describe("Help → User guide (#6ka8s7mf)", () => {
  it("opens the guide on GitHub in the app's language, English otherwise", () => {
    expect(userGuideUrl("en")).toBe("https://github.com/arslanarm/gumply/blob/main/docs/guide/en/README.md");
    expect(userGuideUrl("ru")).toBe("https://github.com/arslanarm/gumply/blob/main/docs/guide/ru/README.md");
    expect(userGuideUrl("de")).toBe("https://github.com/arslanarm/gumply/blob/main/docs/guide/en/README.md");
  });
});


describe("which window.open becomes a new Gumply window (#vhdp68sm, N8)", () => {
  const origin = "http://127.0.0.1:4100";
  it("the app's own page, with or without a page route", () => {
    expect(newWindowUrl(`${origin}/#/Projects%2FRoadmap`, origin)).toBe(`${origin}/#/Projects%2FRoadmap`);
    expect(newWindowUrl(`${origin}/`, origin)).toBe(`${origin}/`);
  });
  it("never files, the API, a blob, another site, a query, or another hash", () => {
    expect(newWindowUrl(`${origin}/api/files/a.pdf`, origin)).toBeNull();
    expect(newWindowUrl(`${origin}/api/pages`, origin)).toBeNull();
    expect(newWindowUrl(`blob:${origin}/123e4567`, origin)).toBeNull();
    expect(newWindowUrl("https://example.com/#/Notes", origin)).toBeNull();
    expect(newWindowUrl(`${origin}/?x=1#/Notes`, origin)).toBeNull();
    expect(newWindowUrl(`${origin}/#graph`, origin)).toBeNull();
    expect(newWindowUrl("not a url", origin)).toBeNull();
    expect(newWindowUrl(`${origin}/#/Notes`, "")).toBeNull();
  });
});
