/** Whether this device was removed from the account: only a vault's sync events say so. */
import { useEffect, useState } from "react";
import { syncBridge, syncCommand } from "./sync-bridge.js";
import { deviceRemovedAfter } from "./sync-status-flow.js";

export function useDeviceRemoved(desktop: boolean): boolean {
  const [removed, setRemoved] = useState(false);
  useEffect(() => {
    const bridge = desktop ? syncBridge() : null;
    if (!bridge) return;
    const apply = (event: Parameters<typeof deviceRemovedAfter>[0]) => setRemoved((before) => deviceRemovedAfter(event, before));
    void syncCommand<{ state?: string; error?: string } | null>("sync.brake.review").then((current) => {
      if (current) apply({ ...current, kind: "vault" });
    }, () => undefined);
    return bridge.onState(apply);
  }, [desktop]);
  return removed;
}
