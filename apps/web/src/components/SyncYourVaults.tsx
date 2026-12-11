/**
 * "Your synced vaults", in Account: open the ones on this computer, download the others. A download
 * is always a new vault in its own folder, so nothing here touches the open one (#e38iyzkh).
 */
import { useCallback, useEffect, useState } from "react";
import { useLanguage, useT } from "../i18n/index.js";
import { syncCommand } from "../lib/sync-bridge.js";
import { shareErrorKey } from "../lib/sync-share-flow.js";
import { vaultRow, type VaultFact } from "../lib/sync-vault-flow.js";

interface YourVault extends VaultFact {
  own?: boolean;
  ownerEmail?: string;
  /** Missing while it isn't on this computer. */
  place?: "open" | "here";
}

/** Trust nothing from the bridge: a missing command or null result is empty. */
function asVaults(value: unknown): YourVault[] {
  return Array.isArray(value) ? value.filter((row): row is YourVault => !!row && typeof (row as YourVault).vaultId === "string") : [];
}

export function SyncYourVaults() {
  const t = useT();
  const language = useLanguage();
  const [vaults, setVaults] = useState<YourVault[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<"open" | "download" | "choose" | null>(null);
  /** The vault being downloaded, while its place is chosen. */
  const [selected, setSelected] = useState<string | null>(null);
  /** Where it will go: undefined while asking, null when the person has to choose. */
  const [folder, setFolder] = useState<string | null | undefined>(undefined);
  const [folderAsked, setFolderAsked] = useState(0);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      setVaults(asVaults(await syncCommand<unknown>("sync.vault.list")));
    } catch {
      setVaults(null);
      setFailed(true);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const fail = (failure: unknown) => {
    const code = (failure as { code?: string }).code;
    setError(t(code === "vault_not_found" ? "settings.sync.removed.banner" : code === "not_here" ? "settings.sync.vaults.notHere" : shareErrorKey(code)));
    // What the list said is no longer so.
    if (code === "vault_not_found" || code === "not_here" || code === "already_here") {
      setSelected(null);
      void load();
    }
  };

  useEffect(() => {
    setFolder(undefined);
    if (!selected) return;
    let live = true;
    syncCommand<{ folder?: unknown } | null>("sync.vault.place", { vaultId: selected }).then(
      (place) => { if (live) setFolder(typeof place?.folder === "string" ? place.folder : null); },
      (failure: unknown) => { if (live) { setFolder(null); fail(failure); } },
    );
    return () => { live = false; };
  }, [selected, folderAsked]);

  const run = async (what: "open" | "download" | "choose", work: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (failure) {
      fail(failure);
      // The place shown was refused: show the one suggested now.
      if (String((failure as { code?: unknown }).code).startsWith("folder_")) setFolderAsked((count) => count + 1);
    } finally {
      setBusy(null);
    }
  };
  // Both switch to another vault, which reloads this window; staying here means it was cancelled.
  const open = (vaultId: string) => run("open", async () => {
    await syncCommand("sync.vault.openLocal", { vaultId });
  });
  const download = (vaultId: string) => run("download", async () => {
    const made = await syncCommand<{ opened?: unknown } | null>("sync.vault.download", { vaultId });
    setSelected(null);
    if (made?.opened === false) setNotice(t("settings.sync.vaults.notOpened"));
    await load();
  });
  const choose = (vaultId: string) => run("choose", async () => {
    const place = await syncCommand<{ folder?: unknown } | null>("sync.vault.choosePlace", { vaultId });
    if (typeof place?.folder === "string") setFolder(place.folder);
  });

  const note = (vault: YourVault) => {
    const place = t(vault.place === "open" ? "settings.sync.vaults.openNow" : vault.place === "here" ? "settings.sync.vaults.here" : "settings.sync.vaults.notHere");
    if (vault.own !== false) return place;
    return `${place} · ${vault.ownerEmail ? t("settings.sync.vaults.sharedBy", { who: vault.ownerEmail }) : t("settings.sync.vaults.shared")}`;
  };

  if (vaults?.length === 0 && !error && !notice) return null;
  return (
    <section className="mcp-section sync-rows" data-testid="sync-your-vaults">
      <h3>{t("settings.sync.vaults.title")}</h3>
      {error ? <p className="mcp-error" role="alert" data-testid="sync-your-vaults-error">{error}</p> : null}
      {notice ? <p className="mcp-note" role="status" data-testid="sync-your-vaults-notice">{notice}</p> : null}
      {failed ? (
        <div className="sync-row">
          <span>{t("settings.sync.vaults.failed")}</span>
          <button type="button" className="button-secondary" data-testid="sync-your-vaults-retry" onClick={() => void load()}>{t("settings.sync.retry")}</button>
        </div>
      ) : vaults === null ? <p className="mcp-note">{t("settings.sync.vault.loading")}</p> : null}
      {vaults?.map((vault) => {
        const label = vault.readable && vault.name ? vault.name : vaultRow(vault, t, language);
        return (
          <div key={vault.vaultId} data-testid={`sync-your-vault-${vault.vaultId}`}>
            <div className="sync-row">
              <span>
                {label}
                <span className="sync-row-note">{note(vault)}</span>
              </span>
              {vault.place === "here" ? (
                <button type="button" className="button-secondary" data-testid={`sync-your-vault-open-${vault.vaultId}`} aria-label={t("settings.sync.vaults.openNamed", { name: label })} disabled={busy !== null} onClick={() => void open(vault.vaultId)}>
                  {t("settings.sync.vaults.open")}
                </button>
              ) : !vault.place && vault.readable && selected !== vault.vaultId ? (
                <button type="button" className="button-secondary" data-testid={`sync-your-vault-download-${vault.vaultId}`} aria-label={t("settings.sync.vaults.downloadNamed", { name: label })} disabled={busy !== null} onClick={() => { setError(null); setNotice(null); setSelected(vault.vaultId); }}>
                  {t("settings.sync.vaults.download")}
                </button>
              ) : null}
            </div>
            {selected === vault.vaultId ? (
              <div className="sync-share-code" data-testid="sync-download">
                <p className="mcp-note">{t("settings.sync.vaults.newVault")}</p>
                <div className="sync-row">
                  <span className="sync-invite-folder" data-testid={folder ? "sync-download-folder" : undefined}>{folder}</span>
                  <button type="button" className="button-secondary" data-testid="sync-download-choose-folder" disabled={busy !== null} onClick={() => void choose(vault.vaultId)}>
                    {t("settings.sync.share.chooseFolder")}
                  </button>
                </div>
                <div className="sync-actions">
                  <button type="button" className="button-primary" data-testid="sync-download-confirm" disabled={busy !== null || !folder} onClick={() => void download(vault.vaultId)}>
                    {t(busy === "download" ? "settings.sync.vaults.downloading" : "settings.sync.vaults.downloadConfirm")}
                  </button>
                  <button type="button" className="button-secondary" data-testid="sync-download-cancel" disabled={busy !== null} onClick={() => { setError(null); setSelected(null); }}>
                    {t("common.cancel")}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
