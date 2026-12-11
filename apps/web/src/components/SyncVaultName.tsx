/** The synced vault's name, the same on every device and for everyone in it (#qbasczih). */
import { useEffect, useState } from "react";
import { syncCommand } from "../lib/sync-bridge.js";
import { useT } from "../i18n/index.js";

const ERROR_KEY: Record<string, string> = {
  read_only: "settings.sync.vaultSettings.nameReadOnly",
  folder_replaced: "settings.sync.status.folderReplaced",
};

export function SyncVaultName({
  vaultId,
  name,
  folder,
  readOnly,
  onRenamed,
}: {
  vaultId: string;
  /** The name `sync.state` knows; missing when the vault has none, or it isn't known yet. */
  name?: string;
  folder: string;
  readOnly: boolean;
  onRenamed: () => void;
}) {
  const t = useT();
  const [saved, setSaved] = useState(name ?? "");
  const [value, setValue] = useState(name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A name from another device, or one that arrives after the dialog opened; never over an edit.
  const adopt = (next: string) => {
    setValue((current) => (current === saved ? next : current));
    setSaved(next);
  };
  useEffect(() => {
    if (name !== undefined) {
      adopt(name);
      return;
    }
    let live = true;
    void syncCommand<Array<{ vaultId: string; name?: string }>>("sync.vault.list").then((list) => {
      const known = Array.isArray(list) ? list.find((row) => row.vaultId === vaultId)?.name : undefined;
      if (live && known) adopt(known);
    }, () => undefined);
    return () => { live = false; };
  }, [vaultId, name]);

  const next = value.trim();
  const rename = async () => {
    if (!next || next === saved || busy) return;
    setBusy(true);
    setError(null);
    try {
      await syncCommand("sync.vault.rename", { name: next });
      setSaved(next);
      setValue(next);
      onRenamed();
    } catch (failure) {
      setError(t((ERROR_KEY[(failure as { code?: string }).code ?? ""] ?? "settings.sync.error") as never));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mcp-section">
      <form
        className="sync-field"
        data-testid="vault-settings-name"
        onSubmit={(event) => {
          event.preventDefault();
          void rename();
        }}
      >
        <label>
          <span>{t("settings.sync.vaultSettings.name")}</span>
          <input
            type="text"
            maxLength={200}
            data-testid="vault-settings-name-input"
            value={value}
            placeholder={folder}
            disabled={readOnly}
            onChange={(event) => setValue(event.target.value)}
          />
        </label>
        {next && next !== saved ? (
          <button type="submit" className="button-secondary" data-testid="vault-settings-rename" disabled={busy}>
            {t("settings.sync.vaultSettings.rename")}
          </button>
        ) : null}
      </form>
      <p className="mcp-note">{t(readOnly ? "settings.sync.vaultSettings.nameReadOnly" : "settings.sync.vaultSettings.nameHint")}</p>
      {error ? <p className="mcp-error" role="alert" data-testid="vault-settings-name-error">{error}</p> : null}
    </section>
  );
}
