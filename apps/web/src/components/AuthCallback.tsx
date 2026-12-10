/** `/auth/callback`: finish the OIDC redirect, then render the app in place. */
import { useEffect, useState } from "react";
import { browserAuth, completeBrowserSignIn } from "../lib/browser-auth-session.js";
import { useT } from "../i18n/index.js";

export function AuthCallback({ onDone }: { onDone: () => void }) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    completeBrowserSignIn(window.location.search)
      .then(
        async () => {
          if (!live) return;
          window.history.replaceState(null, "", "/");
          onDone();
        },
        (cause) => {
          if (live) setError(t("browserAccount.failed"));
        },
      );
    return () => {
      live = false;
    };
  }, [onDone, t]);

  return (
    <div className="boot-screen" data-testid="auth-callback">
      {error ? (
        <div>
          <p role="alert">{error}</p>
          <button type="button" className="button primary" onClick={() => window.location.assign("/")}>
            {t("settings.sync.open")}
          </button>
        </div>
      ) : (
        <p role="status">{t("settings.sync.signingIn")}</p>
      )}
    </div>
  );
}
