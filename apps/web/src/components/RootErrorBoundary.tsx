/**
 * The root error boundary (#e6zd94ma): a render error anywhere below shows a
 * calm screen with Reload, instead of blanking the whole app. The desktop app
 * also offers its log folder; a browser has none, so that button stays hidden.
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { t } from "../i18n/index.js";
import { canOpenLogs, openLogs } from "../lib/desktop-app.js";
import { clearLastPage } from "../lib/page-appearance.js";
import { forgetRenderCrash, rememberRenderCrash, renderCrashIsRecent, renderCrashRequested, safeErrorName } from "../lib/root-error.js";
import { startupVaultPath } from "../lib/ui-state.js";
import { Icon } from "./Icon.js";

interface Props {
  children: ReactNode;
}

interface State {
  error: unknown;
  failed: boolean;
}

/** Test-only: `?__gumplyRenderCrash` throws once; see lib/root-error.ts. */
function CrashForTest({ children }: { children: ReactNode }) {
  if (renderCrashRequested()) throw new Error("Forced render error (test only)");
  return <>{children}</>;
}

/**
 * After a crash, Reload goes back to the start instead of straight into the
 * page that just failed: a render error caused by the page's data would
 * otherwise crash on every Reload and every restart (#kxgqmcmd).
 */
function reload(): void {
  if (renderCrashIsRecent()) {
    forgetRenderCrash();
    clearLastPage(startupVaultPath);
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#/`);
  }
  window.location.reload();
}

export class RootErrorBoundary extends Component<Props, State> {
  override state: State = { error: null, failed: false };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error, failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    // Safe to forward to a log: the name and component stack (component names
    // and bundle URLs), never the message, which could hold vault text.
    console.error("[gumply] the app could not render:", safeErrorName(error), info.componentStack);
    rememberRenderCrash();
  }

  override render() {
    if (!this.state.failed) {
      // The test hook is development-only, so neither it nor its string ends up
      // in the desktop's production bundle.
      return import.meta.env.DEV ? <CrashForTest>{this.props.children}</CrashForTest> : <>{this.props.children}</>;
    }
    return (
      <div className="root-error" role="alert" data-testid="root-error">
        <div className="empty-state">
          <span className="empty-state-icon" aria-hidden="true">
            <Icon name="alert" size={26} />
          </span>
          <h2>{t("rootError.title")}</h2>
          <p>{t("rootError.hint")}</p>
          <p className="root-error-name" data-testid="root-error-name">
            {safeErrorName(this.state.error)}
          </p>
          <div className="root-error-actions">
            <button type="button" className="button-primary" data-testid="root-error-reload" onClick={reload} autoFocus>
              {t("rootError.reload")}
            </button>
            {canOpenLogs() ? (
              <button type="button" className="button-secondary" data-testid="root-error-open-logs" onClick={() => openLogs()}>
                {t("rootError.openLogs")}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }
}
