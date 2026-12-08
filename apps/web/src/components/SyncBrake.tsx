/** U2/U3: brake dialog and paused banner for this vault. */
import { useEffect, useState } from "react";
import { syncBridge, syncCommand } from "../lib/sync-bridge.js";
import { createBrakeFlow, groupBrake, type BrakeItem } from "../lib/sync-brake-flow.js";
import { useT } from "../i18n/index.js";

export function SyncBrake() {
  const t = useT();
  const [items, setItems] = useState<BrakeItem[] | null>(null);
  const [paused, setPaused] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const flow = createBrakeFlow((command) => syncCommand(command));
  useEffect(() => {
    const bridge = syncBridge();
    if (!bridge) return;
    return bridge.onState((next) => {
      if (next.kind !== "vault") return;
      if (next.state === "brake") void flow.review().then(setItems, () => undefined);
      if (next.state === "paused") { setItems(null); setPaused(true); }
      if (next.state === "idle" || next.state === "syncing") setPaused(false);
    });
  }, []);
  if (paused) {
    return (
      <div className="sync-paused-banner" data-testid="sync-paused">
        <span>{t("settings.sync.brake.paused")}</span>
        <button type="button" className="button-primary" data-testid="sync-resume" onClick={() => void flow.resume().then(() => setPaused(false))}>
          {t("settings.sync.brake.resume")}
        </button>
      </div>
    );
  }
  if (!items) return null;
  return (
    <div className="modal-backdrop" data-testid="sync-brake">
      <div className="modal mcp-dialog" role="dialog" aria-modal="true">
        <h2>{t("settings.sync.brake.title", { count: items.length })}</h2>
        <ul>
          {groupBrake(items).map((group) => (
            <li key={`${group.action}-${group.device ?? ""}`} data-testid={`sync-brake-${group.action}`}>
              <button type="button" onClick={() => setExpanded(expanded === group.action ? null : group.action)}>
                {t("settings.sync.brake.group", { action: group.action, count: group.paths.length })}
              </button>
              {expanded === group.action ? <ul>{group.paths.map((path) => <li key={path}>{path}</li>)}</ul> : null}
            </li>
          ))}
        </ul>
        <button type="button" className="button-secondary" data-testid="sync-brake-review" onClick={() => setExpanded(expanded ? null : "all")}>
          {t("settings.sync.brake.review")}
        </button>
        <button type="button" className="button-primary" data-testid="sync-brake-continue" onClick={() => void flow.continue().then(() => setItems(null))}>
          {t("settings.sync.brake.continue")}
        </button>
        <button type="button" className="button-secondary" data-testid="sync-brake-stop" onClick={() => void flow.stop().then(() => setItems(null))}>
          {t("settings.sync.brake.stop")}
        </button>
      </div>
    </div>
  );
}
