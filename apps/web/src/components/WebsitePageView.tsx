/** The Website half of a website page (§3.5): the site, filling the page. */
import { webEmbedUrl } from "@gumply/core";
import { useState } from "react";
import { useT } from "../i18n/index.js";
import type { WebPageMode } from "../lib/web-page.js";

function safeHref(src: string): string | null {
  try {
    const url = new URL(src);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export function WebsitePageView({
  src,
  mode,
  onMode,
}: {
  src: string;
  mode: WebPageMode;
  onMode: (mode: WebPageMode) => void;
}) {
  const t = useT();
  const [reloadKey, setReloadKey] = useState(0);
  const address = webEmbedUrl(src);
  const host = address instanceof URL ? address.hostname : src;
  const href = safeHref(src);

  return (
    <div className="website-page" data-testid="website-page">
      <div className="website-page-bar">
        <span className="website-page-host" title={src}>{host}</span>
        <button type="button" onClick={() => setReloadKey((value) => value + 1)}>{t("webEmbed.reload")}</button>
        <button type="button" disabled={!href} onClick={() => href && window.open(href, "_blank", "noopener,noreferrer")}>
          {t("webEmbed.openInBrowser")}
        </button>
        <span className="website-page-switch" role="group" aria-label={t("webPage.modeWebsite")}>
          <button type="button" data-testid="website-page-mode-website" aria-pressed={mode === "website"} onClick={() => onMode("website")}>{t("webPage.modeWebsite")}</button>
          <button type="button" data-testid="website-page-mode-notes" aria-pressed={mode === "notes"} onClick={() => onMode("notes")}>{t("webPage.modeNotes")}</button>
        </span>
      </div>
      {address instanceof URL ? (
        <iframe
          key={reloadKey}
          src={address.href}
          title={t("webEmbed.title").replace("{host}", host)}
          sandbox="allow-scripts allow-same-origin allow-forms"
          allow="fullscreen"
          referrerPolicy="strict-origin"
          loading="lazy"
        />
      ) : (
        <div className="web-embed-card" data-testid="website-page-card">
          <strong>{t("webEmbed.httpsOnly")}</strong>
          <span>{host}</span>
        </div>
      )}
    </div>
  );
}
