/** U2/U3: brake review grouping and the four commands. */
export interface BrakeItem { fileId: string; path: string; action: string; device: string }
export interface BrakeGroup { action: string; paths: string[]; device?: string }

export function groupBrake(items: BrakeItem[]): BrakeGroup[] {
  const map = new Map<string, BrakeGroup>();
  for (const item of items) {
    const key = `${item.action}\u0000${item.device ?? ""}`;
    const group = map.get(key) ?? { action: item.action, paths: [], ...(item.device ? { device: item.device } : {}) };
    group.paths.push(item.path);
    map.set(key, group);
  }
  return [...map.values()];
}

export function createBrakeFlow(send: (command: string) => Promise<unknown>) {
  return {
    async review(): Promise<BrakeItem[]> {
      const state = await send("sync.brake.review") as { brake?: BrakeItem[] } | null;
      return state?.brake ?? [];
    },
    continue: () => send("sync.brake.continue"),
    stop: () => send("sync.brake.stop"),
    resume: () => send("sync.resume"),
  };
}
