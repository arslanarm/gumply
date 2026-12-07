/**
 * A web page embedded in a page (format v1.7, D51, spec/web-embeds §3).
 *
 * The file's attributes are never copied: the frame gets Gumply's own sandbox,
 * allow and referrer policy. The bottom edge resizes the height; the toolbar
 * reloads, opens the saved src in the browser, copies the link or deletes the
 * embed. Refused and failed frames show a card instead. The main process reaches
 * the right block by its token (spec §2.6, §3.3).
 */
import { webEmbedUrl, type WebEmbedRefusal } from "@gumply/core";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useT } from "../i18n/index.js";
import { useNearViewport } from "./BoardEmbedView.js";
import { isDesktopApp } from "../lib/desktop-app.js";
import { reLinkedWebEmbed, resizedWebEmbed, type WebEmbedAttrs } from "../editor/web-embed/markdown.js";
import { useWebEmbedsShown } from "../lib/web-embeds.js";

type Failure = "refused" | "network";

interface EmbedHandle {
  fail(kind: Failure): void;
  leave(): void;
}

const handles = new Map<string, EmbedHandle>();
let counter = 0;

function hostOf(src: string): string {
  try {
    return new URL(src).hostname;
  } catch {
    return src;
  }
}

/** A link a card or the toolbar may open: `http(s)` only, never `javascript:` et al. */
function safeHref(src: string): string | null {
  try {
    const url = new URL(src);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function refusalText(
  t: (key: "webEmbed.localRefused" | "webEmbed.httpsOnly" | "webEmbed.refused") => string,
  refused: WebEmbedRefusal,
): string {
  if (refused === "local") return t("webEmbed.localRefused");
  if (refused === "https") return t("webEmbed.httpsOnly");
  return t("webEmbed.refused");
}

export function WebEmbedView({ node, editor, updateAttributes, getPos, selected }: NodeViewProps) {
  const t = useT();
  const [token] = useState(() => `gumply-embed-${(counter += 1)}`);
  const [reloadKey, setReloadKey] = useState(0);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [draftHeight, setDraftHeight] = useState<number | null>(null);
  const [hintVisible, setHintVisible] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftSrc, setDraftSrc] = useState("");
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine));
  const [dragging, setDragging] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ startY: number; startHeight: number } | null>(null);
  const loadTimer = useRef<number | null>(null);
  const hintTimer = useRef<number | null>(null);
  const failureRef = useRef<Failure | null>(null);
  const offlineRef = useRef(!online);
  const loadedOrRef = useRef(loaded);
  loadedOrRef.current = loaded;
  failureRef.current = failure;
  const nearViewport = useNearViewport(wrapperRef);
  const nearRef = useRef(nearViewport);
  nearRef.current = nearViewport;

  const src = String(node.attrs.src ?? "");
  const height = Number(node.attrs.height ?? 400);
  const shownHeight = draftHeight ?? height;
  const address = webEmbedUrl(src);
  const refused = address instanceof URL ? null : address.refused;
  const host = hostOf(src);
  const readOnly = !editor.isEditable;
  const webShown = useWebEmbedsShown();

  const attrs = (): WebEmbedAttrs => ({
    src,
    height,
    source: typeof node.attrs.source === "string" ? node.attrs.source : null,
  });

  const resize = (next: number) => {
    const changed = resizedWebEmbed(attrs(), next);
    updateAttributes({ height: changed.height, source: changed.source });
  };

  // The main process's bridge: find this block by token (§2.6, §3.3).
  useEffect(() => {
    const handle: EmbedHandle = {
      fail: (kind) => setFailure(kind),
      leave: () => {
        const position = getPos();
        if (typeof position === "number") editor.commands.setNodeSelection(position);
        editor.commands.focus();
      },
    };
    handles.set(token, handle);
    const w = window as unknown as { __gumplyWebEmbedFailed?: (token: string, kind: Failure) => void; __gumplyLeaveWebEmbed?: (token: string) => void };
    w.__gumplyWebEmbedFailed = (id, kind) => handles.get(id)?.fail(kind);
    w.__gumplyLeaveWebEmbed = (id) => handles.get(id)?.leave();
    return () => {
      handles.delete(token);
      if (handles.size === 0) {
        delete w.__gumplyWebEmbedFailed;
        delete w.__gumplyLeaveWebEmbed;
      }
    };
  }, [token, editor, getPos]);

  // Offline is a failed card when no frame has loaded (§3.4). On the window's
  // `online`, only an embed whose card was showing (offline or network) and
  // that is near the viewport retries, once; a working frame is untouched.
  useEffect(() => {
    const up = () => {
      const retry = offlineRef.current ? !loadedOrRef.current : failureRef.current === "network";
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

  // A new address starts from a clean card and a fresh load.
  useEffect(() => {
    setFailure(null);
    setLoaded(false);
    setEditError(null);
  }, [src]);

  // A frame that never fires `load` (refused framing, a hang) shows the
  // "didn't load" card (§2.6/§3.4). The e2e shortens it with a test hook.
  const frameWillShow = !readOnly && webShown && !refused && (online || loaded) && nearViewport;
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

  const onFrameLoad = () => {
    setLoaded(true);
    if (loadTimer.current) {
      window.clearTimeout(loadTimer.current);
      loadTimer.current = null;
    }
  };

  // Focus moved into the frame: offer the way back out (Esc / Tab).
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

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    drag.current = { startY: event.clientY, startHeight: shownHeight };
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    setDraftHeight(Math.max(160, Math.min(1200, drag.current.startHeight + event.clientY - drag.current.startY)));
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    drag.current = null;
    setDragging(false);
    if (draftHeight !== null) resize(draftHeight);
    setDraftHeight(null);
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    resize(height + (event.key === "ArrowUp" ? -40 : 40));
  };

  const startEdit = () => {
    setDraftSrc(src);
    setEditError(null);
    setEditing(true);
  };
  const commitEdit = () => {
    const address = webEmbedUrl(draftSrc.trim());
    if (!(address instanceof URL)) {
      setEditError(refusalText(t, address.refused));
      return;
    }
    const linked = reLinkedWebEmbed(attrs(), address.href);
    updateAttributes({ src: linked.src, source: linked.source });
    setEditing(false);
  };
  const turnIntoLink = () => {
    const position = getPos();
    if (typeof position !== "number") return;
    const href = safeHref(src);
    editor
      .chain()
      .focus()
      .deleteRange({ from: position, to: position + node.nodeSize })
      .insertContentAt(position, {
        type: "paragraph",
        content: [{ type: "text", text: src, ...(href ? { marks: [{ type: "link", attrs: { href } }] } : {}) }],
      })
      .run();
  };

  const openInBrowser = () => {
    const href = safeHref(src);
    if (href) window.open(href, "_blank", "noopener,noreferrer");
  };
  const copyLink = () => void navigator.clipboard?.writeText(src).catch(() => undefined);
  const remove = () => {
    const position = getPos();
    if (typeof position !== "number") return;
    editor.chain().focus().deleteRange({ from: position, to: position + node.nodeSize }).run();
  };

  const card = (text: string, detail?: string, retry = false) => (
    <div className="web-embed-card" data-testid="web-embed-card">
      <strong>{text}</strong>
      {detail ? <span>{detail}</span> : null}
      <div className="web-embed-card-buttons">
        {retry ? (
          <button type="button" onClick={() => { setFailure(null); setReloadKey((value) => value + 1); }}>
            {t("webEmbed.retry")}
          </button>
        ) : null}
        {safeHref(src) ? (
          <button type="button" onClick={openInBrowser}>{t("webEmbed.openInBrowser")}</button>
        ) : null}
      </div>
    </div>
  );

  return (
    <NodeViewWrapper className={`web-embed${selected ? " is-selected" : ""}`} data-testid="web-embed" ref={wrapperRef}>
      {readOnly ? (
        <div className="web-embed-card web-embed-link">
          {safeHref(src) ? (
            <a href={safeHref(src)!} target="_blank" rel="noreferrer">{host}</a>
          ) : (
            <span>{host}</span>
          )}
          <span className="web-embed-url">{src}</span>
        </div>
      ) : !webShown ? (
        <div className="web-embed-card web-embed-link" data-testid="web-embed-off">
          <span>{host}</span>
          <span className="web-embed-url">{src}</span>
          <div className="web-embed-card-buttons">
            <button type="button" onClick={openInBrowser}>{t("webEmbed.openInBrowser")}</button>
          </div>
        </div>
      ) : (
        <>
          <div className="web-embed-toolbar">
            {editing ? (
              <input
                className="web-embed-src-input"
                value={draftSrc}
                autoFocus
                data-testid="web-embed-src-input"
                onChange={(event) => setDraftSrc(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitEdit();
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setEditing(false);
                  }
                }}
                onBlur={() => setEditing(false)}
              />
            ) : (
              <span className="web-embed-host" title={src}>{host}</span>
            )}
            {editing && editError ? <span className="web-embed-edit-error" role="alert">{editError}</span> : null}
            {hintVisible ? <span className="web-embed-hint">{t(isDesktopApp() ? "webEmbed.leaveHintEsc" : "webEmbed.leaveHintTab")}</span> : null}
            <span className="web-embed-actions">
              <button type="button" onClick={() => setReloadKey((value) => value + 1)} aria-label={t("webEmbed.reload")} title={t("webEmbed.reload")}>↻</button>
              <button type="button" onClick={openInBrowser} aria-label={t("webEmbed.openInBrowser")} title={t("webEmbed.openInBrowser")}>↗</button>
              <button type="button" onClick={copyLink} aria-label={t("webEmbed.copyLink")} title={t("webEmbed.copyLink")}>⧉</button>
              <button type="button" onClick={startEdit} aria-label={t("webEmbed.editLink")} title={t("webEmbed.editLink")} data-testid="web-embed-edit-link">✎</button>
              <button type="button" onClick={turnIntoLink} aria-label={t("webEmbed.turnIntoLink")} title={t("webEmbed.turnIntoLink")} data-testid="web-embed-turn-into-link">↗︎</button>
              <button type="button" onClick={remove} aria-label={t("common.delete")} title={t("common.delete")}>✕</button>
            </span>
          </div>
          {refused ? (
            card(refusalText(t, refused), host)
          ) : failure === "refused" ? (
            card(t("webEmbed.refused"), t("webEmbed.refusedWhy"))
          ) : (!online && !loaded) || failure === "network" ? (
            card(t("webEmbed.failed"), t("webEmbed.failedWhy"), true)
          ) : (
            <iframe
              key={reloadKey}
              ref={frameRef}
              onLoad={onFrameLoad}
              name={token}
              src={src}
              title={t("webEmbed.title").replace("{host}", host)}
              sandbox="allow-scripts allow-same-origin allow-forms"
              allow="fullscreen"
              referrerPolicy="strict-origin"
              loading="lazy"
              style={{ height: `${shownHeight}px` }}
            />
          )}
          {dragging ? <div className="web-embed-drag-cover" aria-hidden="true" /> : null}
          <div
            className="web-embed-resize"
            role="separator"
            tabIndex={0}
            aria-orientation="horizontal"
            aria-label={t("webEmbed.resize")}
            aria-valuemin={160}
            aria-valuemax={1200}
            aria-valuenow={shownHeight}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onKeyDown={onKeyDown}
          />
        </>
      )}
    </NodeViewWrapper>
  );
}
