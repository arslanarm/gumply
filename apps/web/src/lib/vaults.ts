/**
 * B3/B6: the browser's vault registry. Vaults are OPFS directories keyed by an
 * id; the active one is what the Worker boots. The default vault keeps the id
 * "default" so earlier B1–B5 profiles keep working.
 */
const VAULTS_KEY = "gumply:browser-vaults";
const ACTIVE_KEY = "gumply:browser-vault";

export const DEFAULT_VAULT_ID = "default";

export interface BrowserVault {
  id: string;
  name: string;
  createdAt: number;
  /** Renamed here, but the synced vault doesn't have the new name yet. */
  nameUnsent?: true;
}

function store(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function listVaults(): BrowserVault[] {
  const raw = store()?.getItem(VAULTS_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is BrowserVault => {
      const vault = item as Partial<BrowserVault>;
      return typeof vault?.id === "string" && typeof vault.name === "string" && typeof vault.createdAt === "number";
    });
  } catch {
    return [];
  }
}

function saveVaults(vaults: BrowserVault[]): void {
  store()?.setItem(VAULTS_KEY, JSON.stringify(vaults));
}

export function activeVaultId(): string {
  const id = store()?.getItem(ACTIVE_KEY);
  return id && id.length > 0 ? id : DEFAULT_VAULT_ID;
}

export function setActiveVault(id: string): void {
  store()?.setItem(ACTIVE_KEY, id);
}

/** A new, unused vault id (a valid OPFS directory name). */
export function newVaultId(now = Date.now()): string {
  const random = Math.floor(Math.random() * 1e9).toString(36);
  const taken = new Set(listVaults().map((vault) => vault.id).concat(DEFAULT_VAULT_ID));
  let id = `vault-${now.toString(36)}-${random}`;
  while (taken.has(id)) id = `${id}x`;
  return id;
}

export function createVault(name: string, options: { id?: string; now?: number } = {}): BrowserVault {
  const vault: BrowserVault = {
    id: options.id ?? newVaultId(options.now),
    name: name.trim() || "Vault",
    createdAt: options.now ?? Date.now(),
  };
  saveVaults([...listVaults(), vault]);
  return vault;
}

/** Rename a vault (trimmed; empty keeps the old name). */
export function renameVault(id: string, name: string): void {
  const trimmed = name.trim();
  if (!trimmed) return;
  const vaults = listVaults();
  if (vaults.some((vault) => vault.id === id)) {
    saveVaults(vaults.map((vault) => (vault.id === id ? { ...vault, name: trimmed, nameUnsent: true as const } : vault)));
    return;
  }
  // The default vault may not be in the registry yet: a rename registers it.
  saveVaults([...vaults, { id, name: trimmed, createdAt: Date.now(), nameUnsent: true }]);
}

/**
 * Give the open vault's new name to its synced vault (#qbasczih). Only the open
 * vault can be written, so a vault renamed while closed sends it when it opens,
 * and a failed one is sent next time.
 */
export async function sendVaultName(send: (command: string, args: { name: string }) => Promise<unknown>): Promise<void> {
  const vault = listVaults().find((item) => item.id === activeVaultId());
  if (!vault?.nameUnsent) return;
  try {
    await send("sync.vault.rename", { name: vault.name });
  } catch {
    return;
  }
  // Renamed again meanwhile: that one still has to go.
  saveVaults(listVaults().map(({ nameUnsent, ...item }) => (item.id === vault.id && item.name === vault.name ? item : { ...item, ...(nameUnsent ? { nameUnsent } : {}) })));
}

export interface SwitcherVault {
  id: string;
  name: string;
  active: boolean;
  deletable: boolean;
}

/** The vaults a switcher shows: always the default, plus whatever is active. */
export function switcherVaults(list: BrowserVault[], activeId: string, defaultName: string): SwitcherVault[] {
  const registeredDefault = list.find((vault) => vault.id === DEFAULT_VAULT_ID);
  // The default vault always leads, even after a rename registered it later.
  const entries = [
    { id: DEFAULT_VAULT_ID, name: registeredDefault?.name ?? defaultName, deletable: false },
    ...list
      .filter((vault) => vault.id !== DEFAULT_VAULT_ID)
      .map((vault) => ({ id: vault.id, name: vault.name, deletable: true })),
  ];
  if (!entries.some((entry) => entry.id === activeId)) {
    entries.push({ id: activeId, name: activeId, deletable: true });
  }
  return entries.map((entry) => ({ ...entry, active: entry.id === activeId }));
}

/** Forget a vault's metadata (its storage is removed separately). */
export function forgetVault(id: string): void {
  saveVaults(listVaults().filter((vault) => vault.id !== id));
  if (activeVaultId() === id) setActiveVault(DEFAULT_VAULT_ID);
}
