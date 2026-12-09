/** The one-line URL prompt for `/web` (spec/web-embeds §3.1). */
import { useEffect, useRef, useState } from "react";
import { webEmbedUrl } from "@gumply/core";
import { useT } from "../i18n/index.js";
import { useModal } from "../lib/modal.js";

export function WebEmbedUrlDialog({
  onDone,
  skipFocusReturnOnSubmit = false,
}: {
  onDone: (url: string | null) => void;
  /** A submit starts a slower creation: don't hand focus back to the trigger meanwhile. */
  skipFocusReturnOnSubmit?: boolean;
}) {
  const t = useT();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const submitted = useRef(false);
  useModal(dialogRef, { returnFocus: () => !(skipFocusReturnOnSubmit && submitted.current) });

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = () => {
    const address = webEmbedUrl(value.trim());
    if (address instanceof URL) {
      submitted.current = true;
      onDone(address.href);
      return;
    }
    setError(address.refused === "local" ? t("webEmbed.localRefused") : t("webEmbed.httpsOnly"));
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onDone(null);
      }}
    >
      <div ref={dialogRef} className="modal web-embed-url-dialog" role="dialog" aria-modal="true" aria-label={t("slash.webPage.title")} data-testid="web-embed-url-dialog">
        <label className="web-embed-url-label">
          <span>{t("slash.webPage.title")}</span>
          <input
            ref={inputRef}
            value={value}
            placeholder={t("webEmbed.urlPlaceholder")}
            onChange={(event) => {
              setValue(event.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onDone(null);
              }
              if (event.key === "Enter") {
                event.preventDefault();
                submit();
              }
            }}
          />
        </label>
        {error ? <p className="web-embed-url-error" role="alert">{error}</p> : null}
        <div className="modal-actions">
          <button type="button" onClick={() => onDone(null)}>{t("common.cancel")}</button>
          <button type="button" className="button-primary" onClick={submit}>{t("common.ok")}</button>
        </div>
      </div>
    </div>
  );
}
