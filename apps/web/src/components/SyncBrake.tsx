/** U2/U3: brake dialog and paused banner for the open vault. */
import { useEffect, useRef, useState } from "react";
import { syncBridge, syncCommand, type SyncEvent } from "../lib/sync-bridge.js";
import { createBrakeFlow, groupBrake, type BrakeItem } from "../lib/sync-brake-flow.js";
import { useT } from "../i18n/index.js";

export function SyncBrake({ name }: { /** The open vault's name. */ name: string }) {
  const t = useT();
  const [items, setItems] = useState<BrakeItem[] | null>(null);
  const [paused, setPaused] = useState(false);
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const flow = useRef(createBrakeFlow((command) => syncCommand(command)));
  const load = () => flow.current.review().then((list) => setItems(list.length ? list : null), () => undefined);

  useEffect(() => {
    const bridge = syncBridge();
    if (!bridge) return;
    const handle = (next: SyncEvent) => {
      if (next.kind !== "vault") return;
      if (next.state === "brake") void load();
      if (next.state === "paused") { setItems(null); setPaused(true); }
      if (next.state === "idle" || next.state === "syncing") setPaused(false);
    };
    void syncCommand<{ brake?: BrakeItem[]; state?: string }>("sync.brake.review").then((state) => {
      if (state?.brake?.length) setItems(state.brake);
      if (state?.state === "paused") setPaused(true);
    }, () => undefined);
    return bridge.onState(handle);
  }, []);

  if (paused) {
    return (
      <div className="sync-paused-banner" data-testid="sync-paused">
        <span>{t("settings.sync.brake.paused", { name })}</span>
        <button type="button" className="button-primary" data-testid="sync-resume" onClick={() => void flow.current.resume().then(() => setPaused(false))}>
          {t("settings.sync.brake.resume")}
        </button>
      </div>
    );
  }
  if (!items) return null;

  const moves = groupBrake(items.filter((item) => item.action === "move"));
  const others = items.filter((item) => item.action !== "move");
  const actionLabel = (action: string) => t(`settings.sync.brake.action.${action}` as never);

  return (
    <div className="modal-backdrop" data-testid="sync-brake">
      <div className="modal mcp-dialog" role="dialog" aria-modal="true">
        <h2>{t("settings.sync.brake.title", { count: items.length, name })}</h2>
        <ul>
          {moves.map((group) => {
            const key = group.device ?? t("settings.sync.brake.thisDevice");
            return (
              <li key={`move-${key}`} data-testid="sync-brake-move">
                <button type="button" onClick={() => setOpenGroups((current) => {
                  const next = new Set(current);
                  if (next.has(key)) next.delete(key); else next.add(key);
                  return next;
                })}>
                  {actionLabel("move")} · {group.device ?? ""} · {group.paths.join(", ")}
                </button>
                {openGroups.has(key) ? <ul>{group.paths.map((path) => <li key={path}>{path}</li>)}</ul> : null}
              </li>
            );
          })}
          {others.map((item) => (
            <li key={item.fileId} data-testid={`sync-brake-${item.action}`}>
              {actionLabel(item.action)} · {item.path} · {item.device === "local" ? t("settings.sync.brake.thisDevice") : item.device}
            </li>
          ))}
        </ul>
        <button type="button" className="button-secondary" data-testid="sync-brake-review" onClick={() => void load()}>
          {t("settings.sync.brake.review")}
        </button>
        <button type="button" className="button-primary" data-testid="sync-brake-continue" onClick={() => void flow.current.continue().then(load)}>
          {t("settings.sync.brake.continue")}
        </button>
        <button type="button" className="button-secondary" data-testid="sync-brake-stop" onClick={() => void flow.current.stop().then(() => setItems(null))}>
          {t("settings.sync.brake.stop")}
        </button>
      </div>
    </div>
  );
}
