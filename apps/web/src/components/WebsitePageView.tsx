/**
 * The Website half of a website page (§3.5). It is the same embed frame as a
 * page block: Gumply's own attributes, a per-window token the main process can
 * match (§2.6), the §3.4 cards, the 30 s no-load card and the online retry.
 */
import { webEmbedUrl } from "@gumply/core";
import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n/index.js";
import { useWebEmbedsShown } from "../lib/web-embeds.js";
import { isDesktopApp } from "../lib/desktop-app.js";
import type { WebPageMode } from "../lib/web-page.js";
import { useNearViewport } from "./BoardEmbedView.js";
import {
  EMBED_FRAME_ALLOW,
  EMBED_FRAME_REFERRER,
  EMBED_FRAME_SANDBOX,
  hostOf,
  nextEmbedToken,
  refusalKey,
  safeHref,
} from "../editor/web-embed/frame.js";

type Failure = "refused" | "network";

interface EmbedHandle {
  fail(kind: Failure): void;
  leave(): void;
}

const handles = new Map<string, EmbedHandle>();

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
  const [token] = useState(nextEmbedToken);
  const [reloadKey, setReloadKey] = useState(0);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  const [hintVisible, setHintVisible] = useState(false);
  const barRef = useRef<HTMLDivElement | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const hintTimer = useRef<number | null>(null);
  const loadTimer = useRef<number | null>(null);
  const failureRef = useRef<Failure | null>(null);
  const loadedRef = useRef(false);
  const offlineRef = useRef(!online);
  failureRef.current = failure;
  loadedRef.current = loaded;
  const nearViewport = useNearViewport(wrapperRef);
  const nearRef = useRef(nearViewport);
  nearRef.current = nearViewport;
  const webShown = useWebEmbedsShown();

  const address = webEmbedUrl(src);
  const refused = address instanceof URL ? null : address.refused;
  const host = hostOf(src);
  const href = safeHref(src);

  // The main-process bridge finds this frame by its token (§2.6, §3.3).
  useEffect(() => {
    const handle: EmbedHandle = {
      fail: (kind) => setFailure(kind),
      leave: () => {
        barRef.current?.querySelector<HTMLElement>("button")?.focus();
      },
    };
    handles.set(token, handle);
    const w = window as unknown as {
      __gumplyWebEmbedFailed?: (token: string, kind: Failure) => void;
      __gumplyLeaveWebEmbed?: (token: string) => void;
    };
    w.__gumplyWebEmbedFailed = (id, kind) => handles.get(id)?.fail(kind);
    w.__gumplyLeaveWebEmbed = (id) => handles.get(id)?.leave();
    return () => {
      handles.delete(token);
      if (handles.size === 0) {
        delete w.__gumplyWebEmbedFailed;
        delete w.__gumplyLeaveWebEmbed;
      }
    };
  }, [token]);

  useEffect(() => {
    setFailure(null);
    setLoaded(false);
  }, [src]);

  // Offline shows a card before load; on `online`, only a failed card in view retries once.
  useEffect(() => {
    const up = () => {
      const retry = offlineRef.current ? !loadedRef.current : failureRef.current === "network";
      offlineRef.current = false;
      setOnline(true);
      if (!retry || !nearRef.current) return;
      setFailure(null);
      setLoaded(false);
      setReloadKey((value) => value + 1);
    };
    const down = () => {
      offlineRef.current = true;
      setOnline(false);
    };
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);

  const frameWillShow = webShown && !refused && (online || loaded) && nearViewport;
  useEffect(() => {
    if (!frameWillShow || failure || loaded) return;
    if (loadTimer.current) window.clearTimeout(loadTimer.current);
    const timeout = Number((window as unknown as { __gumplyWebEmbedLoadTimeout?: number }).__gumplyWebEmbedLoadTimeout ?? 30_000);
    loadTimer.current = window.setTimeout(() => {
      loadTimer.current = null;
      setFailure("network");
    }, timeout);
    return () => {
      if (loadTimer.current) {
        window.clearTimeout(loadTimer.current);
        loadTimer.current = null;
      }
    };
  }, [frameWillShow, failure, loaded, reloadKey, nearViewport]);

  useEffect(() => {
    const onBlur = () => {
      if (document.activeElement !== frameRef.current) return;
      setHintVisible(true);
      if (hintTimer.current) window.clearTimeout(hintTimer.current);
      hintTimer.current = window.setTimeout(() => setHintVisible(false), 3000);
    };
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      if (hintTimer.current) window.clearTimeout(hintTimer.current);
    };
  }, []);

  const open = () => {
    if (href) window.open(href, "_blank", "noopener,noreferrer");
  };

  const card = (text: string, detail?: string, retry = false) => (
    <div className="web-embed-card" data-testid="website-page-card">
      <strong>{text}</strong>
      {detail ? <span>{detail}</span> : null}
      <div className="web-embed-card-buttons">
        {retry ? (
          <button type="button" onClick={() => { setFailure(null); setLoaded(false); setReloadKey((value) => value + 1); }}>
            {t("webEmbed.retry")}
          </button>
        ) : null}
        {href ? <button type="button" onClick={open}>{t("webEmbed.openInBrowser")}</button> : null}
      </div>
    </div>
  );

  return (
    <div className="website-page" data-testid="website-page" ref={wrapperRef}>
      <div className="website-page-bar" ref={barRef}>
        <span className="website-page-host" title={src}>{host}</span>
        {hintVisible ? <span className="web-embed-hint">{t(isDesktopApp() ? "webEmbed.leaveHintEsc" : "webEmbed.leaveHintTab")}</span> : null}
        <button type="button" onClick={() => setReloadKey((value) => value + 1)}>{t("webEmbed.reload")}</button>
        <button type="button" disabled={!href} onClick={open}>{t("webEmbed.openInBrowser")}</button>
        <span className="website-page-switch" role="group" aria-label={t("webPage.modeWebsite")}>
          <button type="button" data-testid="website-page-mode-website" aria-pressed={mode === "website"} onClick={() => onMode("website")}>{t("webPage.modeWebsite")}</button>
          <button type="button" data-testid="website-page-mode-notes" aria-pressed={mode === "notes"} onClick={() => onMode("notes")}>{t("webPage.modeNotes")}</button>
        </span>
      </div>
      {!webShown ? (
        <div className="web-embed-card web-embed-link" data-testid="website-page-card">
          <span>{host}</span>
          <span className="web-embed-url">{src}</span>
          {href ? <div className="web-embed-card-buttons"><button type="button" onClick={open}>{t("webEmbed.openInBrowser")}</button></div> : null}
        </div>
      ) : refused ? (
        card(t(refusalKey(refused)), host)
      ) : failure === "refused" ? (
        card(t("webEmbed.refused"), t("webEmbed.refusedWhy"))
      ) : (!online && !loaded) || failure === "network" ? (
        card(t("webEmbed.failed"), t("webEmbed.failedWhy"), true)
      ) : (
        <iframe
          key={reloadKey}
          ref={frameRef}
          name={token}
          src={address instanceof URL ? address.href : src}
          title={t("webEmbed.title").replace("{host}", host)}
          sandbox={EMBED_FRAME_SANDBOX}
          allow={EMBED_FRAME_ALLOW}
          referrerPolicy={EMBED_FRAME_REFERRER}
          loading="lazy"
          onLoad={() => {
            setLoaded(true);
            if (loadTimer.current) {
              window.clearTimeout(loadTimer.current);
              loadTimer.current = null;
            }
          }}
        />
      )}
    </div>
  );
}
